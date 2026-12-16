// Formatting, filesystem, and process helpers shared by the runtime.
//
// The implementations pin these contracts: banker's rounding, local-time ISO
// timestamps, `realpath` for not-yet-created paths, `shlex.split`, atomic
// writes, and process-group termination.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, spawnSync } from "node:child_process";

/** Owner-only directory mode for plugin state (ignored by Node on Windows). */
export const PRIVATE_DIR_MODE = 0o700;
/** Owner-only file mode for prompts, logs, settings, and job metadata. */
export const PRIVATE_FILE_MODE = 0o600;

/** Apply the private directory mode on platforms that support POSIX modes. */
export function applyPrivateDirMode(target: string): void {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(target, PRIVATE_DIR_MODE);
  } catch {
    // Best effort: FAT/exotic mounts may not expose POSIX modes.
  }
}

/** Apply the private file mode on platforms that support POSIX modes. */
export function applyPrivateFileMode(target: string): void {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(target, PRIVATE_FILE_MODE);
  } catch {
    // Best effort: FAT/exotic mounts may not expose POSIX modes.
  }
}

/** Round to the nearest value at `decimals`, ties to even. */
export function roundHalfEven(value: number, decimals = 0): number {
  if (!Number.isFinite(value)) {
    return value;
  }
  const factor = Math.pow(10, decimals);
  const scaled = value * factor;
  const floor = Math.floor(scaled);
  const frac = scaled - floor;
  let rounded: number;
  // Tolerance absorbs binary representation error (e.g. 267.49999999999997).
  if (Math.abs(frac - 0.5) <= 1e-9) {
    rounded = floor % 2 === 0 ? floor : floor + 1;
  } else {
    rounded = Math.round(scaled);
  }
  const result = rounded / factor;
  return result === 0 ? 0 : result; // normalize -0 to 0
}

/** Format a Date as local-time ISO-8601 with a numeric UTC offset and second precision. */
export function formatLocalIso(date: Date = new Date()): string {
  const pad = (n: number): string => String(Math.abs(n)).padStart(2, "0");
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hour = pad(date.getHours());
  const minute = pad(date.getMinutes());
  const second = pad(date.getSeconds());
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const offsetHour = pad(Math.floor(Math.abs(offsetMinutes) / 60));
  const offsetMinute = pad(Math.abs(offsetMinutes) % 60);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${offsetHour}:${offsetMinute}`;
}

/** Parse an ISO-8601 timestamp to epoch seconds, or null when invalid. */
export function parseIsoTimestamp(value: string): number | null {
  if (typeof value !== "string") {
    return null;
  }
  let text = value.trim();
  if (!text) {
    return null;
  }
  text = text.replace(/[zZ]$/, "+00:00");
  if (/^\d{4}-\d{2}-\d{2} /.test(text)) {
    text = text.replace(" ", "T");
  }
  // Normalize a compact `+0800` offset to the `+08:00` form Date.parse requires.
  text = text.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const millis = Date.parse(text);
  if (Number.isNaN(millis)) {
    return null;
  }
  return millis / 1000;
}

/** Strip the Windows extended-length path prefix (`\\?\C:\...` -> `C:\...`). */
export function stripWindowsExtendedPrefix(p: string): string {
  return p.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
}

/**
 * Resolve symlinks like `realpath`, including when the leaf does not exist:
 * resolve the nearest existing ancestor and re-append the missing tail.
 */
export function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let current = resolved;
  const remainder: string[] = [];
  for (;;) {
    try {
      const real = stripWindowsExtendedPrefix(fs.realpathSync.native(current));
      if (remainder.length === 0) {
        return real;
      }
      return path.join(real, ...remainder.slice().reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return resolved;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      remainder.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Expand a leading `~` using the OS home directory.
 *
 * Both `~/...` and `~\...` are supported so Windows-style configured paths work
 * unchanged. `os.homedir()` is used instead of `process.env.HOME` because HOME
 * is frequently unset on Windows while USERPROFILE is always available.
 */
export function expandHomePath(input: string, homeDir: string = os.homedir()): string {
  if (input === "~") {
    return homeDir;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(homeDir, input.slice(2));
  }
  return input;
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** Synchronous short sleep used by the cross-process file lock. */
function sleepSync(milliseconds: number): void {
  Atomics.wait(sleepCell, 0, 0, milliseconds);
}

/**
 * Stale threshold must exceed the longest legitimate synchronous critical
 * section (a tracker/dashboard read-modify-write is milliseconds). Fifteen
 * seconds leaves ample headroom while still recovering a crashed writer.
 */
const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_DEADLINE_MS = 20_000;
const RECLAIM_GUARD_STALE_MS = 5_000;

function lockOwnerPid(contents: string): number | null {
  const first = contents.split("\n")[0]?.trim() ?? "";
  if (!first) return null;
  const pid = Number(first.split(":")[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Create the short-lived stale-reclaim guard; returns its owner token. */
function acquireReclaimGuard(guardPath: string): string | null {
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  try {
    const fd = fs.openSync(guardPath, "wx");
    try {
      fs.writeFileSync(fd, `${token}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
    // A crashed reclaimer can leave its guard behind. Only remove it when it
    // is old AND its owner is empty/dead; never evict a live reclaimer.
    try {
      const stat = fs.statSync(guardPath);
      if (Date.now() - stat.mtimeMs > RECLAIM_GUARD_STALE_MS) {
        const contents = fs.readFileSync(guardPath, "utf8");
        const pid = lockOwnerPid(contents);
        if (pid === null || !isProcessAlive(pid)) {
          fs.unlinkSync(guardPath);
        }
      }
    } catch {
      // Vanished/inaccessible guard: the next loop iteration retries.
    }
    return null;
  }
}

