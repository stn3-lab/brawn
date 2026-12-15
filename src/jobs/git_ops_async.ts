// Non-blocking async Git helpers for Daemon HTTP routes and job finalization.
//
// Unlike `git_ops.ts` (which keeps synchronous exports for existing unit tests
// and short-lived CLI paths), every function here runs `git` via asynchronous
// `execFile` / `spawn` so large repos or Windows antivirus scans never stall
// the single-threaded Daemon HTTP/WebSocket event loop.

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PRIVATE_DIR_MODE, rmWithRetry, safeRealpath } from "../shared/utils";
import type {
  ApplyWorktreeResult,
  ChangedFileStat,
  CreateWorktreeResult,
  DiffSummary,
  GitResult,
  IncrementalDiffSummary,
  RemoveWorktreeResult,
} from "./git_ops";
import { invalidateDiffCache } from "./git_ops";
import { warmupWorktreeAsync, type WorktreeWarmupReport } from "./worktree_warmup";

export function runGitAsync(
  cwd: string,
  args: string[],
  timeout = 30_000,
  env?: NodeJS.ProcessEnv,
): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.quotePath=false", ...args],
      {
        cwd,
        encoding: "utf8",
        timeout,
        maxBuffer: 64 * 1024 * 1024,
        env: env ?? process.env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
            ? Number((error as unknown as { code: number }).code)
            : error
              ? 1
              : 0;
        resolve({
          returncode: code,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
        });
      },
    );
  });
}

function runGitBufferAsync(
  cwd: string,
  args: string[],
  input?: Buffer,
  timeout = 30_000,
): Promise<{ status: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({ status: 1, stdout: Buffer.concat(outChunks), stderr: "git command timed out" });
    }, timeout);

    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: 1, stdout: Buffer.alloc(0), stderr: err.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status: code ?? 1,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });

    if (input) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function parseNumstat(output: string): {
  stats: ChangedFileStat[];
  insertions: number;
  deletions: number;
} {
  const stats: ChangedFileStat[] = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of splitLines(output)) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const rawIns = parts[0];
    const rawDel = parts[1];
    const filePath = parts.slice(2).join("\t");
    const binary = rawIns === "-" || rawDel === "-";
    const ins = binary ? 0 : Number.parseInt(rawIns, 10) || 0;
    const del = binary ? 0 : Number.parseInt(rawDel, 10) || 0;
    insertions += ins;
    deletions += del;
    stats.push({ path: filePath, additions: ins, deletions: del });
  }
  return { stats, insertions, deletions };
}

export async function getRepoRootAsync(cwd: string): Promise<string | null> {
  const res = await runGitAsync(cwd, ["rev-parse", "--show-toplevel"]);
  if (res.returncode !== 0) return null;
  const top = res.stdout.trim();
  return top ? safeRealpath(top) : null;
}

