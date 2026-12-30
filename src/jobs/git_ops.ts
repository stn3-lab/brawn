// Async Git and worktree helpers for isolated parallel local-executor runs.
//
// Return field names are part of the wire contract expected by callers and the
// dashboard. Every Git subprocess runs asynchronously via `spawn` so large repos
// or Windows antivirus scans never stall the event loop.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PRIVATE_DIR_MODE, rmWithRetryAsync, safeRealpath } from "../shared/utils";
import { isTestFilePath } from "../telemetry/verification";
import { warmupWorktree, type WorktreeWarmupReport } from "./worktree_warmup";

export { isTestFilePath };

interface GitResult {
  returncode: number;
  stdout: string;
  stderr: string;
}

interface RunGitOptions {
  /** Keep background Git work off the event loop so short-lived processes can exit. */
  background?: boolean;
}

interface SpawnGitOptions {
  timeout?: number;
  env?: NodeJS.ProcessEnv;
  background?: boolean;
  quotePath?: boolean;
  input?: Buffer;
  binary?: boolean;
}

const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024 * 1024;

const AMBIENT_GIT_OVERRIDE_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
  "GIT_PREFIX",
]);

function stripAmbientGitEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (!AMBIENT_GIT_OVERRIDE_KEYS.has(key.toUpperCase())) {
      clean[key] = value;
    }
  }
  return clean;
}

function spawnGit(
  cwd: string,
  args: string[],
  opts: SpawnGitOptions = {},
): Promise<{ returncode: number; stdout: Buffer; stderr: string }> {
  const { timeout = 30_000, background = false, quotePath = true, input, binary = false } = opts;
  const fullArgs = quotePath ? ["-c", "core.quotePath=false", ...args] : args;
  // Strip ambient GIT_* repo/diff overrides from process.env so git honors cwd
  // and emits standard diff output, while still allowing explicit internal opts.env overrides.
  const baseEnv = stripAmbientGitEnv(process.env);
  const env: NodeJS.ProcessEnv =
    opts.env && opts.env !== process.env ? { ...baseEnv, ...opts.env } : baseEnv;
  const usePipeStdin = input !== undefined || binary;

  return new Promise((resolve) => {
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (returncode: number, stderrOverride?: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      const stderrText = Buffer.concat(errChunks).toString("utf8");
      resolve({
        returncode,
        stdout: Buffer.concat(outChunks),
        stderr: stderrOverride !== undefined ? stderrText || stderrOverride : stderrText,
      });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", fullArgs, {
        cwd,
        env,
        stdio: [usePipeStdin ? "pipe" : "ignore", "pipe", "pipe"],
        detached: background && process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        returncode: 1,
        stdout: Buffer.alloc(0),
        stderr: (error as Error)?.message ?? String(error),
      });
      return;
    }

    if (background) {
      child.unref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        (stream as unknown as { unref?: () => void } | null)?.unref?.();
      }
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(1, "git command timed out");
    }, timeout);
    if (background) timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (binary || outBytes < MAX_STDOUT_BYTES) {
        outChunks.push(buf);
        outBytes += buf.length;
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (binary || errBytes < MAX_STDERR_BYTES) {
        errChunks.push(buf);
        errBytes += buf.length;
      }
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve({
        returncode: 1,
        stdout: binary ? Buffer.alloc(0) : Buffer.concat(outChunks),
        stderr: error.message,
      });
    });
    child.on("close", (code) => finish(code ?? 1));

    if (usePipeStdin) {
      if (input) child.stdin?.end(input);
      else child.stdin?.end();
    }
  });
}

export async function runGit(
  cwd: string,
  args: string[],
  timeout = 30_000,
  env?: NodeJS.ProcessEnv,
  options?: RunGitOptions,
): Promise<GitResult> {
  // Keep non-ASCII paths verbatim in status/diff/ls-files/numstat output.
  const res = await spawnGit(cwd, args, {
    timeout,
    env,
    background: options?.background === true,
    quotePath: true,
  });
  return { returncode: res.returncode, stdout: res.stdout.toString("utf8"), stderr: res.stderr };
}

async function runGitBuffer(
  cwd: string,
  args: string[],
  input?: Buffer,
  timeout = 30_000,
  env?: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: Buffer; stderr: string }> {
  const res = await spawnGit(cwd, args, { timeout, env, quotePath: false, input, binary: true });
  return { status: res.returncode, stdout: res.stdout, stderr: res.stderr };
}

// ---------------------------------------------------------------------------
// Pure non-I/O helpers
// ---------------------------------------------------------------------------

/** Split git output on LF, drop a trailing newline, and strip CR from CRLF lines. */
function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function isGitSha(value: string): boolean {
  return /^[0-9a-f]{40,64}$/i.test(value);
}

function normalizeBaseCommit(baseCommit?: string | null): string | null {
  if (typeof baseCommit !== "string") return null;
  const trimmed = baseCommit.trim();
  return trimmed && isGitSha(trimmed) ? trimmed : null;
}

function gitErr(res: GitResult, fallback: string): string {
  return res.stderr.trim() || res.stdout.trim() || fallback;
}

