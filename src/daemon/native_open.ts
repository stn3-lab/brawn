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
        : existsSync(path.join(homeDir, ".dsh", "profiles", "tui"))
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
  const command = built.argv.map(shellQuote).join(" ");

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
  }

  let launched = false;
  let launchTarget: NativeLaunchTarget = built.launchTarget;
  if (launchRequest !== null) {
    try {
      launched = (await launcher(launchRequest)) === true;
    } catch {
      launched = false;
    }
  } else {
    launchTarget = "command";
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