export async function createWorktreeAsync(
  cwd: string,
  worktreeRoot: string,
  branchName: string,
  env: Record<string, string | undefined> = process.env,
): Promise<CreateWorktreeResult & { warmup?: WorktreeWarmupReport }> {
  const repoRoot = await getRepoRootAsync(cwd);
  if (repoRoot === null) {
    throw new Error(`Cannot create worktree: ${cwd} is not inside a Git repository.`);
  }
  const head = await runGitAsync(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (head.returncode !== 0) {
    throw new Error(
      `Cannot create a Git worktree because ${repoRoot} has no commits yet (unborn HEAD). ` +
        "Make an initial commit first, or dispatch with use_worktree: false.",
    );
  }

  const resolvedCwd = safeRealpath(cwd);
  const rel = path.relative(repoRoot, resolvedCwd);
  const relSubpath =
    rel === "" ? "." : rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? "." : rel;

  fs.mkdirSync(path.dirname(worktreeRoot), { recursive: true, mode: PRIVATE_DIR_MODE });
  const res = await runGitAsync(repoRoot, ["worktree", "add", "-b", branchName, worktreeRoot, "HEAD"]);
  if (res.returncode !== 0) {
    throw new Error(`git worktree add failed: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(worktreeRoot, PRIVATE_DIR_MODE);
    } catch {
      // ignore
    }
  }

  const statusRes = await runGitAsync(repoRoot, ["status", "--porcelain"]);
  const resolvedWt = safeRealpath(worktreeRoot);
  const effectiveCwd = relSubpath === "." ? resolvedWt : path.join(resolvedWt, relSubpath);
  const warmup = await warmupWorktreeAsync(repoRoot, resolvedWt, { env });

  return {
    repo_root: repoRoot,
    worktree_root: resolvedWt,
    effective_cwd: effectiveCwd,
    branch: branchName,
    source_had_uncommitted_changes: statusRes.stdout.trim() !== "",
    warmup,
  };
}

export async function captureWorkspaceTreeAsync(cwd: string): Promise<string | null> {
  const repoRoot = await getRepoRootAsync(cwd);
  if (repoRoot === null) return null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-idx-"));
  const tmpIndex = path.join(tmpDir, "index");
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    const head = await runGitAsync(repoRoot, ["rev-parse", "--verify", "HEAD"], 15_000, env);
    if (head.returncode === 0) {
      await runGitAsync(repoRoot, ["read-tree", "HEAD"], 15_000, env);
    }
    const addRes = await runGitAsync(repoRoot, ["add", "-A"], 30_000, env);
    if (addRes.returncode !== 0) return null;
    const writeRes = await runGitAsync(repoRoot, ["write-tree"], 15_000, env);
    if (writeRes.returncode !== 0) return null;
    const tree = writeRes.stdout.trim();
    return /^[0-9a-f]{40,}$/i.test(tree) ? tree : null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function treeExistsAsync(repoRoot: string, tree: string): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/i.test(tree)) {
    return false;
  }
  const res = await runGitAsync(repoRoot, ["cat-file", "-e", `${tree}^{tree}`]);
  return res.returncode === 0;
}

async function diffTreesAsync(
  repoRoot: string,
  baselineTree: string,
  endTree: string,
  includeDiff: boolean,
  maxLines: number,
): Promise<IncrementalDiffSummary | null> {
  const [numstatRes, statRes, diffRes] = await Promise.all([
    runGitAsync(repoRoot, ["diff", "--numstat", "-M", "--no-ext-diff", baselineTree, endTree]),
    runGitAsync(repoRoot, ["diff", "--stat", "-M", "--no-ext-diff", baselineTree, endTree]),
    includeDiff
      ? runGitAsync(repoRoot, ["diff", "-M", "--no-ext-diff", baselineTree, endTree])
      : Promise.resolve(null),
  ]);
  if (numstatRes.returncode !== 0) {
    return null;
  }
  const parsed = parseNumstat(numstatRes.stdout);
  const changedFiles = parsed.stats.map((item) => item.path);

  const summary: IncrementalDiffSummary = {
    is_git_repo: true,
    baseline_tree: baselineTree,
    end_tree: endTree,
    changed_files: changedFiles.slice(0, 200),
    changed_files_total: changedFiles.length,
    changed_file_stats: parsed.stats.slice(0, 200),
    insertions: parsed.insertions,
    deletions: parsed.deletions,
    diff_stat: statRes.stdout.trim(),
  };

  if (includeDiff && diffRes !== null) {
    const patchText = diffRes.stdout;
    const lines = splitLines(patchText);
    if (lines.length > maxLines) {
      summary.diff = `${lines.slice(0, maxLines).join("\n")}\n... [truncated ${
        lines.length - maxLines
      } lines]`;
      summary.diff_truncated = true;
    } else {
      summary.diff = patchText;
      summary.diff_truncated = false;
    }
  }

  return summary;
}

export async function getIncrementalDiffSummaryAsync(
  cwd: string,
  baselineTree: string,
  includeDiff = false,
  maxLines = 250,
): Promise<IncrementalDiffSummary | null> {
  if (!baselineTree) return null;
  const repoRoot = await getRepoRootAsync(cwd);
  if (repoRoot === null || !(await treeExistsAsync(repoRoot, baselineTree))) return null;
  const endTree = await captureWorkspaceTreeAsync(repoRoot);
  if (endTree === null) return null;
  return diffTreesAsync(repoRoot, baselineTree, endTree, includeDiff, maxLines);
}

export async function getTreeRangeDiffSummaryAsync(
  cwd: string,
  baselineTree: string,
  endTree: string,
  includeDiff = false,
  maxLines = 250,
): Promise<IncrementalDiffSummary | null> {
  if (!baselineTree || !endTree) return null;
  const repoRoot = await getRepoRootAsync(cwd);
  if (
    repoRoot === null ||
    !(await treeExistsAsync(repoRoot, baselineTree)) ||
    !(await treeExistsAsync(repoRoot, endTree))
  ) {
    return null;
  }
  return diffTreesAsync(repoRoot, baselineTree, endTree, includeDiff, maxLines);
}

export async function getDiffSummaryAsync(
  cwd: string,
  includeDiff = false,
  maxLines = 250,
): Promise<DiffSummary> {
  const repoRoot = await getRepoRootAsync(cwd);
  if (repoRoot === null) {
    return { is_git_repo: false, changed_files: [], diff_stat: "" };
  }
  const [statusRes, statRes, numstatRes] = await Promise.all([
    runGitAsync(repoRoot, ["status", "--porcelain"]),
    runGitAsync(repoRoot, ["diff", "--stat", "HEAD"]),
    runGitAsync(repoRoot, ["diff", "--numstat", "HEAD"]),
  ]);
  const statusFiles = splitLines(statusRes.stdout)
    .map((line) => line.slice(3).trim())
    .filter((file) => file.length > 0);
  const parsed = parseNumstat(numstatRes.stdout);
  const mergedFiles = Array.from(new Set([...parsed.stats.map((s) => s.path), ...statusFiles]));
  const summary: DiffSummary = {
    is_git_repo: true,
    changed_files: mergedFiles.slice(0, 100),
    changed_files_total: mergedFiles.length,
    changed_file_stats: parsed.stats.slice(0, 100),
    diff_stat: statRes.stdout.trim(),
  };
  if (includeDiff) {
    const diffRes = await runGitAsync(repoRoot, ["diff", "HEAD"]);
    const lines = splitLines(diffRes.stdout);
    summary.diff = lines.slice(0, maxLines).join("\n");
    summary.diff_truncated = lines.length > maxLines;
  }
  return summary;
}

export async function applyWorktreeToRepoAsync(
  worktreeRoot: string,
  targetRepoRoot: string,
): Promise<ApplyWorktreeResult> {
  if (!fs.existsSync(worktreeRoot)) {
    return { applied: false, error: `Worktree directory not found: ${worktreeRoot}` };
  }
  const untracked = await runGitAsync(worktreeRoot, ["ls-files", "--others", "--exclude-standard"]);
  const untrackedFiles = splitLines(untracked.stdout).filter((f) => f.trim() !== "");
  if (untrackedFiles.length > 0) {
    await runGitAsync(worktreeRoot, ["add", "-N", "--", ...untrackedFiles]);
  }

  let patchBytes: Buffer;
  try {
    const patchRes = await runGitBufferAsync(worktreeRoot, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--binary",
      "HEAD",
    ]);
    patchBytes = patchRes.stdout;
  } finally {
    if (untrackedFiles.length > 0) {
      await runGitAsync(worktreeRoot, ["reset", "--", ...untrackedFiles]);
    }
  }

  if (patchBytes.toString("utf8").trim() === "") {
    return { applied: false, message: "No changes found in worktree." };
  }

  const checkRes = await runGitBufferAsync(targetRepoRoot, ["apply", "--check", "-"], patchBytes);
  if (checkRes.status !== 0) {
    return {
      applied: false,
      error: "Patch conflict detected during git apply --check; target repo left untouched.",
      details: checkRes.stderr.trim(),
    };
  }

  const applyRes = await runGitBufferAsync(targetRepoRoot, ["apply", "-"], patchBytes);
  if (applyRes.status !== 0) {
    return { applied: false, error: `git apply failed: ${applyRes.stderr.trim()}` };
  }

  invalidateDiffCache(targetRepoRoot);
  const summary = await getDiffSummaryAsync(targetRepoRoot, false);
  return {
    applied: true,
    target_repo: targetRepoRoot,
    changed_files: summary.changed_files ?? [],
    diff_stat: summary.diff_stat ?? "",
  };
}

export async function removeWorktreeAsync(
  repoRoot: string,
  worktreeRoot: string,
  branchName: string | null = null,
): Promise<RemoveWorktreeResult> {
  const messages: string[] = [];
  let failed = false;

  if (fs.existsSync(worktreeRoot)) {
    const res = await runGitAsync(repoRoot, ["worktree", "remove", "--force", worktreeRoot]);
    if (res.returncode === 0) {
      messages.push(`Removed worktree ${worktreeRoot}`);
    } else {
      failed = true;
      messages.push(`Worktree remove failed: ${res.stderr.trim() || res.stdout.trim() || "unknown error"}`);
      try {
        rmWithRetry(worktreeRoot);
        if (!fs.existsSync(worktreeRoot)) {
          const prune = await runGitAsync(repoRoot, ["worktree", "prune"]);
          if (prune.returncode === 0) {
            messages.push("Removed worktree directory directly and pruned metadata.");
          } else {
            messages.push(`Worktree prune failed: ${prune.stderr.trim() || "unknown error"}`);
          }
        }
      } catch (error) {
        messages.push(`Worktree directory removal failed: ${(error as Error)?.message ?? String(error)}`);
      }
    }
  } else {
    const prune = await runGitAsync(repoRoot, ["worktree", "prune"]);
    if (prune.returncode === 0) {
      messages.push("Worktree already absent; pruned metadata.");
    } else {
      failed = true;
      messages.push(`Worktree prune failed: ${prune.stderr.trim() || "unknown error"}`);
    }
  }

  if (fs.existsSync(worktreeRoot)) {
    messages.push(`Worktree still present: ${worktreeRoot}`);
    return { cleaned: false, messages };
  }

  if (branchName) {
    const bres = await runGitAsync(repoRoot, ["branch", "-D", branchName]);
    if (bres.returncode === 0) {
      messages.push(`Deleted branch ${branchName}`);
    } else {
      failed = true;
      messages.push(`Branch delete failed for ${branchName}: ${bres.stderr.trim() || bres.stdout.trim() || "unknown error"}`);
    }
  }

  return { cleaned: !failed && !fs.existsSync(worktreeRoot), messages };
}