function releaseReclaimGuard(guardPath: string, token: string): void {
  try {
    const contents = fs.readFileSync(guardPath, "utf8");
    if (contents.split("\n")[0]?.trim() === token) fs.unlinkSync(guardPath);
  } catch {
    // Guard already gone/replaced.
  }
}

/**
 * Reclaim a stale writer lock under a short reclaim guard.
 *
 * The guard serializes reclaimers; the inode + freshness + dead-owner checks
 * are repeated INSIDE it so waiter B can never unlink waiter A's freshly
 * acquired live lock after only having stat'ed the old stale file.
 */
function reclaimStaleLock(lockPath: string, observed: fs.Stats): boolean {
  const guardPath = `${lockPath}.reclaim`;
  const guard = acquireReclaimGuard(guardPath);
  if (guard === null) return false;
  try {
    let current: fs.Stats;
    try {
      current = fs.statSync(lockPath);
    } catch {
      return false;
    }
    // Same file? A different inode means a reclaimer already replaced it.
    if (current.ino !== observed.ino) return false;
    if (Date.now() - current.mtimeMs <= LOCK_STALE_MS) return false;
    let contents = "";
    try {
      contents = fs.readFileSync(lockPath, "utf8");
    } catch {
      return false;
    }
    const owner = lockOwnerPid(contents);
    // Empty means the writer crashed between O_EXCL create and token write.
    if (owner !== null && isProcessAlive(owner)) return false;
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    }
  } finally {
    releaseReclaimGuard(guardPath, guard);
  }
}

/** Test seam: exercise the guarded reclaim against an observed stale stat. */
export function __testReclaimStaleLock(
  lockPath: string,
  observed: fs.Stats,
): boolean {
  return reclaimStaleLock(lockPath, observed);
}

export interface WithFileLockOptions {
  /** Bound the wait so a hook hot path can fail open instead of stalling. */
  maxWaitMs?: number;
}

/**
 * Serialize a read-modify-write across processes with an exclusive sibling
 * lock file. The lock is released even when `action` throws. Ownership is
 * token-checked before unlinking so a process whose stale lock was reclaimed
 * cannot delete the next writer's live lock.
 */
