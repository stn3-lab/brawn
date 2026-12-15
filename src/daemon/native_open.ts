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
import { ACTIVE_TASK_STATUSES } from "../jobs/status";
import { lookupWindowsEnv, pathFallbacksEnabled } from "../shared/executable";

export type NativeOpenMode = "open" | "command";
export type NativeOpenExecutor = "claude" | "codex" | "agy" | "dsh";
export type NativeLaunchTarget =
  | "terminal"
  | "iterm2"
  | "deepseek_harness_app"
  | "command";

export interface NativeLaunchRequest {
  target: NativeLaunchTarget;
  file: string;
  args: string[];
  cwd: string;
  command: string;
}

export type NativeLauncher = (
  request: NativeLaunchRequest,
) => boolean | Promise<boolean>;

export type NativeExecFileImpl = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; windowsHide?: boolean },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown;

export interface NativeOpenOptions {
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

export interface NativeOpenResult {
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

function isRecord(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** POSIX single-quote escaping so copyable commands never interpret metacharacters. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function powershellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** PowerShell single-quote escaping so copyable commands never expand metacharacters. */
export function powershellQuote(value: string): string {
  if (/^[A-Za-z0-9_.-]+$/.test(value)) {
    return value;
  }
  return powershellSingleQuote(value);
}

/**
 * Format an argv list into a copyable shell command for the target platform.
 *
 * PowerShell treats a quoted executable path like `'C:\...\dsh.CMD' --profile ...`
 * as a string literal (ParserError: UnexpectedToken) unless prefixed with `& `.
 */
export function formatNativeCommand(
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  if (argv.length === 0) {
    return "";
  }
  if (platform !== "win32") {
    return argv.map(shellQuote).join(" ");
  }
  const quoted = argv.map(powershellQuote);
  const head = argv[0];
  const needsCallOp =
    quoted[0] !== head || /[\s\\/]/.test(head) || !/^[A-Za-z0-9_.-]+$/.test(head);
  return needsCallOp ? `& ${quoted.join(" ")}` : quoted.join(" ");
}

/** Candidate Windows desktop executable locations for DeepSeek Harness. */
export function windowsDshDesktopCandidates(
  env: Record<string, string | undefined> = process.env,
  homeDir = os.homedir(),
): string[] {
  const windowsHome =
    lookupWindowsEnv(env, "USERPROFILE") || homeDir || os.homedir();
  const localAppData =
    lookupWindowsEnv(env, "LOCALAPPDATA") ||
    (windowsHome ? path.win32.join(windowsHome, "AppData", "Local") : "");
  const allowHostDefaults = pathFallbacksEnabled(env);
  const programFiles =
    lookupWindowsEnv(env, "ProgramFiles") ||
    (allowHostDefaults ? "C:\\Program Files" : "");
  const programFilesX86 =
    lookupWindowsEnv(env, "ProgramFiles(x86)") ||
    (allowHostDefaults ? "C:\\Program Files (x86)" : "");

  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string): void => {
    const trimmed = candidate.trim();
    if (!trimmed) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(trimmed);
    }
  };

  if (localAppData) {
    push(
      path.win32.join(
        localAppData,
        "Programs",
        "DeepSeek Harness",
        "DeepSeek Harness.exe",
      ),
    );
  }
  if (programFiles) {
    push(
      path.win32.join(
        programFiles,
        "DeepSeek Harness",
        "DeepSeek Harness.exe",
      ),
    );
  }
  if (programFilesX86) {
    push(
      path.win32.join(
        programFilesX86,
        "DeepSeek Harness",
        "DeepSeek Harness.exe",
      ),
    );
  }
  return candidates;
}

function buildWindowsTerminalLaunchArgs(cwd: string, command: string): string[] {
  const script = cwd
    ? `Set-Location -LiteralPath ${powershellSingleQuote(cwd)}; ${command}`
    : command;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `Start-Process -FilePath 'powershell.exe' -WindowStyle Normal -ErrorAction Stop -ArgumentList @('-NoExit', '-EncodedCommand', '${encoded}')`,
  ];
}

function buildWindowsDesktopLaunchArgs(appExe: string): string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `Start-Process -FilePath ${powershellSingleQuote(appExe)} -WindowStyle Normal -ErrorAction Stop`,
  ];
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
  if (executor === "dsh") {
    return resolveDshBin({ env, platform, homeDir }) || "dsh";
  }
  if (executor === "agy") {
    return resolveAgyBin(env, platform) || "agy";
  }
  return findExecutable(executor, env, platform) || executor;
}

function defaultTerminalApp(
  env: Record<string, string | undefined>,
): "terminal" | "iterm2" {
  const termProgram = asString(env.TERM_PROGRAM).toLowerCase();
  if (termProgram === "iterm.app" || termProgram === "iterm2") {
    return "iterm2";
  }
  return "terminal";
}

function buildMacTerminalAppleScript(
  terminal: "terminal" | "iterm2",
  cwd: string,
  command: string,
): string {
  const shellLine = cwd ? `cd -- ${shellQuote(cwd)} && ${command}` : command;
  const escaped = escapeAppleScriptString(shellLine);
  if (terminal === "iterm2") {
    return (
      `tell application "iTerm"\n` +
      `  activate\n` +
      `  create window with default profile command "${escaped}"\n` +
      `end tell`
    );
  }
  return (
    `tell application "Terminal"\n` +
    `  activate\n` +
    `  do script "${escaped}"\n` +
    `end tell`
  );
}

