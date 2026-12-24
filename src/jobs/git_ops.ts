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
import { warmupWorktree, type WorktreeWarmupReport } from "./worktree_warmup";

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

function spawnGit(
  cwd: string,
  args: string[],
  opts: SpawnGitOptions = {},
): Promise<{ returncode: number; stdout: Buffer; stderr: string }> {
  const { timeout = 30_000, background = false, quotePath = true, input, binary = false } = opts;
  const fullArgs = quotePath ? ["-c", "core.quotePath=false", ...args] : args;
  // Partial caller envs must never strip PATH/SystemRoot needed to launch git.
  const env: NodeJS.ProcessEnv = opts.env ? { ...process.env, ...opts.env } : process.env;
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
): Promise<{ status: number; stdout: Buffer; stderr: string }> {
  const res = await spawnGit(cwd, args, { timeout, quotePath: false, input, binary: true });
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

const TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__)\//i;
const TEST_FILE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[^/]+|test_[^/]+\.py|[^/]+_test\.(?:go|py))$/i;

/** True when a repo-relative path refers to a test file or test directory. */
export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^"+|"+$/g, "")
    .replace(/^(?:a|b)\//, "")
    .replace(/^\.\//, "");
  return Boolean(normalized) && (TEST_DIR_RE.test(normalized) || TEST_FILE_RE.test(normalized));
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
  source_had_uncommitted_changes: boolean;
  warmup?: WorktreeWarmupReport;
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
  const [top, warmCommon, repoCommon] = await Promise.all([
    runGit(warmDir, ["rev-parse", "--show-toplevel"], 10_000, env),
    runGit(warmDir, ["rev-parse", "--git-common-dir"], 10_000, env),
    runGit(repoRoot, ["rev-parse", "--git-common-dir"], 10_000, env),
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
  let moved = false;
  let staleBranch: string | null = null;
  const targetExisted = fs.existsSync(targetRoot);
  try {
    if (targetExisted) throw new Error(`target worktree already exists: ${targetRoot}`);
    if (!fs.existsSync(warmDir)) throw new Error("warm worktree disappeared");
    if (!(await verifyWarmWorktreeOwnership(repoRoot, warmDir, env))) {
      throw new Error("warm worktree belongs to a different repository");
    }
    const branchCheck = await runGit(warmDir, ["symbolic-ref", "--quiet", "--short", "HEAD"], 10_000, env);
    if (branchCheck.returncode === 0) {
      const checkedOut = branchCheck.stdout.trim();
      if (checkedOut.startsWith("brawn/")) staleBranch = checkedOut;
      throw new Error("warm worktree is not detached");
    }
    if (!(await isWorktreeClean(warmDir, env))) throw new Error("warm worktree is not clean");

    await fs.promises.mkdir(path.dirname(targetRoot), { recursive: true, mode: PRIVATE_DIR_MODE });
    const moveRes = await runGit(repoRoot, ["worktree", "move", warmDir, targetRoot], 30_000, env);
    if (moveRes.returncode !== 0) throw new Error(gitErr(moveRes, "worktree move failed"));
    moved = true;

    const checkout = await runGit(targetRoot, ["checkout", "-B", branchName, baseRef], 30_000, env);
    if (checkout.returncode !== 0) throw new Error(gitErr(checkout, "checkout failed"));
    if (!(await isWorktreeClean(targetRoot, env))) {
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
    const warmDir = path.join(parentDir, `${WARM_POOL_DIR_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`);
    slot.dir = warmDir;
    try {
      await fs.promises.mkdir(parentDir, { recursive: true, mode: PRIVATE_DIR_MODE });
      const add = await runGit(repoRoot, ["worktree", "add", "--detach", warmDir, "HEAD"], 30_000, env, {
        background: true,
      });
      if (add.returncode !== 0) throw new Error(gitErr(add, "warm worktree add failed"));
      await bestEffortPrivateDir(warmDir);
      const report = await warmupWorktree(repoRoot, warmDir, { env, background: true });
      if (!(await isWorktreeClean(warmDir, env, { background: true }))) {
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
  while (true) {
    const pending: Promise<void>[] = [];
    for (const [key, slot] of WARM_POOL) {
      if ((repoRoot === undefined || key === repoRoot) && slot.pending !== null) {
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
  const work = (async () => {
    await waitForWarmPoolIdle(repoRoot);
    for (const [key, slot] of [...WARM_POOL.entries()]) {
      if (repoRoot !== undefined && key !== repoRoot) continue;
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

/** Create an isolated Git worktree from HEAD, preserving any subdirectory offset. */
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
  const baseCommit = normalizeBaseCommit(headRes.stdout);
  const relSubpath = relativeInside(repoRoot, safeRealpath(cwd)) ?? ".";
  const parentDir = path.dirname(worktreeRoot);
  await fs.promises.mkdir(parentDir, { recursive: true, mode: PRIVATE_DIR_MODE });

  const warmClaim = await claimWarmWorktree(repoRoot, worktreeRoot, branchName, baseCommit ?? "HEAD", env);
  if (warmClaim === null) {
    const res = await runGit(repoRoot, ["worktree", "add", "-b", branchName, worktreeRoot, baseCommit ?? "HEAD"]);
    if (res.returncode !== 0) {
      throw new Error(`git worktree add failed: ${gitErr(res, "")}`);
    }
  }
  await bestEffortPrivateDir(worktreeRoot);

  const resolvedWorktreeRoot = safeRealpath(worktreeRoot);
  let effectiveCwd =
    relSubpath === "." ? resolvedWorktreeRoot : safeRealpath(path.join(resolvedWorktreeRoot, relSubpath));
  if (!fs.existsSync(effectiveCwd)) effectiveCwd = resolvedWorktreeRoot;

  const [dirtyCheck, warmup] =
    warmClaim !== null
      ? [
          await runGit(repoRoot, ["status", "--porcelain"]),
          warmClaim.warmup ?? (await warmupWorktree(repoRoot, resolvedWorktreeRoot, { env })),
        ]
      : await Promise.all([
          runGit(repoRoot, ["status", "--porcelain"]),
          warmupWorktree(repoRoot, resolvedWorktreeRoot, { env }),
        ]);
  scheduleWarmPoolReplenish(repoRoot, parentDir, env);

  return {
    repo_root: repoRoot,
    worktree_root: resolvedWorktreeRoot,
    effective_cwd: effectiveCwd,
    branch: branchName,
    base_commit: baseCommit,
    source_had_uncommitted_changes: dirtyCheck.stdout.trim().length > 0,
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
    ...process.env,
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
  if (checkRes.status !== 0) {
    return {
      applied: false,
      error: "Patch conflict detected during git apply --check; target repo left untouched.",
      details: checkRes.stderr.trim(),
    };
  }
  const applyRes = await runGitBuffer(targetRepoRoot, ["apply", "-"], patchBytes);
  if (applyRes.status !== 0) {
    return { applied: false, error: `git apply failed: ${applyRes.stderr.trim()}` };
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