export function withFileLock<T>(
  filePath: string,
  action: () => T,
  options: WithFileLockOptions = {},
): T {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  applyPrivateDirMode(dir);
  const lockPath = `${filePath}.lock`;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  const requestedWait = options.maxWaitMs;
  const waitMs =
    typeof requestedWait === "number" && Number.isFinite(requestedWait)
      ? Math.max(0, Math.trunc(requestedWait))
      : LOCK_WAIT_DEADLINE_MS;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx", PRIVATE_FILE_MODE);
      try {
        fs.writeFileSync(fd, `${token}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          const contents = fs.readFileSync(lockPath, "utf8");
          const owner = lockOwnerPid(contents);
          // Empty locks and dead owners are reclaimable; a live owner is
          // never evicted just because its critical section is long.
          if (owner === null || !isProcessAlive(owner)) {
            if (reclaimStaleLock(lockPath, stat)) continue;
          }
        }
      } catch {
        // Lock vanished between open and stat: retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for file lock: ${lockPath}`);
      }
      sleepSync(10);
    }
  }
  try {
    return action();
  } finally {
    try {
      // Only the owner may release: a reclaimed lock now belongs to someone
      // else and deleting it would corrupt their critical section.
      const contents = fs.readFileSync(lockPath, "utf8");
      if (contents.split("\n")[0]?.trim() === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Lock already gone/replaced; never mask the action result.
    }
  }
}

/** Write text atomically via a unique sibling temp file + rename. */
export function atomicWriteText(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  applyPrivateDirMode(dir);
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, content, {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
    });
    applyPrivateFileMode(tempPath);
    renameWithRetry(tempPath, filePath);
    applyPrivateFileMode(filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // best effort cleanup
    }
    throw error;
  }
}

