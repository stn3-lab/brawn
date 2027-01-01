// Targeted Antigravity CLI (`agy`) conversation cleanup for canceled and
// retention-pruned worker sessions.
//
// Runs `agy --no-server conversations clean --yes <ids...>` in bounded batches
// (<=50 IDs). Never auto-resumes skipped/locked sessions; emits a structured
// diagnostics warning when `agy` reports conversations locked or marked active
// (which still exits 0).

import { execFile, type ExecFileException } from "node:child_process";

import { appendDiagnosticRecord, scrubDiagnosticLine } from "../../daemon/diagnostics_log";
import { resolveSpawnCommand } from "../../shared/utils";
import { resolveAgyBin } from "./agy";

export const AGY_CLEANUP_BATCH_SIZE = 50;
const DEFAULT_CLEANUP_TIMEOUT_MS = 15_000;
const SKIPPED_ACTIVE_RE = /Skipped\s+(\d+)\s+conversation\(s\)\s+locked\s+or\s+marked\s+active/gi;

export interface AgyCleanupExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export type AgyCleanupRunner = (
  executable: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
) => Promise<AgyCleanupExecResult>;

export interface AgyCleanupOptions {
  env?: Record<string, string | undefined>;
  stateDir?: string;
  diagnosticsLog?: { log(category: string, message: string): void } | null;
  timeoutMs?: number;
  batchSize?: number;
  /** Bypass Vitest / BRAWN_TEST_FAKE_CLI skip guards (intended for unit tests). */
  force?: boolean;
  /** Custom runner (bypasses test skip guards and avoids spawning real `agy`). */
  runner?: AgyCleanupRunner;
  /** Explicit executable override (for tests). */
  executable?: string;
  /** Context label recorded in diagnostics (e.g. `"cancel"` | `"retention"`). */
  reason?: string;
}

export interface AgyCleanupResult {
  attempted: number;
  batches: number;
  skippedActive: number;
  skippedGuard: boolean;
  errors: string[];
}

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

function sanitizeCleanupEnv(
  env: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...env, BRAWN_IN_WORKER: "1" };
  delete child.ANTIGRAVITY_CONVERSATION_ID;
  delete child.ANTIGRAVITY_LS_ADDRESS;
  delete child.ANTIGRAVITY_CSRF_TOKEN;
  delete child.ANTIGRAVITY_PROJECT_ID;
  return child;
}

function defaultCleanupRunner(
  executable: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<AgyCleanupExecResult> {
  return new Promise((resolve) => {
    const childEnv = sanitizeCleanupEnv(env);
    let invocation: ReturnType<typeof resolveSpawnCommand>;
    try {
      invocation = resolveSpawnCommand(executable, args, process.platform, childEnv);
    } catch (error) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    execFile(
      invocation.command,
      invocation.args,
      {
        env: childEnv,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        encoding: "utf8",
      },
      (error: ExecFileException | null, stdout: string, stderr: string) => {
        if (!error) {
          resolve({
            exitCode: 0,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
          });
          return;
        }
        const rawCode = error.code;
        resolve({
          exitCode: typeof rawCode === "number" ? rawCode : null,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          errorCode: typeof rawCode === "string" ? rawCode : null,
          errorMessage: error.message ?? null,
        });
      },
    );
  });
}

function parseSkippedActiveCount(output: string): { count: number; sample: string } {
  let total = 0;
  let sample = "";
  SKIPPED_ACTIVE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SKIPPED_ACTIVE_RE.exec(output)) !== null) {
    const n = Number.parseInt(match[1] ?? "0", 10);
    if (Number.isFinite(n) && n > 0) {
      total += n;
      if (!sample) sample = match[0];
    }
  }
  return { count: total, sample };
}