function runExecFile(
  execFileImpl: NativeExecFileImpl,
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      execFileImpl(
        file,
        args,
        { timeout: timeoutMs, windowsHide: true },
        (error) => {
          resolve(error === null);
        },
      );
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
  const worktreeStatus = asString(meta.worktree_status).toLowerCase();
  const hadWorktree =
    Boolean(worktreePath) || (worktreeStatus !== "" && worktreeStatus !== "none");
  return { cwd: fallback, worktreeFallback: hadWorktree };
}

function buildNativeCommand(
  executor: NativeOpenExecutor,
  sessionId: string,
  bin: string,
  hasDshTui: boolean,
  platform: NodeJS.Platform,
  terminalApp: "terminal" | "iterm2",
): { argv: string[]; launchTarget: NativeLaunchTarget; desktopApp: boolean } {
  switch (executor) {
    case "claude":
      return {
        argv: [bin, "--resume", sessionId],
        launchTarget: terminalApp,
        desktopApp: false,
      };
    case "codex":
      return {
        argv: [bin, "resume", sessionId],
        launchTarget: terminalApp,
        desktopApp: false,
      };
    case "agy":
      return {
        argv: [bin, "--conversation", sessionId],
        launchTarget: terminalApp,
        desktopApp: false,
      };
    case "dsh":
      if (hasDshTui) {
        return {
          argv: [bin, "tui", "--resume", sessionId],
          launchTarget: terminalApp,
          desktopApp: false,
        };
      }
      return {
        argv: [bin, "--profile", "headless", "--session-id", sessionId],
        launchTarget: platform === "darwin" ? "deepseek_harness_app" : "command",
        desktopApp: true,
      };
  }
}

/**
 * Resolve the native resume command for a task and optionally launch it in a
 * local terminal or desktop app.
 */
export async function openTaskNative(
  meta: Dict,
  options: NativeOpenOptions = {},
): Promise<NativeOpenResult> {
  const mode: NativeOpenMode = options.mode ?? "open";
  if (mode !== "open" && mode !== "command") {
    throw new NativeOpenError(400, 'mode must be "open" or "command"');
  }

  const status = asString(meta.status).toLowerCase();
  if (ACTIVE_TASK_STATUSES.has(status)) {
    throw new NativeOpenError(
      409,
      "cannot open native session while task is still active",
    );
  }

  const sessionId = asString(meta.session_id);
  if (!sessionId) {
    throw new NativeOpenError(400, "task has no session_id");
  }
  if (/[\0\r\n]/.test(sessionId)) {
    throw new NativeOpenError(400, "session_id contains invalid control characters");
  }

  const rawExecutor = asString(meta.executor).toLowerCase();
  if (!SUPPORTED_EXECUTORS.has(rawExecutor)) {
    throw new NativeOpenError(
      400,
      `unsupported executor '${rawExecutor || "unknown"}' for native open`,
    );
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

  const bin =
    options.resolveBin?.(executor) ||
    defaultResolveBin(executor, env, platform, homeDir);
  const hasDshTui =
    executor === "dsh"
      ? options.hasDshTuiProfile
        ? options.hasDshTuiProfile()
        : existsSync(
            (platform === "win32" ? path.win32 : path).join(
              homeDir,
              ".dsh",
              "profiles",
              "tui",
            ),
          )
      : false;
  const terminalApp = options.terminalApp ?? defaultTerminalApp(env);

  const built = buildNativeCommand(
    executor,
    sessionId,
    bin,
    hasDshTui,
    platform,
    terminalApp,
  );
  const command = formatNativeCommand(built.argv, platform);

  if (mode === "command") {
    return {
      ok: true,
      launched: false,
      mode,
      executor,
      session_id: sessionId,
      cwd,
      worktree_fallback: worktreeFallback,
      command,
      launch_target: "command",
    };
  }

  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS);
  const execFileImpl: NativeExecFileImpl =
    options.execFileImpl ?? (execFile as unknown as NativeExecFileImpl);
  const launcher: NativeLauncher =
    options.launcher ??
    ((request) => runExecFile(execFileImpl, request.file, request.args, timeoutMs));

  let launchRequest: NativeLaunchRequest | null = null;
  if (built.desktopApp) {
    if (platform === "darwin") {
      launchRequest = {
        target: "deepseek_harness_app",
        file: "open",
        args: ["-a", "DeepSeek Harness"],
        cwd,
        command,
      };
    } else if (platform === "win32") {
      const appExe = windowsDshDesktopCandidates(env, homeDir).find((candidate) =>
        existsSync(candidate),
      );
      if (appExe) {
        launchRequest = {
          target: "deepseek_harness_app",
          file: "powershell.exe",
          args: buildWindowsDesktopLaunchArgs(appExe),
          cwd,
          command,
        };
      }
    }
  } else if (platform === "darwin") {
    const script = buildMacTerminalAppleScript(terminalApp, cwd, command);
    launchRequest = {
      target: terminalApp,
      file: "osascript",
      args: ["-e", script],
      cwd,
      command,
    };
  } else if (platform === "win32") {
    launchRequest = {
      target: "terminal",
      file: "powershell.exe",
      args: buildWindowsTerminalLaunchArgs(cwd, command),
      cwd,
      command,
    };
  }

  let launched = false;
  let launchTarget: NativeLaunchTarget = launchRequest
    ? launchRequest.target
    : "command";
  if (launchRequest !== null) {
    try {
      launched = (await launcher(launchRequest)) === true;
    } catch {
      launched = false;
    }
  }

  return {
    ok: true,
    launched,
    mode,
    executor,
    session_id: sessionId,
    cwd,
    worktree_fallback: worktreeFallback,
    command,
    launch_target: launchTarget,
  };
}
