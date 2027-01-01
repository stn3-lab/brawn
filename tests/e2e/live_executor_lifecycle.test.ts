// Opt-in pre-release live executor lifecycle test suite.
//
// Exercises REAL local executors (`agy`, `dsh`, `claude`, `codex`) with minimal
// token prompts to guard against:
//   1. Missing early `session_id` capture while a job is still running,
//   2. Non-graceful `SIGKILL` (`exit_code === -9`) or leaked child `sleep` processes,
//   3. Corrupted `agy` conversation state (`not_fully_idle !== 0` or `RUNNING`) in
//      `~/.gemini/antigravity-cli/conversation_summaries.db`,
//   4. Lost `session_id` in `brawn.db` after a graceful wall-clock timeout.
//
// Strictly opt-in: skipped unless `BRAWN_LIVE_EXECUTOR_TESTS=1`.
// Run via: `npm run test:live:lifecycle`
// Filter executors via: `BRAWN_LIVE_EXECUTORS=agy,dsh`

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolveAntigravityCliDataDir } from "../../src/adapters/agy/platform_discovery";
import { probeEnvironmentCapabilities } from "../../src/jobs/capabilities";
import { resolveAgyBin } from "../../src/jobs/executors/agy";
import { ensureAgyAuthReady } from "../../src/jobs/executors/agy_preflight";
import { JobManager } from "../../src/jobs/manager";
import { requireNodeSqliteDatabaseSync } from "../../src/shared/node_runtime";
import { closeAllStateDbs, getJobMeta } from "../../src/shared/state_db";
import { resolveSpawnCommand, rmWithRetry } from "../../src/shared/utils";
import { parseStdout } from "../../src/telemetry/parsers/tracker";

const LIVE_ENABLED = process.env.BRAWN_LIVE_EXECUTOR_TESTS === "1";

const ALL_EXECUTORS = ["agy", "dsh", "claude", "codex"] as const;
type LiveExecutor = (typeof ALL_EXECUTORS)[number];

interface ExecutorAvailability {
  available: boolean;
  reason?: string;
  binPath?: string | null;
}

interface AgySummaryRow {
  conversation_id: string;
  status: string;
  not_fully_idle: number | boolean | null;
  killed: number | boolean | null;
}

interface LiveFixture {
  stateDir: string;
  workspaceDir: string;
  manager: JobManager;
}

const POLL_INTERVAL_MS = 250;
const FIRST_STDOUT_WAIT_MS = 25_000;
const POST_STDOUT_CANCEL_WAIT_MS = 12_000;
const POST_SESSION_TOOL_SETTLE_MS = 4_000;
const CANCEL_EXIT_WAIT_MS = 25_000;
const TIMEOUT_EXIT_WAIT_MS = 65_000;
const PROCESS_TEARDOWN_WAIT_MS = 3_000;
const AGY_DB_SETTLE_WAIT_MS = 8_000;

function parseSelectedExecutors(raw: string | undefined): LiveExecutor[] {
  if (!raw || !raw.trim()) {
    return [...ALL_EXECUTORS];
  }
  const allowed = new Set<string>(ALL_EXECUTORS);
  const selected: LiveExecutor[] = [];
  for (const part of raw.split(",")) {
    const name = part.trim().toLowerCase();
    if (allowed.has(name) && !selected.includes(name as LiveExecutor)) {
      selected.push(name as LiveExecutor);
    }
  }
  return selected.length > 0 ? selected : [...ALL_EXECUTORS];
}

function modelForExecutor(executor: LiveExecutor): string | null {
  switch (executor) {
    case "agy":
      return process.env.BRAWN_LIVE_AGY_MODEL?.trim() || "gemini-4-carbon-low";
    case "dsh":
      return process.env.BRAWN_LIVE_DSH_MODEL?.trim() || null;
    case "claude":
      return process.env.BRAWN_LIVE_CLAUDE_MODEL?.trim() || null;
    case "codex":
      return process.env.BRAWN_LIVE_CODEX_MODEL?.trim() || null;
  }
}

function buildLiveEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.BRAWN_TEST_FAKE_CLI;
  delete env.BRAWN_STATE_DIR;
  delete env.BRAWN_DISABLED_EXECUTORS;
  return env;
}

function sanitizedGitEnv(baseEnv: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.startsWith("GIT_")) continue;
    env[key] = value;
  }
  return env;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeFileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function safeTail(filePath: string, maxChars = 600): string {
  try {
    const text = fs.readFileSync(filePath, "utf8").trim();
    if (!text) return "";
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch {
    return "";
  }
}

function findMatchingPids(marker: string): number[] {
  if (process.platform === "win32") {
    return [];
  }
  const result = spawnSync("pgrep", ["-f", marker], {
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    return [];
  }
  const pids: number[] = [];
  for (const line of String(result.stdout ?? "").split(/\r?\n/)) {
    const pid = Number.parseInt(line.trim(), 10);
    if (
      Number.isInteger(pid) &&
      pid > 1 &&
      pid !== process.pid &&
      pid !== process.ppid
    ) {
      pids.push(pid);
    }
  }
  return pids;
}

async function waitForNoLeakedProcesses(
  marker: string,
  timeoutMs = PROCESS_TEARDOWN_WAIT_MS,
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let pids = findMatchingPids(marker);
  while (pids.length > 0 && Date.now() < deadline) {
    await delay(200);
    pids = findMatchingPids(marker);
  }
  return pids;
}

function killLeakedProcesses(marker: string): void {
  const pids = findMatchingPids(marker);
  if (pids.length === 0) return;
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already exited.
    }
  }
  const remaining = findMatchingPids(marker);
  for (const pid of remaining) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

async function awaitWithTimeout<T>(
  promise: Promise<T> | undefined,
  timeoutMs: number,
  label: string,
): Promise<T | undefined> {
  if (!promise) return undefined;
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function agyConversationSummariesDbPath(env: Record<string, string | undefined>): string {
  const homeDir = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(
    resolveAntigravityCliDataDir({ homedir: homeDir, env }),
    "conversation_summaries.db",
  );
}

/**
 * Strictly read-only inspection of `~/.gemini/antigravity-cli/conversation_summaries.db`.
 * Never writes to the DB and never invokes `agy server start`.
 */
function readAgyConversationSummaryRow(
  sessionId: string,
  env: Record<string, string | undefined>,
): { dbExists: boolean; row: AgySummaryRow | null; error: string | null } {
  const dbPath = agyConversationSummariesDbPath(env);
  if (!fs.existsSync(dbPath)) {
    return { dbExists: false, row: null, error: null };
  }
  const DatabaseSyncCtor = requireNodeSqliteDatabaseSync();
  let db: InstanceType<typeof DatabaseSyncCtor> | null = null;
  try {
    db = new DatabaseSyncCtor(dbPath, { readOnly: true });
    const row = db
      .prepare(
        "SELECT conversation_id, status, not_fully_idle, killed FROM conversation_summaries WHERE conversation_id = ?",
      )
      .get(sessionId) as AgySummaryRow | undefined;
    return { dbExists: true, row: row ?? null, error: null };
  } catch (error) {
    return {
      dbExists: true,
      row: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function isRowIdle(row: AgySummaryRow | null): boolean {
  if (!row) return false;
  return (
    row.status === "CASCADE_RUN_STATUS_IDLE" &&
    Number(row.not_fully_idle ?? 0) === 0
  );
}

async function waitForAgySummaryState(
  sessionId: string,
  env: Record<string, string | undefined>,
  options: { mode: "deleted" | "idle"; timeoutMs?: number },
): Promise<{ ok: boolean; dbExists: boolean; row: AgySummaryRow | null; error: string | null }> {
  const deadline = Date.now() + (options.timeoutMs ?? AGY_DB_SETTLE_WAIT_MS);
  let last = readAgyConversationSummaryRow(sessionId, env);
  while (true) {
    const settled =
      last.error === null &&
      (options.mode === "deleted" ? last.row === null : isRowIdle(last.row));
    if (settled || Date.now() >= deadline) {
      return { ok: settled, ...last };
    }
    await delay(POLL_INTERVAL_MS);
    last = readAgyConversationSummaryRow(sessionId, env);
  }
}

function cleanAgyConversationBestEffort(
  agyBin: string,
  sessionId: string,
  env: Record<string, string | undefined>,
): void {
  const cleanId = sessionId.trim();
  if (!cleanId) return;
  try {
    const inv = resolveSpawnCommand(
      agyBin,
      ["--no-server", "conversations", "clean", "--yes", cleanId],
      process.platform,
      env,
    );
    spawnSync(inv.command, inv.args, {
      env: env as NodeJS.ProcessEnv,
      timeout: 15_000,
      stdio: "ignore",
      windowsHide: true,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
    });
  } catch {
    // Best-effort residue cleanup; never mask test assertions.
  }
}

function createTempGitWorkspace(
  prefix: string,
  env: Record<string, string | undefined>,
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const gitEnv = sanitizedGitEnv(env);
  const runGit = (args: string[]): void => {
    const res = spawnSync("git", args, {
      cwd: dir,
      env: gitEnv,
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error || res.status !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed in ${dir}: ${res.error?.message ?? res.stderr ?? res.status}`,
      );
    }
  };
  runGit(["init"]);
  runGit(["config", "user.email", "brawn-live-test@example.com"]);
  runGit(["config", "user.name", "Brawn Live Test"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# brawn live lifecycle fixture\n", "utf8");
  runGit(["add", "README.md"]);
  runGit(["commit", "-m", "init"]);
  return dir;
}

function formatDiag(fields: Record<string, unknown>): string {
  return JSON.stringify(fields, null, 2);
}

const SELECTED_EXECUTORS = parseSelectedExecutors(process.env.BRAWN_LIVE_EXECUTORS);

describe.skipIf(!LIVE_ENABLED)("live executor lifecycle (opt-in)", () => {
  const liveEnv = buildLiveEnv();
  const availability = new Map<LiveExecutor, ExecutorAvailability>();
  const trackedTempDirs = new Set<string>();
  const trackedMarkers = new Set<string>();
  const trackedManagers = new Set<JobManager>();
  const trackedAgySessionIds = new Set<string>();
  let resolvedAgyBin: string | null = null;

  function createFixture(tag: string): LiveFixture {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), `brawn-live-state-${tag}-`));
    trackedTempDirs.add(stateDir);
    const workspaceDir = createTempGitWorkspace(`brawn-live-ws-${tag}-`, liveEnv);
    trackedTempDirs.add(workspaceDir);
    const manager = new JobManager(stateDir, { env: liveEnv });
    trackedManagers.add(manager);
    return { stateDir, workspaceDir, manager };
  }

  function cleanupFixture(fixture: LiveFixture | null): void {
    if (!fixture) return;
    try {
      fixture.manager.dispose();
    } catch {
      // ignore
    }
    trackedManagers.delete(fixture.manager);
    for (const dir of [fixture.stateDir, fixture.workspaceDir]) {
      try {
        rmWithRetry(dir);
        trackedTempDirs.delete(dir);
      } catch {
        // Retry once more in afterAll.
      }
    }
  }

  function recordAgySession(executor: LiveExecutor, sessionId: unknown): void {
    if (executor !== "agy") return;
    if (typeof sessionId === "string" && sessionId.trim()) {
      trackedAgySessionIds.add(sessionId.trim());
    }
  }

  beforeAll(async () => {
    const caps = await probeEnvironmentCapabilities({
      env: liveEnv,
      forceRefresh: true,
    });
    const byName = new Map((caps.executors ?? []).map((entry) => [entry.name, entry]));
    resolvedAgyBin = byName.get("agy")?.path ?? resolveAgyBin(liveEnv);

    for (const exec of SELECTED_EXECUTORS) {
      const cap = byName.get(exec);
      if (caps[exec] !== true) {
        availability.set(exec, {
          available: false,
          binPath: cap?.path ?? null,
          reason: `${exec} unavailable in environment capabilities`,
        });
        continue;
      }

      if (exec === "agy") {
        const agyBin = cap?.path || resolvedAgyBin || "agy";
        try {
          await ensureAgyAuthReady(agyBin, liveEnv, {
            timeoutMs: 15_000,
            maxRetries: 1,
          });
          availability.set(exec, { available: true, binPath: agyBin });
        } catch (error) {
          availability.set(exec, {
            available: false,
            binPath: agyBin,
            reason: `agy auth not ready: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
        continue;
      }

      availability.set(exec, { available: true, binPath: cap?.path ?? null });
    }
  });

  afterAll(() => {
    for (const marker of trackedMarkers) {
      killLeakedProcesses(marker);
    }
    trackedMarkers.clear();

    for (const manager of trackedManagers) {
      try {
        manager.dispose();
      } catch {
        // ignore
      }
    }
    trackedManagers.clear();

    try {
      closeAllStateDbs();
    } catch {
      // ignore
    }

    const agyBin = resolvedAgyBin || resolveAgyBin(liveEnv) || "agy";
    for (const sessionId of trackedAgySessionIds) {
      cleanAgyConversationBestEffort(agyBin, sessionId, liveEnv);
    }
    trackedAgySessionIds.clear();

    for (const dir of trackedTempDirs) {
      try {
        rmWithRetry(dir);
      } catch {
        // ignore
      }
    }
    trackedTempDirs.clear();
  });

  for (const exec of SELECTED_EXECUTORS) {
    describe(`executor: ${exec}`, () => {
      it("Scenario 1: early session_id capture + graceful cancel_task with zero residue", async (ctx) => {
        const status = availability.get(exec);
        if (!status?.available) {
          ctx.skip(status?.reason ?? `${exec} unavailable`);
          return;
        }

        const nonce = randomBytes(4).toString("hex");
        const marker = `brawn_live_cancel_${exec}_${nonce}`;
        trackedMarkers.add(marker);

        const fixture = createFixture(`${exec}-cancel-${nonce}`);
        let jobId: string | null = null;
        let earlySessionId = "";

        try {
          const prompt =
            `Run this exact shell command now using your shell tool: ` +
            `\`sleep 25 # ${marker}\`. After it completes, reply with only: DONE`;

          const dispatched = await fixture.manager.dispatchTask({
            executor: exec,
            prompt,
            cwd: fixture.workspaceDir,
            mode: "workspace_write",
            useWorktree: false,
            timeoutSec: 90,
            model: modelForExecutor(exec),
          });
          jobId = String(dispatched.job_id);
          const initialMeta = fixture.manager.loadMeta(jobId);
          const stdoutPath = String(initialMeta.stdout_path);
          const stderrPath = String(initialMeta.stderr_path);

          const startAt = Date.now();
          let stdoutFirstGrewAt: number | null = null;
          let sessionCapturedAt: number | null = null;
          let lastRunningMeta = initialMeta;

          while (Date.now() - startAt < FIRST_STDOUT_WAIT_MS + POST_STDOUT_CANCEL_WAIT_MS) {
            const current = fixture.manager.loadMeta(jobId);
            lastRunningMeta = current;
            if (typeof current.session_id === "string" && current.session_id.trim()) {
              earlySessionId = current.session_id.trim();
              sessionCapturedAt ??= Date.now();
              recordAgySession(exec, earlySessionId);
            }
            if (current.status !== "running") {
              break;
            }
            const stdoutBytes = safeFileSize(stdoutPath);
            if (stdoutBytes > 0) {
              stdoutFirstGrewAt ??= Date.now();
              const sinceStdout = Date.now() - stdoutFirstGrewAt;
              if (earlySessionId) {
                const sleepRunning = findMatchingPids(marker).length > 0;
                if (sleepRunning || Date.now() - (sessionCapturedAt ?? stdoutFirstGrewAt) >= POST_SESSION_TOOL_SETTLE_MS) {
                  break;
                }
              }
              if (sinceStdout >= POST_STDOUT_CANCEL_WAIT_MS) {
                break;
              }
            } else if (Date.now() - startAt >= FIRST_STDOUT_WAIT_MS) {
              break;
            }
            await delay(POLL_INTERVAL_MS);
          }

          await fixture.manager.manageJob("cancel", jobId);
          await awaitWithTimeout(
            fixture.manager.doneEvents.get(jobId)?.promise,
            CANCEL_EXIT_WAIT_MS,
            `${exec} cancel completion (${jobId})`,
          );

          const finalMeta = fixture.manager.loadMeta(jobId);
          const dbMeta = getJobMeta(fixture.stateDir, jobId);
          const parsedStdoutSession = parseStdout(stdoutPath, exec).session_id ?? "";
          const resolvedSessionId = String(
            finalMeta.session_id || earlySessionId || parsedStdoutSession || "",
          ).trim();
          recordAgySession(exec, resolvedSessionId);

          const leakedPids = await waitForNoLeakedProcesses(marker);
          const agyCheck =
            exec === "agy" && resolvedSessionId
              ? await waitForAgySummaryState(resolvedSessionId, liveEnv, {
                  mode: "deleted",
                })
              : null;

          const diag = formatDiag({
            executor: exec,
            jobId,
            earlySessionId: earlySessionId || null,
            finalSessionId: finalMeta.session_id ?? null,
            dbSessionId: dbMeta?.session_id ?? null,
            status: finalMeta.status,
            exit_code: finalMeta.exit_code,
            lastRunningStatus: lastRunningMeta.status,
            stdoutBytes: safeFileSize(stdoutPath),
            stderrTail: safeTail(stderrPath),
            leakedPids,
            agyDb: agyCheck,
          });

          expect(
            earlySessionId,
            `Expected early session_id capture while running before cancel.\n${diag}`,
          ).not.toBe("");
          expect(finalMeta.status, `Expected canceled status.\n${diag}`).toBe("canceled");
          expect(
            finalMeta.exit_code,
            `Expected graceful cancel (exit_code !== -9).\n${diag}`,
          ).not.toBe(-9);
          expect(
            leakedPids,
            `Expected zero leaked '${marker}' processes after cancel.\n${diag}`,
          ).toEqual([]);

          if (exec === "agy") {
            expect(
              resolvedSessionId,
              `Expected non-empty agy session_id to verify conversation_summaries.db.\n${diag}`,
            ).not.toBe("");
            expect(
              agyCheck?.error,
              `Expected clean read-only SQLite read of conversation_summaries.db.\n${diag}`,
            ).toBeNull();
            expect(
              agyCheck?.row,
              `Expected canceled agy conversation to be deleted (row === null) in conversation_summaries.db within ${AGY_DB_SETTLE_WAIT_MS}ms (never RUNNING or not_fully_idle !== 0).\n${diag}`,
            ).toBeNull();
          }
        } finally {
          if (jobId) {
            try {
              const cur = fixture.manager.loadMeta(jobId);
              recordAgySession(exec, cur.session_id);
              if (cur.status === "running") {
                await fixture.manager.manageJob("cancel", jobId);
                await awaitWithTimeout(
                  fixture.manager.doneEvents.get(jobId)?.promise,
                  10_000,
                  `${exec} finally cancel`,
                ).catch(() => {});
              }
            } catch {
              // ignore
            }
          }
          killLeakedProcesses(marker);
          cleanupFixture(fixture);
        }
      });

      it("Scenario 2: graceful wall-clock timeout preserves session_id with zero leaks", async (ctx) => {
        const status = availability.get(exec);
        if (!status?.available) {
          ctx.skip(status?.reason ?? `${exec} unavailable`);
          return;
        }

        const nonce = randomBytes(4).toString("hex");
        const marker = `brawn_live_timeout_${exec}_${nonce}`;
        trackedMarkers.add(marker);

        const fixture = createFixture(`${exec}-timeout-${nonce}`);
        let jobId: string | null = null;

        try {
          // Use `sleep 45` with `timeoutSec: 30` so the wall-clock budget fires
          // reliably mid-command even on fast first-token models.
          const prompt =
            `Run this exact shell command now using your shell tool: ` +
            `\`sleep 45 # ${marker}\`. After it completes, reply with only: DONE`;

          const dispatched = await fixture.manager.dispatchTask({
            executor: exec,
            prompt,
            cwd: fixture.workspaceDir,
            mode: "workspace_write",
            useWorktree: false,
            timeoutSec: 30,
            model: modelForExecutor(exec),
          });
          jobId = String(dispatched.job_id);
          const initialMeta = fixture.manager.loadMeta(jobId);
          const stdoutPath = String(initialMeta.stdout_path);
          const stderrPath = String(initialMeta.stderr_path);

          await awaitWithTimeout(
            fixture.manager.doneEvents.get(jobId)?.promise,
            TIMEOUT_EXIT_WAIT_MS,
            `${exec} wall-clock timeout (${jobId})`,
          );

          const finalMeta = fixture.manager.loadMeta(jobId);
          const dbMeta = getJobMeta(fixture.stateDir, jobId);
          const persistedSessionId = String(dbMeta?.session_id ?? "").trim();
          const fallbackStdoutSession = parseStdout(stdoutPath, exec).session_id ?? "";
          recordAgySession(exec, persistedSessionId || finalMeta.session_id || fallbackStdoutSession);

          const leakedPids = await waitForNoLeakedProcesses(marker);
          const agyCheck =
            exec === "agy" && persistedSessionId
              ? await waitForAgySummaryState(persistedSessionId, liveEnv, {
                  mode: "idle",
                })
              : null;

          const diag = formatDiag({
            executor: exec,
            jobId,
            status: finalMeta.status,
            timeout_reason: finalMeta.timeout_reason ?? null,
            exit_code: finalMeta.exit_code,
            metaSessionId: finalMeta.session_id ?? null,
            dbSessionId: dbMeta?.session_id ?? null,
            stdoutBytes: safeFileSize(stdoutPath),
            stderrTail: safeTail(stderrPath),
            leakedPids,
            agyDb: agyCheck,
          });

          expect(finalMeta.status, `Expected timed_out status.\n${diag}`).toBe("timed_out");
          expect(
            finalMeta.exit_code,
            `Expected graceful timeout shutdown (exit_code !== -9).\n${diag}`,
          ).not.toBe(-9);
          expect(
            persistedSessionId,
            `Expected session_id to be preserved in brawn.db after timeout for resume_task.\n${diag}`,
          ).not.toBe("");
          expect(
            leakedPids,
            `Expected zero leaked '${marker}' processes after timeout.\n${diag}`,
          ).toEqual([]);

          if (exec === "agy") {
            expect(
              agyCheck?.error,
              `Expected clean read-only SQLite read of conversation_summaries.db.\n${diag}`,
            ).toBeNull();
            expect(
              agyCheck?.row,
              `Expected agy conversation row to remain in conversation_summaries.db after timeout.\n${diag}`,
            ).not.toBeNull();
            expect(
              agyCheck?.row?.status,
              `Expected agy conversation status CASCADE_RUN_STATUS_IDLE after timeout.\n${diag}`,
            ).toBe("CASCADE_RUN_STATUS_IDLE");
            expect(
              Number(agyCheck?.row?.not_fully_idle ?? -1),
              `Expected agy conversation not_fully_idle === 0 after timeout.\n${diag}`,
            ).toBe(0);
          }
        } finally {
          if (jobId) {
            try {
              const cur = fixture.manager.loadMeta(jobId);
              recordAgySession(exec, cur.session_id);
              if (cur.status === "running") {
                await fixture.manager.manageJob("cancel", jobId);
                await awaitWithTimeout(
                  fixture.manager.doneEvents.get(jobId)?.promise,
                  10_000,
                  `${exec} finally cancel`,
                ).catch(() => {});
              }
            } catch {
              // ignore
            }
          }
          killLeakedProcesses(marker);
          cleanupFixture(fixture);
        }
      });
    });
  }
});