/** Write JSON atomically with two-space indentation and a trailing newline. */
export function atomicWriteJson(filePath: string, data: unknown): void {
  atomicWriteText(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * POSIX-compatible `shlex.split` for the subset this project needs.
 * Handles single/double quotes and backslash escapes; throws on unclosed quotes
 * or a dangling escape.
 */
export function shlexSplit(input: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let started = false;
  let quote: "'" | '"' | null = null;

  const flush = (): void => {
    if (started) {
      tokens.push(token);
      token = "";
      started = false;
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\") {
        const next = input[i + 1];
        if (next === undefined) {
          throw new Error("No escaped character");
        }
        if (next === "\n") {
          // line continuation
        } else if (next === '"' || next === "\\" || next === "$" || next === "`") {
          token += next;
        } else {
          token += "\\" + next;
        }
        i += 1;
      } else {
        token += ch;
      }
      continue;
    }
    if (ch === "\\") {
      const next = input[i + 1];
      if (next === undefined) {
        throw new Error("No escaped character");
      }
      if (next !== "\n") {
        token += next;
        started = true;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    token += ch;
    started = true;
  }

  if (quote !== null) {
    throw new Error("No closing quotation");
  }
  flush();
  return tokens;
}

/** A fully resolved child-process invocation. */
export interface SpawnCommand {
  command: string;
  args: string[];
  shell: false;
  windowsVerbatimArguments?: boolean;
}

const WINDOWS_CMD_META_RE = /([()\][%!^"`<>&|;, *?])/g;
const NPM_SHIM_JS_RE = /%[~]?dp0%?[\\/]+([^"'\r\n]+?\.(?:js|mjs|cjs))(?=["'\s]|$)/i;
const NODE_SHIM_INVOCATION_RE =
  /(?:^|[\s&|(])@?(?:"(?:[^"]*[\\/])?node(?:\.exe)?"|"%_prog%"|node(?:\.exe)?|%_prog%)(?=\s|$)/i;
const NON_INVOCATION_SHIM_LINE_RE = /^\s*(?:@?set\b|echo\b|rem\b|::|goto\b)/i;
// Markers emitted by npm, yarn, pnpm, and corepack Windows shims. Without one
// of these, a batch file that happens to invoke node is a custom wrapper, not
// a package-manager shim, and must not be unwrapped.
const PACKAGE_MANAGER_SHIM_RE =
  /(?:%_prog%|IF\s+EXIST\s+"%[~]?dp0%?[\\/][^"]*node\.exe"|PATHEXT\s*=\s*%PATHEXT:[^%\r\n]*\.JS)/i;
const MAX_SHIM_BYTES = 256 * 1024;

/**
 * Quote the batch wrapper path for the `cmd.exe /c` fallback.
 *
 * Spaces must be protected by quotes, not caret escapes: cmd treats a caret
 * before a space as an escaped literal space and then fails to find
 * `C:\Program^ Files\...`. `/s` strips the outer pair of quotes, leaving the
 * executable token quoted exactly as Windows expects.
 */
function quoteWindowsExecutable(value: string): string {
  if (/["\r\n]/.test(value)) {
    throw new Error(
      `Refusing to invoke a batch file with quotes or line breaks in its path: ${JSON.stringify(value)}`,
    );
  }
  // Percent expansion still applies inside double quotes; a caret neutralizes
  // it without touching the path's spaces.
  return `"${value.replace(/%/g, "^%")}"`;
}

/**
 * Quote one argument for `CommandLineToArgvW` and then escape the characters
 * that `cmd.exe` would otherwise interpret as redirection, chaining, or
 * expansion. cmd re-parses the completed line, hence the second escape pass.
 */
function escapeWindowsCmdArgument(value: string): string {
  let escaped = String(value)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, "$1$1");
  escaped = `"${escaped}"`;
  escaped = escaped.replace(WINDOWS_CMD_META_RE, "^$1");
  escaped = escaped.replace(WINDOWS_CMD_META_RE, "^$1");
  return escaped;
}

function resolveNpmShimScript(shimPath: string, content: string): string | null {
  if (!PACKAGE_MANAGER_SHIM_RE.test(content)) {
    return null;
  }
  for (const line of content.split(/\r?\n/)) {
    // A genuine package-manager shim forwards its arguments with `%*` from a
    // node (or `%_prog%`) invocation. SET/ECHO/REM lines merely mentioning a
    // JS file, and custom wrappers using their own commands, are not shims.
    if (!line.includes("%*") || NON_INVOCATION_SHIM_LINE_RE.test(line)) {
      continue;
    }
    const match = NPM_SHIM_JS_RE.exec(line);
    if (!match) {
      continue;
    }
    if (!NODE_SHIM_INVOCATION_RE.test(line.slice(0, match.index))) {
      continue;
    }
    const relative = match[1].replace(/[\\/]+/g, path.sep);
    const resolved = path.resolve(path.dirname(shimPath), relative);
    try {
      if (fs.statSync(resolved).isFile()) {
        return resolved;
      }
    } catch {
      // Try the next candidate: some shims reference optional entrypoints.
    }
  }
  return null;
}

/**
 * Resolve how to spawn a command without ever passing `shell: true`.
 *
 * On Windows, `.cmd`/`.bat` files cannot be spawned directly with
 * `shell: false`. Standard npm/yarn/pnpm shims are unwrapped to the Node script
 * they reference and run with `process.execPath`, which avoids `cmd.exe`
 * injection, command-line length limits, and multiline prompt corruption. Any
 * other batch wrapper is invoked through `cmd.exe` with strict metacharacter
 * escaping. POSIX and Windows `.exe`/`.com` executables are spawned directly.
 */
export function resolveSpawnCommand(
  command: string,
  args: string[] = [],
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): SpawnCommand {
  if (platform !== "win32") {
    return { command, args: [...args], shell: false };
  }

  const extension = path.win32.extname(command).toLowerCase();
  if (extension === ".cmd" || extension === ".bat") {
    let content = "";
    try {
      const stat = fs.statSync(command);
      if (stat.isFile() && stat.size > 0 && stat.size <= MAX_SHIM_BYTES) {
        content = fs.readFileSync(command, "utf8");
      }
    } catch {
      content = "";
    }
    const script = content ? resolveNpmShimScript(command, content) : null;
    if (script !== null) {
      return {
        command: process.execPath,
        args: [script, ...args],
        shell: false,
      };
    }

    for (const arg of args) {
      if (/[\r\n]/.test(arg)) {
        throw new Error(
          `Refusing to pass a newline-containing argument to cmd.exe for ${command}: ` +
            "the batch wrapper is not an unwrappable npm/yarn/pnpm JS shim, and cmd.exe " +
            "terminates its /c command at raw CR/LF even inside quotes.",
        );
      }
    }
    const commandLine = [
      quoteWindowsExecutable(command),
      ...args.map(escapeWindowsCmdArgument),
    ].join(" ");
    const comSpec =
      env.ComSpec ||
      env.COMSPEC ||
      process.env.ComSpec ||
      process.env.COMSPEC ||
      "cmd.exe";
    return {
      command: comSpec,
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }

  return { command, args: [...args], shell: false };
}

const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY"]);

function isTransientFsError(error: unknown): boolean {
  return TRANSIENT_FS_CODES.has((error as NodeJS.ErrnoException)?.code ?? "");
}

export interface FsRetryOptions {
  retries?: number;
  delayMs?: number;
}

/** Remove a file or directory, retrying transient Windows sharing violations. */
export function rmWithRetry(
  target: string,
  options: FsRetryOptions & { recursive?: boolean } = {},
): void {
  const retries = options.retries ?? 6;
  const recursive = options.recursive ?? true;
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.rmSync(target, { recursive, force: true, maxRetries: 0 });
      return;
    } catch (error) {
      if (!isTransientFsError(error) || attempt >= retries) {
        throw error;
      }
      sleepSync((options.delayMs ?? 50) * (attempt + 1));
    }
  }
}

/** Non-blocking variant of `rmWithRetry` for async daemon and worktree paths. */
export async function rmWithRetryAsync(
  target: string,
  options: FsRetryOptions & { recursive?: boolean } = {},
): Promise<void> {
  const retries = options.retries ?? 6;
  const recursive = options.recursive ?? true;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.promises.rm(target, { recursive, force: true, maxRetries: 0 });
      return;
    } catch (error) {
      if (!isTransientFsError(error) || attempt >= retries) {
        throw error;
      }
      await sleep((options.delayMs ?? 50) * (attempt + 1));
    }
  }
}

/** Rename a file or directory, retrying transient Windows sharing violations. */
export function renameWithRetry(
  from: string,
  to: string,
  options: FsRetryOptions = {},
): void {
  const retries = options.retries ?? 6;
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!isTransientFsError(error) || attempt >= retries) {
        throw error;
      }
      sleepSync((options.delayMs ?? 50) * (attempt + 1));
    }
  }
}

/** `process.kill(pid, 0)`, treating EPERM as alive and ESRCH as dead. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ProcessGroupTerminationHooks {
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  kill?: (target: number, signal: NodeJS.Signals) => void;
  taskkill?: (pid: number) => boolean;
}

function signalGroup(
  pid: number,
  signal: NodeJS.Signals,
  kill: (target: number, signal: NodeJS.Signals) => void = process.kill,
): boolean {
  try {
    kill(-pid, signal);
    return true;
  } catch {
    try {
      kill(pid, signal);
      return true;
    } catch {
      // process already gone or signal denied
      return false;
    }
  }
}

function runTaskkillSync(pid: number): boolean {
  try {
    const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      encoding: "utf8",
      stdio: "ignore",
      timeout: 5000,
      windowsHide: true,
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

/** Synchronously terminate a process group/tree, verifying liveness before returning true. */
export function terminateProcessGroupSync(
  pid: number,
  hooks: ProcessGroupTerminationHooks = {},
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const platform = hooks.platform ?? process.platform;
  const isAlive = hooks.isAlive ?? isPidAlive;
  const kill =
    hooks.kill ??
    ((target: number, signal: NodeJS.Signals): void => {
      process.kill(target, signal);
    });

  if (platform === "win32") {
    const taskkillOk = hooks.taskkill ? hooks.taskkill(pid) : runTaskkillSync(pid);
    if (taskkillOk && !isAlive(pid)) {
      return true;
    }
    try {
      kill(pid, "SIGKILL");
    } catch {
      // Process already gone or fallback kill failed.
    }
    return !isAlive(pid);
  }

  const signaled = signalGroup(pid, "SIGTERM", kill);
  if (!signaled) {
    return !isAlive(pid);
  }
  if (!isAlive(pid)) {
    return true;
  }
  const killed = signalGroup(pid, "SIGKILL", kill);
  // SIGKILL cannot be caught; delivery is success even if a zombie remains
  // visible until its parent reaps it.
  return killed || !isAlive(pid);
}

/** Terminate a POSIX process group with a grace period before SIGKILL. */
export async function terminateProcessGroup(pid: number, graceMs = 5000): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      execFile(
        "taskkill",
        ["/pid", String(pid), "/T", "/F"],
        { windowsHide: true },
        () => resolve(),
      );
    });
    return;
  }

  signalGroup(pid, "SIGTERM");
  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return;
    }
    await sleep(25);
  }
  signalGroup(pid, "SIGKILL");
}