function diffSectionPath(section: string): string {
  const lines = splitLines(section);
  let fallback = "";
  for (const line of lines) {
    if (line.startsWith("@@ ")) break;
    if (line.startsWith("+++ ") && line !== "+++ /dev/null") {
      return line.slice(4).trim().replace(/^"+|"+$/g, "").replace(/^b\//, "");
    }
    if (line.startsWith("--- ") && line !== "--- /dev/null" && !fallback) {
      fallback = line.slice(4).trim().replace(/^"+|"+$/g, "").replace(/^a\//, "");
    }
  }
  if (fallback) return fallback;
  return /^diff --git (?:"?a\/.+?"?) (?:"?b\/(.+?)"?)$/.exec(lines[0] ?? "")?.[1] ?? "";
}

/**
 * Reorder unified `git diff` file sections so production/source files appear
 * before test files (`*.test.*`, `*.spec.*`, `tests/**`, `__tests__/**`),
 * preserving original order within each group.
 */
export function reorderDiffSourceFirst(patchText: string): string {
  if (!patchText) return patchText;
  const starts: number[] = patchText.startsWith("diff --git ") ? [0] : [];
  for (let from = 0; ; ) {
    const idx = patchText.indexOf("\ndiff --git ", from);
    if (idx < 0) break;
    starts.push(idx + 1);
    from = idx + 12;
  }
  if (starts.length <= 1) return patchText;

  const source: string[] = [];
  const tests: string[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const section = patchText.slice(starts[i], starts[i + 1] ?? patchText.length);
    (isTestFilePath(diffSectionPath(section)) ? tests : source).push(section);
  }
  if (!source.length || !tests.length) return patchText;

  const ordered = [...source, ...tests];
  const hadTrailingNl = patchText.endsWith("\n");
  let combined = starts[0] > 0 ? patchText.slice(0, starts[0]) : "";
  for (let i = 0; i < ordered.length; i += 1) {
    const part = ordered[i];
    const needNl = i < ordered.length - 1 || hadTrailingNl;
    combined += needNl && !part.endsWith("\n") ? `${part}\n` : part;
  }
  return combined;
}

function truncatePatchText(
  patchText: string,
  maxLines: number,
): { diff: string; diff_truncated: boolean } {
  const ordered = reorderDiffSourceFirst(patchText);
  const lines = splitLines(ordered);
  if (lines.length > maxLines) {
    return {
      diff: `${lines.slice(0, maxLines).join("\n")}\n... [truncated ${lines.length - maxLines} lines]`,
      diff_truncated: true,
    };
  }
  return { diff: ordered, diff_truncated: false };
}

function relativeInside(base: string, target: string): string | null {
  const rel = path.relative(base, target);
  if (rel === "") return ".";
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel;
}

async function bestEffortPrivateDir(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    await fs.promises.chmod(dir, PRIVATE_DIR_MODE);
  } catch {
    // Best-effort: a filesystem without POSIX modes still works.
  }
}

// ---------------------------------------------------------------------------
// Repository & worktree operations
// ---------------------------------------------------------------------------

/** Return the Git top-level directory for cwd, or null if not inside a repo. */
export async function getRepoRoot(cwd: string): Promise<string | null> {
  const res = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  const top = res.returncode === 0 ? res.stdout.trim() : "";
  return top ? safeRealpath(top) : null;
}

async function hasCommit(repoRoot: string): Promise<boolean> {
  return (await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"])).returncode === 0;
}

async function isWorktreeClean(
  dir: string,
  env?: NodeJS.ProcessEnv,
  options?: RunGitOptions,
): Promise<boolean> {
  const res = await runGit(dir, ["status", "--porcelain", "--untracked-files=all"], 10_000, env, options);
  return res.returncode === 0 && !res.stdout.trim();
}

interface CreateWorktreeResult {
  repo_root: string;
  worktree_root: string;
  effective_cwd: string;
  branch: string;
  base_commit: string | null;
  head_commit: string | null;
  source_had_uncommitted_changes: boolean;
  dirty_snapshot_applied: boolean;
  skipped_untracked_files: string[];
  warmup?: WorktreeWarmupReport;
}

const MAX_SNAPSHOT_UNTRACKED_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_UNTRACKED_TOTAL_BYTES = 32 * 1024 * 1024;
const SNAPSHOT_ADD_BATCH_FILES = 200;
const SNAPSHOT_ADD_BATCH_CHARS = 16 * 1024;

interface DirtySnapshotResult {
  snapshotCommit: string | null;
  skippedUntrackedFiles: string[];
  failed: boolean;
}

/**
 * Capture uncommitted tracked changes/deletions and bounded non-ignored untracked
 * files into a dangling commit `S` using an isolated temporary `GIT_INDEX_FILE`
 * (never mutating `.git/index`, `HEAD`, or working-tree files).
 */
async function captureDirtyWorkspaceSnapshot(
  repoRoot: string,
  headCommit: string,
): Promise<DirtySnapshotResult> {
  const skippedUntrackedFiles: string[] = [];
  let tempDir: string;
  try {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "brawn-snapshot-"));
  } catch {
    return { snapshotCommit: null, skippedUntrackedFiles, failed: true };
  }
  const snapshotEnv: NodeJS.ProcessEnv = {
    GIT_INDEX_FILE: path.join(tempDir, "index"),
    GIT_OPTIONAL_LOCKS: "0",
  };
  try {
    const readTree = await runGit(repoRoot, ["read-tree", headCommit], 30_000, snapshotEnv);
    if (readTree.returncode !== 0) {
      return { snapshotCommit: null, skippedUntrackedFiles, failed: true };
    }
    const addTracked = await runGit(repoRoot, ["add", "-u"], 120_000, snapshotEnv);
    if (addTracked.returncode !== 0) {
      return { snapshotCommit: null, skippedUntrackedFiles, failed: true };
    }

    const untrackedRes = await runGit(
      repoRoot,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      30_000,
      snapshotEnv,
    );
    if (untrackedRes.returncode !== 0) {
      return { snapshotCommit: null, skippedUntrackedFiles, failed: true };
    }

    const toStage: string[] = [];
    let totalBytes = 0;
    for (const rawPath of untrackedRes.stdout.split("\0")) {
      if (!rawPath) continue;
      if (rawPath.endsWith("/")) {
        skippedUntrackedFiles.push(rawPath.replace(/\/+$/, "") || rawPath);
        continue;
      }
      const absPath = path.join(repoRoot, rawPath);
      let lstat: fs.Stats;
      try {
        lstat = await fs.promises.lstat(absPath);
      } catch {
        skippedUntrackedFiles.push(rawPath);
        continue;
      }
      if (lstat.isDirectory()) {
        skippedUntrackedFiles.push(rawPath);
        continue;
      }
      if (lstat.isSymbolicLink()) {
        try {
          await fs.promises.stat(absPath);
        } catch {
          skippedUntrackedFiles.push(rawPath);
          continue;
        }
      } else if (!lstat.isFile()) {
        skippedUntrackedFiles.push(rawPath);
        continue;
      }
      if (
        lstat.size > MAX_SNAPSHOT_UNTRACKED_FILE_BYTES ||
        totalBytes + lstat.size > MAX_SNAPSHOT_UNTRACKED_TOTAL_BYTES
      ) {
        skippedUntrackedFiles.push(rawPath);
        continue;
      }
      totalBytes += lstat.size;
      toStage.push(rawPath);
    }

    if (toStage.length > 0) {
      let batch: string[] = [];
      let batchChars = 0;
      const flushBatch = async (): Promise<boolean> => {
        if (batch.length === 0) return true;
        const addRes = await runGit(repoRoot, ["add", "--", ...batch], 120_000, snapshotEnv);
        batch = [];
        batchChars = 0;
        return addRes.returncode === 0;
      };
      for (const filePath of toStage) {
        if (
          batch.length >= SNAPSHOT_ADD_BATCH_FILES ||
          (batch.length > 0 && batchChars + filePath.length >= SNAPSHOT_ADD_BATCH_CHARS)
        ) {
          if (!(await flushBatch())) {
            return { snapshotCommit: null, skippedUntrackedFiles, failed: true };
          }
        }
        batch.push(filePath);
        batchChars += filePath.length;
      }
      if (!(await flushBatch())) {
        return { snapshotCommit: null, skippedUntrackedFiles, failed: true };
      }
    }

    const [headTreeRes, writeTreeRes] = await Promise.all([
      runGit(repoRoot, ["rev-parse", `${headCommit}^{tree}`], 30_000, snapshotEnv),
      runGit(repoRoot, ["write-tree"], 30_000, snapshotEnv),
    ]);
    if (headTreeRes.returncode !== 0 || writeTreeRes.returncode !== 0) {
      return { snapshotCommit: null, skippedUntrackedFiles, failed: true };
    }
    const headTree = headTreeRes.stdout.trim();
    const snapTree = writeTreeRes.stdout.trim();
    if (!isGitSha(snapTree)) {
      return { snapshotCommit: null, skippedUntrackedFiles, failed: true };
    }
    if (snapTree === headTree) {
      return { snapshotCommit: null, skippedUntrackedFiles, failed: false };
    }

    const commitRes = await runGit(
      repoRoot,
      [
        "-c",
        "user.name=Brawn",
        "-c",
        "user.email=brawn@local",
        "-c",
        "commit.gpgsign=false",
        "commit-tree",
        snapTree,
        "-p",
        headCommit,
        "-m",
        "brawn dirty workspace baseline",
      ],
      30_000,
      snapshotEnv,
    );
    const snapshotCommit = commitRes.returncode === 0 ? normalizeBaseCommit(commitRes.stdout) : null;
    if (!snapshotCommit) {
      return { snapshotCommit: null, skippedUntrackedFiles, failed: true };
    }
    return { snapshotCommit, skippedUntrackedFiles, failed: false };
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export const WARM_POOL_DIR_PREFIX = "brawn-warm-";

type WarmPoolStatus = "empty" | "claiming" | "replenishing" | "ready";

interface WarmPoolSlot {
  status: WarmPoolStatus;
  dir: string | null;
  report: WorktreeWarmupReport | null;
  configKey: string | null;
  pending: Promise<void> | null;
}

const WARM_POOL = new Map<string, WarmPoolSlot>();

/** The warm pool is enabled by default outside tests and can be opted out via env. */
export function isWarmWorktreePoolEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = (env.BRAWN_WORKTREE_WARM_POOL ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
  if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") return true;
  return !(env.VITEST || process.env.VITEST);
}

function resetWarmSlot(slot: WarmPoolSlot, status: WarmPoolStatus = "empty"): void {
  slot.status = status;
  slot.dir = null;
  slot.report = null;
  slot.configKey = null;
}

function warmPoolSlot(repoRoot: string): WarmPoolSlot {
  let slot = WARM_POOL.get(repoRoot);
  if (!slot) {
    slot = { status: "empty", dir: null, report: null, configKey: null, pending: null };
    WARM_POOL.set(repoRoot, slot);
  }
  return slot;
}

function warmPoolConfigKey(env: Record<string, string | undefined>): string {
  return [
    process.platform,
    "BRAWN_WORKTREE_WARMUP",
    "BRAWN_WORKTREE_WARMUP_DIRS",
    "BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK",
    "BRAWN_WORKTREE_WARM_POOL",
  ]
    .map((key, idx) => (idx === 0 ? key : String(env[key] ?? "").trim()))
    .join("\u0000");
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** True when a `brawn-warm-*` directory is owned by an active in-memory warm slot. */
export function isActiveWarmWorktreeDir(dir: string): boolean {
  if (WARM_POOL.size === 0) return false;
  const target = safeRealpath(dir);
  for (const slot of WARM_POOL.values()) {
    if (slot.dir !== null && samePath(safeRealpath(slot.dir), target)) return true;
  }
  return false;
}

async function discardWarmWorktree(
  repoRoot: string,
  worktreeRoot: string,
  branchName: string | null = null,
  background = false,
): Promise<void> {
  if (!fs.existsSync(worktreeRoot)) return;
  try {
    await removeWorktree(repoRoot, worktreeRoot, branchName, background ? { background: true } : undefined);
  } catch {
    // removeWorktree already has a direct-removal fallback; keep claim failures non-fatal.
  }
}

async function verifyWarmWorktreeOwnership(
  repoRoot: string,
  warmDir: string,
  env: Record<string, string | undefined>,
): Promise<boolean> {
  const gitEnv = stripAmbientGitEnv(env);
  const [top, warmCommon, repoCommon] = await Promise.all([
    runGit(warmDir, ["rev-parse", "--show-toplevel"], 10_000, gitEnv),
    runGit(warmDir, ["rev-parse", "--git-common-dir"], 10_000, gitEnv),
    runGit(repoRoot, ["rev-parse", "--git-common-dir"], 10_000, gitEnv),
  ]);
  const [topPath, warmCommonPath, repoCommonPath] = [top, warmCommon, repoCommon].map((r) =>
    r.returncode === 0 ? r.stdout.trim() : "",
  );
  return Boolean(
    topPath &&
      warmCommonPath &&
      repoCommonPath &&
      samePath(safeRealpath(topPath), safeRealpath(warmDir)) &&
      samePath(
        safeRealpath(path.resolve(warmDir, warmCommonPath)),
        safeRealpath(path.resolve(repoRoot, repoCommonPath)),
      ),
  );
}

async function claimWarmWorktree(
  repoRoot: string,
  targetRoot: string,
  branchName: string,
  baseRef: string,
  env: Record<string, string | undefined>,
): Promise<{ warmup: WorktreeWarmupReport | null } | null> {
  if (!isWarmWorktreePoolEnabled(env)) return null;
  const slot = WARM_POOL.get(repoRoot);
  if (!slot || slot.status !== "ready" || slot.dir === null) return null;

  const warmDir = slot.dir;
  const report = slot.report;
  if (slot.configKey !== warmPoolConfigKey(env)) {
    resetWarmSlot(slot);
    await discardWarmWorktree(repoRoot, warmDir, null);
    return null;
  }

  resetWarmSlot(slot, "claiming");
  const gitEnv = stripAmbientGitEnv(env);
  let moved = false;
  let staleBranch: string | null = null;
  const targetExisted = fs.existsSync(targetRoot);
  try {
    if (targetExisted) throw new Error(`target worktree already exists: ${targetRoot}`);
    if (!fs.existsSync(warmDir)) throw new Error("warm worktree disappeared");
    if (!(await verifyWarmWorktreeOwnership(repoRoot, warmDir, gitEnv))) {
      throw new Error("warm worktree belongs to a different repository");
    }
    const branchCheck = await runGit(warmDir, ["symbolic-ref", "--quiet", "--short", "HEAD"], 10_000, gitEnv);
    if (branchCheck.returncode === 0) {
      const checkedOut = branchCheck.stdout.trim();
      if (checkedOut.startsWith("brawn/")) staleBranch = checkedOut;
      throw new Error("warm worktree is not detached");
    }
    if (!(await isWorktreeClean(warmDir, gitEnv))) throw new Error("warm worktree is not clean");

    await fs.promises.mkdir(path.dirname(targetRoot), { recursive: true, mode: PRIVATE_DIR_MODE });
    const moveRes = await runGit(repoRoot, ["worktree", "move", warmDir, targetRoot], 30_000, gitEnv);
    if (moveRes.returncode !== 0) throw new Error(gitErr(moveRes, "worktree move failed"));
    moved = true;

    const checkout = await runGit(targetRoot, ["checkout", "-B", branchName, baseRef], 30_000, gitEnv);
    if (checkout.returncode !== 0) throw new Error(gitErr(checkout, "checkout failed"));
    if (!(await isWorktreeClean(targetRoot, gitEnv))) {
      throw new Error("claimed worktree is not clean after checkout");
    }
    slot.status = "empty";
    return { warmup: report };
  } catch {
    if (moved) {
      await discardWarmWorktree(repoRoot, targetRoot, branchName);
    } else if (fs.existsSync(warmDir)) {
      await discardWarmWorktree(repoRoot, warmDir, staleBranch);
    } else if (!targetExisted && fs.existsSync(targetRoot)) {
      await discardWarmWorktree(repoRoot, targetRoot, null);
    }
    resetWarmSlot(slot);
    return null;
  }
}

function scheduleWarmPoolReplenish(
  repoRoot: string,
  parentDir: string,
  env: Record<string, string | undefined>,
): void {
  if (!isWarmWorktreePoolEnabled(env)) return;
  const slot = warmPoolSlot(repoRoot);
  if (slot.status !== "empty") return;
  slot.status = "replenishing";
  slot.configKey = warmPoolConfigKey(env);
  const run = async (): Promise<void> => {
    const gitEnv = stripAmbientGitEnv(env);
    const warmDir = path.join(parentDir, `${WARM_POOL_DIR_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`);
    slot.dir = warmDir;
    try {
      await fs.promises.mkdir(parentDir, { recursive: true, mode: PRIVATE_DIR_MODE });
      const add = await runGit(repoRoot, ["worktree", "add", "--detach", warmDir, "HEAD"], 30_000, gitEnv, {
        background: true,
      });
      if (add.returncode !== 0) throw new Error(gitErr(add, "warm worktree add failed"));
      await bestEffortPrivateDir(warmDir);
      const report = await warmupWorktree(repoRoot, warmDir, { env: gitEnv, background: true });
      if (!(await isWorktreeClean(warmDir, gitEnv, { background: true }))) {
        throw new Error("warm worktree is not clean after warmup");
      }
      slot.dir = warmDir;
      slot.report = report;
      slot.status = "ready";
    } catch {
      await discardWarmWorktree(repoRoot, warmDir, null, true);
      resetWarmSlot(slot);
    } finally {
      slot.pending = null;
    }
  };
  slot.pending = run();
  void slot.pending.catch(() => {});
}

/** Wait for any in-flight background warm-pool replenishment to settle. */
export async function waitForWarmPoolIdle(repoRoot?: string): Promise<void> {
  const target = repoRoot !== undefined ? safeRealpath(repoRoot) : undefined;
  while (true) {
    const pending: Promise<void>[] = [];
    for (const [key, slot] of WARM_POOL) {
      if ((target === undefined || samePath(safeRealpath(key), target)) && slot.pending !== null) {
        pending.push(slot.pending);
      }
    }
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }
}

/** Remove pooled warm worktrees and forget in-memory pool state. */
export async function clearWarmWorktreePool(
  repoRoot?: string,
  options?: { timeoutMs?: number; background?: boolean },
): Promise<void> {
  const background = options?.background === true;
  const target = repoRoot !== undefined ? safeRealpath(repoRoot) : undefined;
  const work = (async () => {
    await waitForWarmPoolIdle(target);
    for (const [key, slot] of [...WARM_POOL.entries()]) {
      if (target !== undefined && !samePath(safeRealpath(key), target)) continue;
      if (slot.dir) await discardWarmWorktree(key, slot.dir, null, background);
      WARM_POOL.delete(key);
    }
  })();
  const timeoutMs = options?.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    await work;
    return;
  }
  work.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Create an isolated Git worktree from HEAD (or a dirty-workspace snapshot), preserving any subdirectory offset. */
export async function createWorktree(
  cwd: string,
  worktreeRoot: string,
  branchName: string,
  env: Record<string, string | undefined> = process.env,
): Promise<CreateWorktreeResult> {
  const repoRoot = await getRepoRoot(cwd);
  if (repoRoot === null) {
    throw new Error(`Cannot create worktree: ${cwd} is not inside a Git repository.`);
  }
  const headRes = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (headRes.returncode !== 0) {
    throw new Error(
      `Cannot create a Git worktree because ${repoRoot} has no commits yet (unborn HEAD). ` +
        "Make an initial commit first, or dispatch with use_worktree: false.",
    );
  }
  const headCommit = normalizeBaseCommit(headRes.stdout);
  const dirtyCheck = await runGit(repoRoot, ["status", "--porcelain"], 15_000, {
    GIT_OPTIONAL_LOCKS: "0",
  });
  const sourceHadUncommittedChanges = dirtyCheck.stdout.trim().length > 0;

  let baseCommit = headCommit;
  let dirtySnapshotApplied = false;
  let skippedUntrackedFiles: string[] = [];
  if (sourceHadUncommittedChanges && headCommit !== null) {
    const snap = await captureDirtyWorkspaceSnapshot(repoRoot, headCommit);
    skippedUntrackedFiles = snap.skippedUntrackedFiles;
    if (snap.snapshotCommit !== null) {
      baseCommit = snap.snapshotCommit;
      dirtySnapshotApplied = true;
    }
  }

  const baseRef = baseCommit ?? "HEAD";
  const relSubpath = relativeInside(repoRoot, safeRealpath(cwd)) ?? ".";
  const parentDir = path.dirname(worktreeRoot);
  await fs.promises.mkdir(parentDir, { recursive: true, mode: PRIVATE_DIR_MODE });

  const warmClaim = await claimWarmWorktree(repoRoot, worktreeRoot, branchName, baseRef, env);
  if (warmClaim === null) {
    const res = await runGit(repoRoot, ["worktree", "add", "-b", branchName, worktreeRoot, baseRef]);
    if (res.returncode !== 0) {
      throw new Error(`git worktree add failed: ${gitErr(res, "")}`);
    }
  }
  await bestEffortPrivateDir(worktreeRoot);

  const resolvedWorktreeRoot = safeRealpath(worktreeRoot);
  let effectiveCwd =
    relSubpath === "." ? resolvedWorktreeRoot : safeRealpath(path.join(resolvedWorktreeRoot, relSubpath));
  if (!fs.existsSync(effectiveCwd)) effectiveCwd = resolvedWorktreeRoot;

  const warmup =
    warmClaim !== null
      ? warmClaim.warmup ?? (await warmupWorktree(repoRoot, resolvedWorktreeRoot, { env }))
      : await warmupWorktree(repoRoot, resolvedWorktreeRoot, { env });
  scheduleWarmPoolReplenish(repoRoot, parentDir, env);

  return {
    repo_root: repoRoot,
    worktree_root: resolvedWorktreeRoot,
    effective_cwd: effectiveCwd,
    branch: branchName,
    base_commit: baseCommit,
    head_commit: headCommit,
    source_had_uncommitted_changes: sourceHadUncommittedChanges,
    dirty_snapshot_applied: dirtySnapshotApplied,
    skipped_untracked_files: skippedUntrackedFiles,
    warmup,
  };
}

// ---------------------------------------------------------------------------
// Diff summaries & memoization
// ---------------------------------------------------------------------------

interface ChangedFileStat {
  path: string;
  additions: number;
  deletions: number;
}

interface DiffSummary {
  is_git_repo: boolean;
  changed_files: string[];
  changed_files_total?: number;
  /** Per-file numstat additions/deletions for the cockpit diff chips. */
  changed_file_stats?: ChangedFileStat[];
  diff_stat: string;
  diff?: string;
  diff_truncated?: boolean;
}

export interface IncrementalDiffSummary extends DiffSummary {
  is_git_repo: true;
  baseline_tree: string;
  end_tree: string;
  changed_files_total: number;
  insertions: number;
  deletions: number;
}

const DIFF_CACHE_LIMIT = 256;
const DIFF_CACHE = new Map<string, { at: number; value: DiffSummary }>();
const INCREMENTAL_CACHE = new Map<string, { at: number; value: IncrementalDiffSummary }>();

function cacheGet<T extends DiffSummary>(
  cache: Map<string, { at: number; value: T }>,
  key: string,
  ttlMs: number,
): T | null {
  if (ttlMs <= 0) return null;
  const cached = cache.get(key);
  return cached && Date.now() - cached.at < ttlMs ? (cloneDiffSummary(cached.value) as T) : null;
}

function cacheSet<T extends DiffSummary>(
  cache: Map<string, { at: number; value: T }>,
  key: string,
  value: T,
): void {
  if (cache.size >= DIFF_CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, { at: Date.now(), value });
}

function diffCacheKey(cwd: string, suffix?: string | null): string {
  return suffix ? `${cwd}\u0000${suffix}` : cwd;
}

/**
 * Invalidate cached diff summaries for one cwd (or every cwd when omitted).
 * Ensures terminal jobs always report fresh `changed_file_stats` / `diff_stat`.
 */
export function invalidateDiffCache(cwd?: string): void {
  if (!cwd) {
    DIFF_CACHE.clear();
    INCREMENTAL_CACHE.clear();
    return;
  }
  DIFF_CACHE.delete(cwd);
  let resolved = cwd;
  try {
    resolved = fs.realpathSync.native(cwd).replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
    if (resolved !== cwd) DIFF_CACHE.delete(resolved);
  } catch {
    // Missing cwd: exact key removal above is all we can do.
  }
  const prefixes = [...new Set([`${cwd}\u0000`, `${resolved}\u0000`])];
  for (const cache of [DIFF_CACHE, INCREMENTAL_CACHE]) {
    for (const key of cache.keys()) {
      if (prefixes.some((prefix) => key.startsWith(prefix))) cache.delete(key);
    }
  }
}

/** Pure in-memory cache lookup (never spawns git) for synchronous dashboard projections. */
export function getCachedDiffSummary(
  cwd: string,
  cacheTtlMs: number,
  baseCommit?: string | null,
): DiffSummary | null {
  return cacheGet(DIFF_CACHE, diffCacheKey(cwd, normalizeBaseCommit(baseCommit)), cacheTtlMs);
}

/** Pure in-memory incremental diff cache lookup (never spawns git). */
export function getCachedIncrementalDiffSummary(
  cwd: string,
  baselineTree: string,
  cacheTtlMs: number,
): IncrementalDiffSummary | null {
  if (!baselineTree || cacheTtlMs <= 0) return null;
  let resolved = cwd;
  try {
    resolved = safeRealpath(cwd);
  } catch {
    // ignore
  }
  return (
    cacheGet(INCREMENTAL_CACHE, diffCacheKey(resolved, baselineTree), cacheTtlMs) ??
    cacheGet(INCREMENTAL_CACHE, diffCacheKey(cwd, baselineTree), cacheTtlMs)
  );
}

/** Number of lines in a small text file, or null for binary/oversized files. */
async function cheapLineCount(absPath: string, maxBytes = 256 * 1024): Promise<number | null> {
  try {
    const stat = await fs.promises.stat(absPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
    const buffer = await fs.promises.readFile(absPath);
    if (buffer.includes(0)) return null;
    let lines = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      if (buffer[i] === 0x0a) lines += 1;
    }
    return buffer[buffer.length - 1] !== 0x0a ? lines + 1 : lines;
  } catch {
    return null;
  }
}

/** Normalize a `--numstat` path, collapsing rename notation to the new path. */
function numstatPath(rawPath: string): string {
  let value = rawPath.trim().replace(/^"|"$/g, "");
  if (value.includes(" => ")) {
    value = value.replace(/\{([^{}]*) => ([^{}]*)\}/g, "$2");
    if (value.includes(" => ")) value = value.split(" => ").pop() ?? value;
  }
  return value.trim();
}

/** Parse `git diff --numstat` output into deduplicated sorted file stats and totals. */
function parseNumstatOutput(output: string): {
  stats: ChangedFileStat[];
  changedFiles: string[];
  insertions: number;
  deletions: number;
} {
  const stats = new Map<string, ChangedFileStat>();
  const changedFiles: string[] = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of splitLines(output)) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const filePath = numstatPath(parts.slice(2).join("\t"));
    if (!filePath) continue;
    const additions = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const removed = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    insertions += additions;
    deletions += removed;
    const existing = stats.get(filePath);
    if (existing) {
      existing.additions += additions;
      existing.deletions += removed;
    } else {
      changedFiles.push(filePath);
      stats.set(filePath, { path: filePath, additions, deletions: removed });
    }
  }
  return {
    stats: [...stats.values()].sort((a, b) => a.path.localeCompare(b.path)),
    changedFiles,
    insertions,
    deletions,
  };
}

const MAX_STAT_UNTRACKED_FILES = 60;
const MAX_STAT_UNTRACKED_BYTES = 2 * 1024 * 1024;

async function resolveWorktreeBaseRef(worktreeRoot: string, baseCommit?: string | null): Promise<string> {
  const candidate = normalizeBaseCommit(baseCommit);
  if (candidate && (await runGit(worktreeRoot, ["cat-file", "-e", `${candidate}^{commit}`])).returncode === 0) {
    return candidate;
  }
  return "HEAD";
}

/** Collect per-file additions/deletions from `git diff --numstat` plus bounded untracked files. */
async function collectChangedFileStats(repoRoot: string, diffBase = "HEAD"): Promise<ChangedFileStat[]> {
  let numstat = await runGit(repoRoot, ["diff", "--numstat", diffBase]);
  if (numstat.returncode !== 0) {
    const [unstaged, staged] = await Promise.all([
      runGit(repoRoot, ["diff", "--numstat"]),
      runGit(repoRoot, ["diff", "--cached", "--numstat"]),
    ]);
    numstat = { returncode: 0, stdout: [unstaged.stdout, staged.stdout].filter(Boolean).join("\n"), stderr: "" };
  }
  const stats = new Map(parseNumstatOutput(numstat.stdout).stats.map((s) => [s.path, s]));

  const untracked = await runGit(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
  let scannedBytes = 0;
  let scannedFiles = 0;
  for (const rawPath of splitLines(untracked.stdout)) {
    if (scannedFiles >= MAX_STAT_UNTRACKED_FILES || scannedBytes >= MAX_STAT_UNTRACKED_BYTES) break;
    const entry = rawPath.trim();
    if (!entry || stats.has(entry)) continue;
    const absPath = path.isAbsolute(entry) ? entry : path.join(repoRoot, entry);
    let size = 0;
    try {
      size = (await fs.promises.stat(absPath)).size;
    } catch {
      continue;
    }
    if (size > 256 * 1024) continue;
    scannedFiles += 1;
    scannedBytes += size;
    const lines = await cheapLineCount(absPath);
    if (lines !== null) stats.set(entry, { path: entry, additions: lines, deletions: 0 });
  }
  return [...stats.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function syntheticDiffStat(stats: ChangedFileStat[]): string {
  return stats
    .map((s) => ` ${s.path} | ${s.additions + s.deletions} ${"+".repeat(Math.min(s.additions, 16))}${"-".repeat(Math.min(s.deletions, 16))}`.trimEnd())
    .join("\n");
}

function cloneDiffSummary(value: DiffSummary): DiffSummary {
  return {
    ...value,
    changed_files: [...value.changed_files],
    changed_file_stats: (value.changed_file_stats ?? []).map((stat) => ({ ...stat })),
  };
}

/** Collect a concise changed-files list, diffstat, and optional bounded patch. */
export async function getDiffSummary(
  cwd: string,
  includeDiff = false,
  maxLines = 250,
  cacheTtlMs = 0,
  baseCommit?: string | null,
): Promise<DiffSummary> {
  const normalizedBase = normalizeBaseCommit(baseCommit);
  const cacheKey = diffCacheKey(cwd, normalizedBase);
  if (!includeDiff) {
    const cached = cacheGet(DIFF_CACHE, cacheKey, cacheTtlMs);
    if (cached) return cached;
  }
  const repoRoot = await getRepoRoot(cwd);
  if (repoRoot === null) {
    return { is_git_repo: false, changed_files: [], diff_stat: "" };
  }

  const [statusRes, headBorn] = await Promise.all([
    runGit(repoRoot, ["status", "--porcelain"]),
    hasCommit(repoRoot),
  ]);
  const statusFiles = splitLines(statusRes.stdout).map((l) => l.slice(3).trim()).filter(Boolean);
  const diffBase = headBorn ? await resolveWorktreeBaseRef(repoRoot, normalizedBase) : "HEAD";

  const [statRes, changedFileStats] = await Promise.all([
    runGit(repoRoot, headBorn ? ["diff", diffBase, "--stat"] : ["diff", "--cached", "--stat"]),
    collectChangedFileStats(repoRoot, diffBase),
  ]);
  let diffStat = statRes.stdout.trim();
  if (headBorn && !diffStat && diffBase === "HEAD") {
    diffStat = (await runGit(repoRoot, ["diff", "--stat"])).stdout.trim();
  }
  if (!diffStat && changedFileStats.length > 0) diffStat = syntheticDiffStat(changedFileStats);

  const changedFiles = Array.from(new Set([...changedFileStats.map((s) => s.path), ...statusFiles]));
  const result: DiffSummary = {
    is_git_repo: true,
    changed_files: changedFiles.slice(0, 80),
    changed_files_total: changedFiles.length,
    changed_file_stats: changedFileStats,
    diff_stat: diffStat,
  };

  if (!includeDiff && cacheTtlMs > 0) cacheSet(DIFF_CACHE, cacheKey, result);
  if (includeDiff) {
    let patchText = (await runGit(repoRoot, headBorn ? ["diff", diffBase] : ["diff", "--cached"])).stdout;
    if (!patchText && diffBase === "HEAD") patchText = (await runGit(repoRoot, ["diff"])).stdout;
    Object.assign(result, truncatePatchText(patchText, maxLines));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Incremental workspace snapshots (baseline -> current end tree)
// ---------------------------------------------------------------------------

/**
 * Snapshot the whole workspace (tracked + staged + unstaged + untracked) into a
 * Git tree object without touching the real `.git/index` or working-tree files.
 */
export async function captureWorkspaceTree(cwd: string): Promise<string | null> {
  const repoRoot = await getRepoRoot(cwd);
  if (repoRoot === null) return null;
  let tempDir: string;
  try {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "brawn-index-"));
  } catch {
    return null;
  }
  const env: NodeJS.ProcessEnv = {
    GIT_INDEX_FILE: path.join(tempDir, "index"),
    GIT_OPTIONAL_LOCKS: "0",
  };
  try {
    if ((await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"], 30_000, env)).returncode === 0) {
      if ((await runGit(repoRoot, ["read-tree", "HEAD"], 30_000, env)).returncode !== 0) return null;
    }
    if ((await runGit(repoRoot, ["add", "-A"], 120_000, env)).returncode !== 0) return null;
    const writeTree = await runGit(repoRoot, ["write-tree"], 30_000, env);
    const tree = writeTree.returncode === 0 ? writeTree.stdout.trim() : "";
    return isGitSha(tree) ? tree : null;
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function treeExists(repoRoot: string, tree: string): Promise<boolean> {
  return isGitSha(tree) && (await runGit(repoRoot, ["cat-file", "-e", `${tree}^{tree}`])).returncode === 0;
}

/** Build a diff summary for an explicit immutable `baseline..end` tree pair. */
async function diffTrees(
  repoRoot: string,
  baselineTree: string,
  endTree: string,
  includeDiff: boolean,
  maxLines: number,
): Promise<IncrementalDiffSummary | null> {
  const range = ["-M", "--no-ext-diff", baselineTree, endTree];
  const [numstat, diffStat, diffRes] = await Promise.all([
    runGit(repoRoot, ["diff", "--numstat", ...range]),
    runGit(repoRoot, ["diff", "--stat", ...range]),
    includeDiff ? runGit(repoRoot, ["diff", ...range]) : Promise.resolve(null),
  ]);
  if (numstat.returncode !== 0) return null;
  const parsed = parseNumstatOutput(numstat.stdout);
  const result: IncrementalDiffSummary = {
    is_git_repo: true,
    baseline_tree: baselineTree,
    end_tree: endTree,
    changed_files: parsed.changedFiles.slice(0, 200),
    changed_files_total: parsed.changedFiles.length,
    changed_file_stats: parsed.stats,
    insertions: parsed.insertions,
    deletions: parsed.deletions,
    diff_stat: diffStat.stdout.trim(),
  };
  if (includeDiff && diffRes !== null) {
    Object.assign(result, truncatePatchText(diffRes.stdout, maxLines));
  }
  return result;
}

/** Diff the current workspace against a captured baseline tree. */
export async function getIncrementalDiffSummary(
  cwd: string,
  baselineTree: string,
  includeDiff = false,
  maxLines = 250,
  cacheTtlMs = 0,
): Promise<IncrementalDiffSummary | null> {
  if (!baselineTree) return null;
  const repoRoot = await getRepoRoot(cwd);
  if (repoRoot === null || !(await treeExists(repoRoot, baselineTree))) return null;
  const cacheKey = diffCacheKey(repoRoot, baselineTree);
  if (!includeDiff) {
    const cached = cacheGet(INCREMENTAL_CACHE, cacheKey, cacheTtlMs);
    if (cached) return cached;
  }
  const endTree = await captureWorkspaceTree(repoRoot);
  if (endTree === null) return null;
  const result = await diffTrees(repoRoot, baselineTree, endTree, includeDiff, maxLines);
  if (result !== null && !includeDiff && cacheTtlMs > 0) cacheSet(INCREMENTAL_CACHE, cacheKey, result);
  return result;
}

/** Diff two frozen tree objects directly (for terminal jobs with recorded end trees). */
export async function getTreeRangeDiffSummary(
  cwd: string,
  baselineTree: string,
  endTree: string,
  includeDiff = false,
  maxLines = 250,
): Promise<IncrementalDiffSummary | null> {
  if (!baselineTree || !endTree) return null;
  const repoRoot = await getRepoRoot(cwd);
  if (
    repoRoot === null ||
    !(await treeExists(repoRoot, baselineTree)) ||
    !(await treeExists(repoRoot, endTree))
  ) {
    return null;
  }
  return diffTrees(repoRoot, baselineTree, endTree, includeDiff, maxLines);
}

// ---------------------------------------------------------------------------
// Worktree apply & removal
// ---------------------------------------------------------------------------

function parseNameStatusZ(stdout: string): string[] {
  const parts = stdout.split("\0");
  const paths: string[] = [];
  let index = 0;
  while (index < parts.length) {
    const status = parts[index] ?? "";
    index += 1;
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = parts[index] ?? "";
      const newPath = parts[index + 1] ?? "";
      index += 2;
      if (oldPath) paths.push(oldPath);
      if (newPath) paths.push(newPath);
    } else {
      const changedPath = parts[index] ?? "";
      index += 1;
      if (changedPath) paths.push(changedPath);
    }
  }
  return paths;
}

/**
 * List every workspace path changed relative to `baseCommit` (or HEAD),
 * including both sides of renames/copies and all untracked files.
 * Returns `null` when the worktree is missing or Git fails so callers can fail closed.
 */
export async function listWorktreeChangedPaths(
  worktreeRoot: string,
  baseCommit?: string | null,
): Promise<string[] | null> {
  if (!fs.existsSync(worktreeRoot)) return null;
  const diffBase = await resolveWorktreeBaseRef(worktreeRoot, baseCommit);
  const [diffRes, untrackedRes] = await Promise.all([
    runGit(worktreeRoot, ["diff", "--name-status", "-z", diffBase]),
    runGit(worktreeRoot, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  if (diffRes.returncode !== 0 || untrackedRes.returncode !== 0) return null;
  const changed = new Set<string>();
  for (const changedPath of parseNameStatusZ(diffRes.stdout)) changed.add(changedPath);
  for (const untrackedPath of untrackedRes.stdout.split("\0")) {
    if (untrackedPath) changed.add(untrackedPath);
  }
  return [...changed].sort();
}

interface ApplyWorktreeResult {
  applied: boolean;
  error?: string;
  details?: string;
  message?: string;
  target_repo?: string;
  changed_files?: string[];
  diff_stat?: string;
}

/** Collect a binary patch from worktreeRoot against baseCommit ?? HEAD (incl. untracked + committed changes). */
async function collectWorktreeDiff(worktreeRoot: string, baseCommit?: string | null): Promise<Buffer> {
  const untracked = await runGit(worktreeRoot, ["ls-files", "--others", "--exclude-standard"]);
  const untrackedFiles = splitLines(untracked.stdout).filter((f) => f.trim() !== "");
  if (untrackedFiles.length > 0) {
    await runGit(worktreeRoot, ["add", "-N", "--", ...untrackedFiles]);
  }
  const diffBase = await resolveWorktreeBaseRef(worktreeRoot, baseCommit);
  try {
    return (await runGitBuffer(worktreeRoot, ["-c", "core.quotePath=false", "diff", "--binary", diffBase])).stdout;
  } finally {
    if (untrackedFiles.length > 0) {
      await runGit(worktreeRoot, ["reset", "--", ...untrackedFiles]);
    }
  }
}

type FileSnapshotKind = "missing" | "file" | "symlink" | "other";

interface FileSnapshot {
  kind: FileSnapshotKind;
  content?: Buffer;
  mode?: number;
  executable?: boolean;
}

type PlannedMergeOp =
  | { kind: "delete"; relPath: string }
  | { kind: "write_file"; relPath: string; content: Buffer; mode?: number }
  | { kind: "write_symlink"; relPath: string; target: string };

interface MergeConflictEntry {
  path: string;
  reason: string;
}

const NO_OPTIONAL_LOCKS_ENV: NodeJS.ProcessEnv = { GIT_OPTIONAL_LOCKS: "0" };

function isBinaryBuffer(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

function isStrictlyUniformCrlf(buf: Buffer): boolean {
  let crlf = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      if (i > 0 && buf[i - 1] === 0x0d) crlf += 1;
      else return false;
    }
  }
  return crlf > 0;
}

function normalizeTextLf(buf: Buffer): Buffer {
  if (!buf.includes(0x0d)) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  let write = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) {
      continue;
    }
    out[write] = buf[i];
    write += 1;
  }
  return write === buf.length ? buf : out.subarray(0, write);
}

function applyTextEol(buf: Buffer, eol: "\r\n" | "\n"): Buffer {
  if (eol === "\n") return buf;
  const lf = normalizeTextLf(buf);
  let extra = 0;
  for (let i = 0; i < lf.length; i += 1) {
    if (lf[i] === 0x0a) extra += 1;
  }
  if (extra === 0) return lf;
  const out = Buffer.allocUnsafe(lf.length + extra);
  let write = 0;
  for (let i = 0; i < lf.length; i += 1) {
    if (lf[i] === 0x0a) {
      out[write] = 0x0d;
      write += 1;
    }
    out[write] = lf[i];
    write += 1;
  }
  return out;
}

function snapshotsEqual(left: FileSnapshot, right: FileSnapshot, normalizeTextEol = false): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "missing") return true;
  if (left.kind === "symlink") {
    return Buffer.compare(left.content ?? Buffer.alloc(0), right.content ?? Buffer.alloc(0)) === 0;
  }
  if (left.kind === "file") {
    const leftBuf = left.content ?? Buffer.alloc(0);
    const rightBuf = right.content ?? Buffer.alloc(0);
    const sameContent =
      normalizeTextEol && !isBinaryBuffer(leftBuf) && !isBinaryBuffer(rightBuf)
        ? Buffer.compare(normalizeTextLf(leftBuf), normalizeTextLf(rightBuf)) === 0
        : Buffer.compare(leftBuf, rightBuf) === 0;
    if (!sameContent) {
      return false;
    }
    return process.platform === "win32" || Boolean(left.executable) === Boolean(right.executable);
  }
  return false;
}

async function readDiskSnapshot(rootDir: string, relPath: string): Promise<FileSnapshot> {
  const fullPath = path.join(rootDir, relPath);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(fullPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "other" };
  }
  if (stat.isSymbolicLink()) {
    try {
      const target = await fs.promises.readlink(fullPath);
      return { kind: "symlink", content: Buffer.from(target, "utf8") };
    } catch {
      return { kind: "other" };
    }
  }
  if (stat.isFile()) {
    try {
      const content = await fs.promises.readFile(fullPath);
      const mode = stat.mode & 0o777;
      const executable = process.platform !== "win32" ? (stat.mode & 0o111) !== 0 : false;
      return { kind: "file", content, mode, executable };
    } catch {
      return { kind: "other" };
    }
  }
  return { kind: "other" };
}

async function readBaseTreeEntries(
  repoRoot: string,
  baseCommit: string,
  relPaths: string[],
): Promise<Map<string, { mode: string; type: string; sha: string }> | null> {
  const entries = new Map<string, { mode: string; type: string; sha: string }>();
  for (let i = 0; i < relPaths.length; i += SNAPSHOT_ADD_BATCH_FILES) {
    const batch = relPaths.slice(i, i + SNAPSHOT_ADD_BATCH_FILES);
    const res = await runGit(
      repoRoot,
      ["ls-tree", "-z", baseCommit, "--", ...batch],
      30_000,
      NO_OPTIONAL_LOCKS_ENV,
    );
    if (res.returncode !== 0) return null;
    for (const record of res.stdout.split("\0")) {
      if (!record) continue;
      const tabIdx = record.indexOf("\t");
      if (tabIdx < 0) continue;
      const meta = record.slice(0, tabIdx).split(" ");
      const entryPath = record.slice(tabIdx + 1);
      if (meta.length >= 3 && entryPath) {
        entries.set(entryPath, { mode: meta[0], type: meta[1], sha: meta[2] });
      }
    }
  }
  return entries;
}

async function readBaseSnapshot(
  repoRoot: string,
  entry: { mode: string; type: string; sha: string } | undefined,
): Promise<FileSnapshot> {
  if (!entry) return { kind: "missing" };
  if (entry.type !== "blob") return { kind: "other" };
  const blobRes = await runGitBuffer(
    repoRoot,
    ["cat-file", "blob", entry.sha],
    undefined,
    30_000,
    NO_OPTIONAL_LOCKS_ENV,
  );
  if (blobRes.status !== 0) return { kind: "other" };
  if (entry.mode === "120000") {
    return { kind: "symlink", content: blobRes.stdout };
  }
  if (entry.mode === "100644" || entry.mode === "100755") {
    const executable = entry.mode === "100755";
    return {
      kind: "file",
      content: blobRes.stdout,
      mode: executable ? 0o755 : 0o644,
      executable,
    };
  }
  return { kind: "other" };
}

async function removeEmptyParentDirs(repoRoot: string, startDir: string): Promise<void> {
  const resolvedRoot = safeRealpath(repoRoot);
  let current = startDir;
  while (true) {
    const resolvedCurrent = safeRealpath(current);
    if (samePath(resolvedCurrent, resolvedRoot)) break;
    if (relativeInside(resolvedRoot, resolvedCurrent) === null) break;
    try {
      await fs.promises.rmdir(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

async function writeFileAtomic(absPath: string, content: Buffer, mode?: number): Promise<void> {
  const dir = path.dirname(absPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.brawn-merge-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    await fs.promises.writeFile(tmpPath, content);
    if (process.platform !== "win32" && mode !== undefined) {
      await fs.promises.chmod(tmpPath, mode);
    }
    await fs.promises.rename(tmpPath, absPath);
  } catch (error) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/**
 * Transactional, index-free 3-way fallback merge (`base` from `baseCommit`,
 * `ours` from live `targetRepoRoot`, `theirs` from `worktreeRoot`).
 * Commits files ONLY if every changed path resolves with 0 conflicts; otherwise
 * leaves `targetRepoRoot` and `.git/index` 100% untouched.
 */
async function tryThreeWayMergeWorktree(
  worktreeRoot: string,
  targetRepoRoot: string,
  baseCommit: string,
): Promise<{ applied: boolean; conflicts: MergeConflictEntry[]; error?: string }> {
  const [diffRes, untrackedRes] = await Promise.all([
    runGit(
      worktreeRoot,
      ["diff", "--name-status", "--no-renames", "-z", baseCommit],
      30_000,
      NO_OPTIONAL_LOCKS_ENV,
    ),
    runGit(
      worktreeRoot,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      30_000,
      NO_OPTIONAL_LOCKS_ENV,
    ),
  ]);
  if (diffRes.returncode !== 0 || untrackedRes.returncode !== 0) {
    return { applied: false, conflicts: [], error: "failed to enumerate worktree changes" };
  }

  const changedSet = new Set<string>();
  for (const changedPath of parseNameStatusZ(diffRes.stdout)) changedSet.add(changedPath);
  for (const untrackedPath of untrackedRes.stdout.split("\0")) {
    if (untrackedPath) changedSet.add(untrackedPath);
  }
  const changedPaths = [...changedSet].sort();
  if (changedPaths.length === 0) {
    return { applied: false, conflicts: [], error: "no changed paths found for 3-way merge" };
  }

  const resolvedTargetRoot = safeRealpath(targetRepoRoot);
  const conflicts: MergeConflictEntry[] = [];
  for (const relPath of changedPaths) {
    const absTarget = path.resolve(resolvedTargetRoot, relPath);
    const inside = relativeInside(resolvedTargetRoot, absTarget);
    if (inside === null || inside === "." || relPath === ".git" || relPath.startsWith(".git/")) {
      conflicts.push({ path: relPath, reason: "unsafe path outside target repo" });
    }
  }
  if (conflicts.length > 0) {
    return { applied: false, conflicts };
  }

  const baseEntries = await readBaseTreeEntries(targetRepoRoot, baseCommit, changedPaths);
  if (baseEntries === null) {
    return { applied: false, conflicts: [], error: "failed to read base tree entries" };
  }

  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "brawn-3way-"));
  const plannedOps: PlannedMergeOp[] = [];
  try {
    let mergeIndex = 0;
    for (const relPath of changedPaths) {
      const [base, ours, theirs] = await Promise.all([
        readBaseSnapshot(targetRepoRoot, baseEntries.get(relPath)),
        readDiskSnapshot(targetRepoRoot, relPath),
        readDiskSnapshot(worktreeRoot, relPath),
      ]);

      if (base.kind === "other" || ours.kind === "other" || theirs.kind === "other") {
        conflicts.push({ path: relPath, reason: "unsupported entry type (directory, submodule, or special file)" });
        continue;
      }
      if (snapshotsEqual(theirs, base) || snapshotsEqual(ours, theirs)) {
        continue;
      }
      const oursExactBase = snapshotsEqual(ours, base);
      const oursNormBase = oursExactBase || snapshotsEqual(ours, base, true);
      const theirsNormBase = snapshotsEqual(theirs, base, true);

      // Skip when `theirs` only differs from `base` by EOL (e.g. CRLF checkout),
      // unless `ours` is byte-identical to `base` (intentional EOL-only conversion).
      if (theirsNormBase && !oursExactBase) {
        continue;
      }
      if (oursNormBase) {
        if (theirs.kind === "missing") {
          plannedOps.push({ kind: "delete", relPath });
        } else if (theirs.kind === "symlink") {
          plannedOps.push({
            kind: "write_symlink",
            relPath,
            target: (theirs.content ?? Buffer.alloc(0)).toString("utf8"),
          });
        } else {
          const baseContent = base.content ?? Buffer.alloc(0);
          const theirsContent = theirs.content ?? Buffer.alloc(0);
          const oursContent = ours.content ?? Buffer.alloc(0);
          const shouldPreserveOursCrlf =
            !oursExactBase &&
            base.kind === "file" &&
            ours.kind === "file" &&
            !isBinaryBuffer(baseContent) &&
            !isBinaryBuffer(oursContent) &&
            !isBinaryBuffer(theirsContent) &&
            !baseContent.includes(0x0d) &&
            isStrictlyUniformCrlf(oursContent) &&
            !theirsContent.includes(0x0d);
          plannedOps.push({
            kind: "write_file",
            relPath,
            content: shouldPreserveOursCrlf ? applyTextEol(theirsContent, "\r\n") : theirsContent,
            mode: theirs.mode,
          });
        }
        continue;
      }

      // Both ours and theirs differ from base; accept EOL-equivalent files (e.g. add/add) as converged.
      if (snapshotsEqual(ours, theirs, true)) {
        continue;
      }

      // Both ours and theirs differ from base and from each other.
      if (base.kind === "missing") {
        conflicts.push({ path: relPath, reason: "add/add conflict" });
        continue;
      }
      if (ours.kind === "missing" || theirs.kind === "missing") {
        conflicts.push({ path: relPath, reason: "modify/delete conflict" });
        continue;
      }
      if (base.kind !== "file" || ours.kind !== "file" || theirs.kind !== "file") {
        conflicts.push({ path: relPath, reason: "file type or symlink conflict" });
        continue;
      }

      const baseContent = base.content ?? Buffer.alloc(0);
      const oursContent = ours.content ?? Buffer.alloc(0);
      const theirsContent = theirs.content ?? Buffer.alloc(0);
      if (isBinaryBuffer(baseContent) || isBinaryBuffer(oursContent) || isBinaryBuffer(theirsContent)) {
        conflicts.push({ path: relPath, reason: "binary conflict" });
        continue;
      }

      const oursMode = ours.mode ?? 0o644;
      const theirsChangedExec =
        process.platform !== "win32" && Boolean(theirs.executable) !== Boolean(base.executable);
      const mergedMode = theirsChangedExec
        ? theirs.executable
          ? oursMode | ((oursMode & 0o444) >> 2) || 0o755
          : oursMode & ~0o111
        : oursMode;

      const oursUniformCrlf = isStrictlyUniformCrlf(oursContent);
      const baseLf = normalizeTextLf(baseContent);
      const oursLf = normalizeTextLf(oursContent);
      const theirsLf = normalizeTextLf(theirsContent);

      let mergedContent: Buffer;
      if (Buffer.compare(oursLf, baseLf) === 0) {
        const shouldPreserveOursCrlf =
          Buffer.compare(oursContent, baseContent) !== 0 &&
          !baseContent.includes(0x0d) &&
          oursUniformCrlf &&
          !theirsContent.includes(0x0d);
        mergedContent = shouldPreserveOursCrlf ? applyTextEol(theirsLf, "\r\n") : theirsContent;
      } else if (Buffer.compare(theirsLf, baseLf) === 0 || Buffer.compare(oursLf, theirsLf) === 0) {
        mergedContent = oursContent;
      } else {
        const fileDir = path.join(tempDir, `f-${mergeIndex++}`);
        await fs.promises.mkdir(fileDir, { recursive: true });
        const oursTmp = path.join(fileDir, "ours");
        const baseTmp = path.join(fileDir, "base");
        const theirsTmp = path.join(fileDir, "theirs");
        await Promise.all([
          fs.promises.writeFile(oursTmp, oursLf),
          fs.promises.writeFile(baseTmp, baseLf),
          fs.promises.writeFile(theirsTmp, theirsLf),
        ]);
        const mergeRes = await runGitBuffer(
          fileDir,
          ["merge-file", "-p", "--quiet", oursTmp, baseTmp, theirsTmp],
          undefined,
          30_000,
          NO_OPTIONAL_LOCKS_ENV,
        );
        if (mergeRes.status !== 0) {
          conflicts.push({ path: relPath, reason: "overlapping line conflict" });
          continue;
        }
        const restoreCrlf =
          oursUniformCrlf &&
          (isStrictlyUniformCrlf(theirsContent) || !theirsContent.includes(0x0d));
        mergedContent = restoreCrlf ? applyTextEol(mergeRes.stdout, "\r\n") : mergeRes.stdout;
      }

      plannedOps.push({
        kind: "write_file",
        relPath,
        content: mergedContent,
        mode: mergedMode,
      });
    }

    // Verify no file/directory ancestor collision before writing anything.
    const deletedPaths = new Set(
      plannedOps.filter((op) => op.kind === "delete").map((op) => op.relPath),
    );
    for (const op of plannedOps) {
      if (op.kind === "delete") continue;
      const parts = op.relPath.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const ancestor = parts.slice(0, i).join("/");
        if (deletedPaths.has(ancestor)) continue;
        try {
          const st = await fs.promises.lstat(path.join(targetRepoRoot, ancestor));
          if (!st.isDirectory()) {
            conflicts.push({
              path: op.relPath,
              reason: `parent path '${ancestor}' is not a directory`,
            });
            break;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
            conflicts.push({
              path: op.relPath,
              reason: `cannot inspect parent path '${ancestor}'`,
            });
            break;
          }
        }
      }
    }

    if (conflicts.length > 0) {
      return { applied: false, conflicts };
    }

    // Transactional commit: all conflicts are 0; execute deletes before writes.
    for (const op of plannedOps) {
      if (op.kind !== "delete") continue;
      const absPath = path.join(targetRepoRoot, op.relPath);
      try {
        await fs.promises.unlink(absPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
      await removeEmptyParentDirs(targetRepoRoot, path.dirname(absPath));
    }
    for (const op of plannedOps) {
      if (op.kind === "delete") continue;
      const absPath = path.join(targetRepoRoot, op.relPath);
      if (op.kind === "write_file") {
        await writeFileAtomic(absPath, op.content, op.mode);
      } else {
        await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
        try {
          await fs.promises.unlink(absPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        }
        await fs.promises.symlink(op.target, absPath);
      }
    }
    return { applied: true, conflicts: [] };
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Generate a binary patch from worktreeRoot (incl. worker commits & untracked files) and apply it. */
export async function applyWorktreeToRepo(
  worktreeRoot: string,
  targetRepoRoot: string,
  baseCommit?: string | null,
): Promise<ApplyWorktreeResult> {
  if (!fs.existsSync(worktreeRoot)) {
    return { applied: false, error: `Worktree directory not found: ${worktreeRoot}` };
  }
  const patchBytes = await collectWorktreeDiff(worktreeRoot, baseCommit);
  if (!patchBytes.toString("utf8").trim()) {
    return { applied: false, message: "No changes found in worktree." };
  }

  const checkRes = await runGitBuffer(targetRepoRoot, ["apply", "--check", "-"], patchBytes);
  if (checkRes.status === 0) {
    const applyRes = await runGitBuffer(targetRepoRoot, ["apply", "-"], patchBytes);
    if (applyRes.status !== 0) {
      return { applied: false, error: `git apply failed: ${applyRes.stderr.trim()}` };
    }
  } else {
    const normalizedBase = normalizeBaseCommit(baseCommit);
    const hasValidBase =
      normalizedBase !== null &&
      (
        await runGit(
          targetRepoRoot,
          ["cat-file", "-e", `${normalizedBase}^{commit}`],
          10_000,
          NO_OPTIONAL_LOCKS_ENV,
        )
      ).returncode === 0;
    if (!hasValidBase) {
      return {
        applied: false,
        error: "Patch conflict detected during git apply --check; target repo left untouched.",
        details: checkRes.stderr.trim(),
      };
    }

    const fallback = await tryThreeWayMergeWorktree(worktreeRoot, targetRepoRoot, normalizedBase);
    if (!fallback.applied) {
      const conflictPaths = [...new Set(fallback.conflicts.map((entry) => entry.path))];
      const conflictSummary =
        conflictPaths.length > 0 ? ` Conflicting path(s): ${conflictPaths.join(", ")}` : "";
      const fallbackDetails =
        fallback.conflicts.length > 0
          ? `3-way merge conflicts:\n${fallback.conflicts.map((entry) => `${entry.path}: ${entry.reason}`).join("\n")}`
          : fallback.error ?? "";
      return {
        applied: false,
        error: `Patch conflict detected during git apply --check; target repo left untouched.${conflictSummary}`,
        details: [checkRes.stderr.trim(), fallbackDetails].filter(Boolean).join("\n\n"),
      };
    }
  }

  invalidateDiffCache(targetRepoRoot);
  const summary = await getDiffSummary(targetRepoRoot, false);
  return {
    applied: true,
    target_repo: targetRepoRoot,
    changed_files: summary.changed_files ?? [],
    diff_stat: summary.diff_stat ?? "",
  };
}

interface RemoveWorktreeResult {
  cleaned: boolean;
  messages: string[];
}

interface RemoveWorktreeOptions {
  /** Keep background cleanup from holding a short-lived Node process open. */
  background?: boolean;
}

const SKIP_REAL_DESCEND_DIRS = new Set([".git", "node_modules", ".venv", "venv"]);

/** Remove a single symlink or Windows NTFS directory junction without touching its target. */
async function detachSymlinkOrJunction(target: string): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(target);
  } catch {
    return;
  }
  if (!stat.isSymbolicLink()) return;
  try {
    await fs.promises.unlink(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return;
    if (code === "EPERM" || code === "EISDIR") {
      await fs.promises.rmdir(target);
      return;
    }
    throw error;
  }
}

/** Detach symlinks and Windows NTFS junctions before removal so git/rm never traverses targets. */
async function detachWorktreeSymlinks(worktreeRoot: string, maxDepth = 6): Promise<void> {
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(worktreeRoot);
  } catch {
    return;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: worktreeRoot, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isSymbolicLink()) {
        await detachSymlinkOrJunction(fullPath).catch(() => {});
        continue;
      }
      if (entry.name === ".git") continue;
      let isDir = entry.isDirectory();
      if (process.platform === "win32" || (!isDir && !entry.isFile())) {
        try {
          const st = await fs.promises.lstat(fullPath);
          if (st.isSymbolicLink()) {
            await detachSymlinkOrJunction(fullPath).catch(() => {});
            continue;
          }
          isDir = st.isDirectory();
        } catch {
          continue;
        }
      }
      if (isDir && current.depth < maxDepth && !SKIP_REAL_DESCEND_DIRS.has(entry.name)) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }
}

/** Force-remove a Git worktree and its temporary local branch. */
export async function removeWorktree(
  repoRoot: string,
  worktreeRoot: string,
  branchName: string | null = null,
  options: RemoveWorktreeOptions = {},
): Promise<RemoveWorktreeResult> {
  const messages: string[] = [];
  let failed = false;
  const resolvedRepoRoot = safeRealpath(repoRoot);
  const resolvedWorktreeRoot = safeRealpath(worktreeRoot);

  const pruneWorktree = async (okMessage: string): Promise<void> => {
    const prune = await runGit(resolvedRepoRoot, ["worktree", "prune"], 30_000, undefined, options);
    if (prune.returncode === 0) {
      messages.push(okMessage);
    } else {
      failed = true;
      messages.push(`Worktree prune failed: ${prune.stderr.trim() || "unknown error"}`);
    }
  };

  if (fs.existsSync(resolvedWorktreeRoot)) {
    if (resolvedWorktreeRoot !== resolvedRepoRoot) {
      await detachWorktreeSymlinks(resolvedWorktreeRoot);
    }
    const tryGitRemove = async (target: string): Promise<GitResult> => {
      const maxAttempts =
        process.platform === "win32" && fs.existsSync(path.join(resolvedWorktreeRoot, ".git")) ? 3 : 1;
      let lastRes: GitResult = { returncode: 1, stdout: "", stderr: "" };
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        lastRes = await runGit(resolvedRepoRoot, ["worktree", "remove", "--force", target], 30_000, undefined, options);
        if (lastRes.returncode === 0 || /not a working tree/i.test(`${lastRes.stderr}\n${lastRes.stdout}`) || attempt + 1 >= maxAttempts) {
          return lastRes;
        }
        await new Promise((resolve) => setTimeout(resolve, 75 * (attempt + 1)));
      }
      return lastRes;
    };

    let res = await tryGitRemove(resolvedWorktreeRoot);
    if (res.returncode !== 0 && resolvedWorktreeRoot !== worktreeRoot) {
      const fallbackRes = await tryGitRemove(worktreeRoot);
      if (fallbackRes.returncode === 0) res = fallbackRes;
    }
    if (res.returncode === 0) {
      messages.push(`Removed worktree ${worktreeRoot}`);
    } else {
      failed = true;
      messages.push(`Worktree remove failed: ${gitErr(res, "unknown error")}`);
      try {
        await rmWithRetryAsync(resolvedWorktreeRoot);
        if (fs.existsSync(resolvedWorktreeRoot)) {
          messages.push(`Worktree directory still exists after removal: ${worktreeRoot}`);
        } else {
          await pruneWorktree("Removed worktree directory directly and pruned metadata.");
        }
      } catch (error) {
        messages.push(`Worktree directory removal failed: ${(error as Error)?.message ?? String(error)}`);
      }
    }
  } else {
    await pruneWorktree("Worktree already absent; pruned metadata.");
  }

  // Never delete the branch while the worktree checkout still exists.
  if (fs.existsSync(resolvedWorktreeRoot)) {
    messages.push(`Worktree still present: ${worktreeRoot}`);
    return { cleaned: false, messages };
  }

  if (branchName) {
    const bres = await runGit(resolvedRepoRoot, ["branch", "-D", branchName], 30_000, undefined, options);
    if (bres.returncode === 0) {
      messages.push(`Deleted branch ${branchName}`);
    } else {
      failed = true;
      messages.push(`Branch delete failed for ${branchName}: ${gitErr(bres, "unknown error")}`);
    }
  }

  return { cleaned: !failed && !fs.existsSync(resolvedWorktreeRoot), messages };
}
