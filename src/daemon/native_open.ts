// Safe native-session opener for completed/stopped executor tasks.
//
// Builds a copyable resume command for `claude`, `codex`, `agy`, and `dsh` and,
// when requested with `mode: "open"`, launches a local terminal or desktop app
// using argument-array `execFile` calls (never shell interpolation).

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { findExecutable } from "../jobs/capabilities";
import { resolveDshBin } from "../jobs/dsh";
import { resolveAgyBin } from "../jobs/executors/agy";
import { ACTIVE_TASK_STATUSES, statusText } from "../jobs/status";
import { lookupWindowsEnv, pathFallbacksEnabled } from "../shared/executable";
import { asString, isDict as isRecord } from "../shared/utils";

export type NativeOpenMode = "open" | "command";
type NativeOpenExecutor = "claude" | "codex" | "agy" | "dsh";
type NativeLaunchTarget = "terminal" | "iterm2" | "deepseek_harness_app" | "command";

export interface NativeLaunchRequest {
  target: NativeLaunchTarget;
  file: string;
  args: string[];
  cwd: string;
  command: string;
}

export type NativeLauncher = (request: NativeLaunchRequest) => boolean | Promise<boolean>;

type NativeExecFileImpl = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; windowsHide?: boolean },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown;

interface NativeOpenOptions {
  mode?: NativeOpenMode;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  existsSync?: (target: string) => boolean;
  hasDshTuiProfile?: () => boolean;
  resolveBin?: (executor: NativeOpenExecutor) => string | null;
  terminalApp?: "terminal" | "iterm2";
  launcher?: NativeLauncher;
  execFileImpl?: NativeExecFileImpl;
  timeoutMs?: number;
}

interface NativeOpenResult {
  ok: true;
  launched: boolean;
  mode: NativeOpenMode;
  executor: NativeOpenExecutor;
  session_id: string;
  cwd: string;
  worktree_fallback: boolean;
  command: string;
  launch_target: NativeLaunchTarget;
}

export interface ExecutorLoginOptions {
  mode?: NativeOpenMode;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  cwd?: string;
  existsSync?: (target: string) => boolean;
  resolveBin?: (executor: NativeOpenExecutor) => string | null;
  terminalApp?: "terminal" | "iterm2";
  launcher?: NativeLauncher;
  execFileImpl?: NativeExecFileImpl;
  timeoutMs?: number;
}

export interface ExecutorLoginResult {
  ok: true;
  launched: boolean;
  mode: NativeOpenMode;
  executor: NativeOpenExecutor;
  command: string;
  launch_target: NativeLaunchTarget;
}

export class NativeOpenError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "NativeOpenError";
    this.status = status;
  }
}

type Dict = Record<string, unknown>;

const SUPPORTED_EXECUTORS = new Set<string>(["claude", "codex", "agy", "dsh"]);
const DEFAULT_LAUNCH_TIMEOUT_MS = 5_000;
const POWERSHELL_PREFIX = ["-NoProfile", "-NonInteractive", "-Command"] as const;

/** POSIX single-quote escaping so copyable commands never interpret metacharacters. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function powershellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** PowerShell single-quote escaping so copyable commands never expand metacharacters. */
export function powershellQuote(value: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(value) ? value : powershellSingleQuote(value);
}

/** Format an argv list into a copyable shell command for the target platform. */
export function formatNativeCommand(
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  if (argv.length === 0) return "";
  if (platform !== "win32") return argv.map(shellQuote).join(" ");
  const quoted = argv.map(powershellQuote);
  const head = argv[0];
  const needsCallOp = quoted[0] !== head || /[\s\\/]/.test(head) || !/^[A-Za-z0-9_.-]+$/.test(head);
  return needsCallOp ? `& ${quoted.join(" ")}` : quoted.join(" ");
}

function windowsDshDesktopCandidates(
  env: Record<string, string | undefined>,
  homeDir: string,
): string[] {
  const windowsHome = lookupWindowsEnv(env, "USERPROFILE") || homeDir || os.homedir();
  const localAppData =
    lookupWindowsEnv(env, "LOCALAPPDATA") ||
    (windowsHome ? path.win32.join(windowsHome, "AppData", "Local") : "");
  const allowDefaults = pathFallbacksEnabled(env);
  const bases = [
    localAppData ? path.win32.join(localAppData, "Programs") : "",
    lookupWindowsEnv(env, "ProgramFiles") || (allowDefaults ? "C:\\Program Files" : ""),
    lookupWindowsEnv(env, "ProgramFiles(x86)") || (allowDefaults ? "C:\\Program Files (x86)" : ""),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const base of bases) {
    if (!base.trim()) continue;
    const candidate = path.win32.join(base.trim(), "DeepSeek Harness", "DeepSeek Harness.exe");
    const key = candidate.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(candidate);
    }
  }
  return out;
}

function windowsStartProcessArgs(fileExpr: string, extra = ""): string[] {
  return [...POWERSHELL_PREFIX, `Start-Process -FilePath ${fileExpr} -WindowStyle Normal -ErrorAction Stop${extra}`];
}