/** Format an integer with ASCII comma grouping (`1234567` -> `1,234,567`). */
export function formatCommaInt(n: number): string {
  const negative = n < 0;
  const digits = Math.trunc(Math.abs(n)).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return negative ? `-${grouped}` : grouped;
}

/** Stat signature used by the telemetry parse cache. */
export function fileStatSig(filePath: string): { size: number; mtimeNs: bigint } | null {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return { size: Number(stat.size), mtimeNs: stat.mtimeNs };
  } catch {
    return null;
  }
}

/**
 * Read at most `maxBytes` from the end of a file.
 *
 * Executor `last_message` files are sometimes raw stream-json (tens of
 * megabytes) even though callers only ever keep a few thousand characters.
 * Reading the tail avoids materializing the whole log just to truncate it.
 * When the file is larger than the window the result is prefixed with
 * `truncatedFromStart` characters omitted so callers can label the cut.
 */
export function readTailBytes(
  filePath: string,
  maxBytes: number,
): { text: string; truncatedFromStart: number } | null {
  const signature = fileStatSig(filePath);
  if (!signature) {
    return null;
  }
  const start = Math.max(0, signature.size - Math.max(0, maxBytes));
  const length = signature.size - start;
  if (length <= 0) {
    return { text: "", truncatedFromStart: 0 };
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, buffer, offset, length - offset, start + offset);
      if (read <= 0) {
        break;
      }
      offset += read;
    }
    let text = buffer.subarray(0, offset).toString("utf8");
    let truncatedFromStart = start;
    if (start > 0) {
      // Drop the partial first line/character boundary.
      const newline = text.indexOf("\n");
      if (newline >= 0) {
        truncatedFromStart += Buffer.byteLength(text.slice(0, newline + 1));
        text = text.slice(newline + 1);
      }
    }
    return { text, truncatedFromStart };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/** Deterministic JSON for plain data: keys sorted, non-ASCII preserved, `", "` separators. */
export function pyStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  const type = typeof value;
  if (type === "string") {
    return JSON.stringify(value);
  }
  if (type === "boolean") {
    return value ? "true" : "false";
  }
  if (type === "number") {
    if (!Number.isFinite(value as number)) {
      return String(value);
    }
    return String(value);
  }
  if (type === "bigint") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => pyStringify(item)).join(", ")}]`;
  }
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const body = keys
      .map((key) => `${JSON.stringify(key)}: ${pyStringify(record[key])}`)
      .join(", ");
    return `{${body}}`;
  }
  return String(value);
}

/**
 * Stringify a parser-detail value: booleans become "True"/"False"; lists join
 * with newlines; objects use sorted JSON.
 */
export function pyString(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? "True" : "False";
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => pyString(item))
      .filter((part) => part !== "")
      .join("\n");
  }
  if (typeof value === "object") {
    try {
      return pyStringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}