function emitSkippedActiveDiagnostic(
  options: AgyCleanupOptions,
  skippedCount: number,
  batch: readonly string[],
  detail: string,
): void {
  try {
    const payload = JSON.stringify({
      skipped_count: skippedCount,
      batch_size: batch.length,
      session_ids: batch.slice(0, 10),
      reason: options.reason ?? null,
      detail: scrubDiagnosticLine(detail).slice(0, 200),
    });
    if (options.diagnosticsLog) {
      options.diagnosticsLog.log("agy_cleanup_skipped_active", payload);
    } else if (options.stateDir) {
      appendDiagnosticRecord(options.stateDir, "agy_cleanup_skipped_active", payload);
    }
  } catch {
    // Diagnostics must never disrupt cleanup or caller lifecycle.
  }
}

/**
 * Clean specific Antigravity CLI conversation IDs via
 * `agy --no-server conversations clean --yes <ids...>` in batches of <=50.
 *
 * Skips under Vitest or `BRAWN_TEST_FAKE_CLI` unless `options.force` or a
 * custom `options.runner` is provided.
 */
export async function cleanAgyConversations(
  sessionIds: Iterable<string>,
  options: AgyCleanupOptions = {},
): Promise<AgyCleanupResult> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of sessionIds) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id || id.startsWith("-") || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  if (uniqueIds.length === 0) {
    return { attempted: 0, batches: 0, skippedActive: 0, skippedGuard: false, errors: [] };
  }

  const env = options.env ?? process.env;
  const hasCustomRunner = typeof options.runner === "function";
  const liveExecutorTests =
    isTruthyFlag(env.BRAWN_LIVE_EXECUTOR_TESTS) ||
    isTruthyFlag(process.env.BRAWN_LIVE_EXECUTOR_TESTS);
  const fakeCli = isTruthyFlag(env.BRAWN_TEST_FAKE_CLI);
  const underVitest = isTruthyFlag(env.VITEST) || isTruthyFlag(process.env.VITEST);
  if (
    !options.force &&
    !hasCustomRunner &&
    (fakeCli || (underVitest && !liveExecutorTests))
  ) {
    return { attempted: 0, batches: 0, skippedActive: 0, skippedGuard: true, errors: [] };
  }

  const executable =
    options.executable ??
    resolveAgyBin(env) ??
    (hasCustomRunner ? "agy" : null);
  if (!executable) {
    return { attempted: 0, batches: 0, skippedActive: 0, skippedGuard: false, errors: [] };
  }

  const runner = options.runner ?? defaultCleanupRunner;
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.trunc(options.timeoutMs)
      : DEFAULT_CLEANUP_TIMEOUT_MS;
  const rawBatchSize = options.batchSize ?? AGY_CLEANUP_BATCH_SIZE;
  const batchSize = Math.max(
    1,
    Math.min(AGY_CLEANUP_BATCH_SIZE, Math.trunc(rawBatchSize) || AGY_CLEANUP_BATCH_SIZE),
  );

  let batches = 0;
  let skippedActive = 0;
  const errors: string[] = [];

  for (let offset = 0; offset < uniqueIds.length; offset += batchSize) {
    const batch = uniqueIds.slice(offset, offset + batchSize);
    const args = ["--no-server", "conversations", "clean", "--yes", ...batch];
    batches += 1;
    let res: AgyCleanupExecResult;
    try {
      res = await runner(executable, args, env, timeoutMs);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      continue;
    }

    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const skipped = parseSkippedActiveCount(combined);
    if (skipped.count > 0) {
      skippedActive += skipped.count;
      emitSkippedActiveDiagnostic(options, skipped.count, batch, skipped.sample);
    }

    if (res.exitCode !== 0) {
      const detail =
        res.errorMessage ||
        (res.stderr ?? "").trim() ||
        (res.stdout ?? "").trim() ||
        `exit ${res.exitCode ?? "unknown"}`;
      errors.push(detail);
    }
  }

  return {
    attempted: uniqueIds.length,
    batches,
    skippedActive,
    skippedGuard: false,
    errors,
  };
}