/** Escape backslashes, double quotes, and line breaks for an AppleScript string literal. */
export function escapeAppleScriptString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function defaultResolveBin(
  executor: NativeOpenExecutor,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
): string {
  if (executor === "dsh") return resolveDshBin({ env, platform, homeDir }) || "dsh";
  if (executor === "agy") return resolveAgyBin(env, platform) || "agy";
  return findExecutable(executor, env, platform) || executor;
}

function defaultTerminalApp(env: Record<string, string | undefined>): "terminal" | "iterm2" {
  const term = asString(env.TERM_PROGRAM).toLowerCase();
  return term === "iterm.app" || term === "iterm2" ? "iterm2" : "terminal";
}

function buildMacTerminalAppleScript(terminal: "terminal" | "iterm2", cwd: string, command: string): string {
  const escaped = escapeAppleScriptString(cwd ? `cd -- ${shellQuote(cwd)} && ${command}` : command);
  return terminal === "iterm2"
    ? `tell application "iTerm"\n  activate\n  create window with default profile command "${escaped}"\nend tell`
    : `tell application "Terminal"\n  activate\n  do script "${escaped}"\nend tell`;
}

function runExecFile(
  execFileImpl: NativeExecFileImpl,
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      execFileImpl(file, args, { timeout: timeoutMs, windowsHide: true }, (error) => resolve(error === null));
    } catch {
      resolve(false);
    }
  });
}

function resolveTargetDir(
  meta: Dict,
  existsSync: (target: string) => boolean,
): { cwd: string; worktreeFallback: boolean } {
  const worktreeObj = isRecord(meta.worktree) ? meta.worktree : null;
  const worktreePath =
    asString(meta.worktree_path) ||
    asString(worktreeObj?.worktree_root) ||
    asString(worktreeObj?.path) ||
    asString(worktreeObj?.effective_cwd);
  if (worktreePath && existsSync(worktreePath)) {
    return { cwd: worktreePath, worktreeFallback: false };
  }
  const fallback =
    asString(meta.project_root) ||
    asString(meta.cwd) ||
    asString(meta.original_cwd) ||
    asString(meta.effective_cwd);
  const wtStatus = statusText(meta.worktree_status);
  return {
    cwd: fallback,
    worktreeFallback: Boolean(worktreePath) || (wtStatus !== "" && wtStatus !== "none"),
  };
}

function buildNativeCommand(
  executor: NativeOpenExecutor,
  sessionId: string,
  bin: string,
  hasDshTui: boolean,
): { argv: string[]; desktopApp: boolean } {
  if (executor === "claude") return { argv: [bin, "--resume", sessionId], desktopApp: false };
  if (executor === "codex") return { argv: [bin, "resume", sessionId], desktopApp: false };
  if (executor === "agy") return { argv: [bin, "--conversation", sessionId], desktopApp: false };
  return hasDshTui
    ? { argv: [bin, "tui", "--resume", sessionId], desktopApp: false }
    : { argv: [bin, "--profile", "headless", "--session-id", sessionId], desktopApp: true };
}

function buildLaunchRequest(
  desktopApp: boolean,
  platform: NodeJS.Platform,
  terminalApp: "terminal" | "iterm2",
  cwd: string,
  command: string,
  env: Record<string, string | undefined>,
  homeDir: string,
  existsSync: (target: string) => boolean,
): NativeLaunchRequest | null {
  if (desktopApp) {
    if (platform === "darwin") {
      return { target: "deepseek_harness_app", file: "open", args: ["-a", "DeepSeek Harness"], cwd, command };
    }
    if (platform === "win32") {
      const appExe = windowsDshDesktopCandidates(env, homeDir).find(existsSync);
      if (appExe) {
        return {
          target: "deepseek_harness_app",
          file: "powershell.exe",
          args: windowsStartProcessArgs(powershellSingleQuote(appExe)),
          cwd,
          command,
        };
      }
    }
    return null;
  }
  if (platform === "darwin") {
    return {
      target: terminalApp,
      file: "osascript",
      args: ["-e", buildMacTerminalAppleScript(terminalApp, cwd, command)],
      cwd,
      command,
    };
  }
  if (platform === "win32") {
    const script = cwd ? `Set-Location -LiteralPath ${powershellSingleQuote(cwd)}; ${command}` : command;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return {
      target: "terminal",
      file: "powershell.exe",
      args: windowsStartProcessArgs("'powershell.exe'", ` -ArgumentList @('-NoExit', '-EncodedCommand', '${encoded}')`),
      cwd,
      command,
    };
  }
  return null;
}

function buildExecutorLoginCommand(
  executor: NativeOpenExecutor,
  bin: string,
): { argv: string[]; desktopApp: boolean } {
  if (executor === "agy") return { argv: [bin, "login"], desktopApp: false };
  if (executor === "claude") return { argv: [bin, "auth", "login"], desktopApp: false };
  if (executor === "codex") return { argv: [bin, "login"], desktopApp: false };
  return { argv: [bin], desktopApp: true };
}

/** Resolve the interactive login command for an executor and optionally launch it locally. */
export async function openExecutorLogin(
  rawExecutor: string,
  options: ExecutorLoginOptions = {},
): Promise<ExecutorLoginResult> {
  const mode: NativeOpenMode = options.mode ?? "open";
  if (mode !== "open" && mode !== "command") {
    throw new NativeOpenError(400, 'mode must be "open" or "command"');
  }
  const normalized = statusText(rawExecutor);
  if (!SUPPORTED_EXECUTORS.has(normalized)) {
    throw new NativeOpenError(400, `unsupported executor '${normalized || "unknown"}' for login`);
  }
  const executor = normalized as NativeOpenExecutor;

  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const existsSync = options.existsSync ?? fs.existsSync;
  const cwd = asString(options.cwd);
  if (/[\0\r\n]/.test(cwd)) {
    throw new NativeOpenError(400, "working directory contains invalid control characters");
  }

  const bin = options.resolveBin?.(executor) || defaultResolveBin(executor, env, platform, homeDir);
  const terminalApp = options.terminalApp ?? defaultTerminalApp(env);
  const built = buildExecutorLoginCommand(executor, bin);
  const command = formatNativeCommand(built.argv, platform);

  const baseResult = {
    ok: true as const,
    mode,
    executor,
    command,
  };
  if (mode === "command") {
    return { ...baseResult, launched: false, launch_target: "command" };
  }

  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS);
  const execFileImpl = options.execFileImpl ?? (execFile as unknown as NativeExecFileImpl);
  const launcher: NativeLauncher =
    options.launcher ?? ((req) => runExecFile(execFileImpl, req.file, req.args, timeoutMs));
  const launchRequest = buildLaunchRequest(
    built.desktopApp,
    platform,
    terminalApp,
    cwd,
    command,
    env,
    homeDir,
    existsSync,
  );
  let launched = false;
  if (launchRequest !== null) {
    try {
      launched = (await launcher(launchRequest)) === true;
    } catch {
      launched = false;
    }
  }
  return { ...baseResult, launched, launch_target: launchRequest ? launchRequest.target : "command" };
}

/** Resolve the native resume command for a task and optionally launch it locally. */
export async function openTaskNative(
  meta: Dict,
  options: NativeOpenOptions = {},
): Promise<NativeOpenResult> {
  const mode: NativeOpenMode = options.mode ?? "open";
  if (mode !== "open" && mode !== "command") {
    throw new NativeOpenError(400, 'mode must be "open" or "command"');
  }
  if (ACTIVE_TASK_STATUSES.has(statusText(meta.status))) {
    throw new NativeOpenError(409, "cannot open native session while task is still active");
  }
  const sessionId = asString(meta.session_id);
  if (!sessionId) throw new NativeOpenError(400, "task has no session_id");
  if (/[\0\r\n]/.test(sessionId)) {
    throw new NativeOpenError(400, "session_id contains invalid control characters");
  }
  const rawExecutor = statusText(meta.executor);
  if (!SUPPORTED_EXECUTORS.has(rawExecutor)) {
    throw new NativeOpenError(400, `unsupported executor '${rawExecutor || "unknown"}' for native open`);
  }
  const executor = rawExecutor as NativeOpenExecutor;

  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const existsSync = options.existsSync ?? fs.existsSync;
  const { cwd, worktreeFallback } = resolveTargetDir(meta, existsSync);
  if (/[\0\r\n]/.test(cwd)) {
    throw new NativeOpenError(400, "working directory contains invalid control characters");
  }

  const bin = options.resolveBin?.(executor) || defaultResolveBin(executor, env, platform, homeDir);
  const pathApi = platform === "win32" ? path.win32 : path;
  const hasDshTui =
    executor === "dsh"
      ? options.hasDshTuiProfile
        ? options.hasDshTuiProfile()
        : existsSync(pathApi.join(homeDir, ".dsh", "profiles", "tui"))
      : false;
  const terminalApp = options.terminalApp ?? defaultTerminalApp(env);
  const built = buildNativeCommand(executor, sessionId, bin, hasDshTui);
  const command = formatNativeCommand(built.argv, platform);

  const baseResult = {
    ok: true as const,
    mode,
    executor,
    session_id: sessionId,
    cwd,
    worktree_fallback: worktreeFallback,
    command,
  };
  if (mode === "command") {
    return { ...baseResult, launched: false, launch_target: "command" };
  }

  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS);
  const execFileImpl = options.execFileImpl ?? (execFile as unknown as NativeExecFileImpl);
  const launcher: NativeLauncher =
    options.launcher ?? ((req) => runExecFile(execFileImpl, req.file, req.args, timeoutMs));
  const launchRequest = buildLaunchRequest(
    built.desktopApp,
    platform,
    terminalApp,
    cwd,
    command,
    env,
    homeDir,
    existsSync,
  );
  let launched = false;
  if (launchRequest !== null) {
    try {
      launched = (await launcher(launchRequest)) === true;
    } catch {
      launched = false;
    }
  }
  return { ...baseResult, launched, launch_target: launchRequest ? launchRequest.target : "command" };
}
