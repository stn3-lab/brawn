// Antigravity CLI (`agy`) executor adapter.
//
// Runs `agy` in non-interactive headless print mode (`-p --output-format stream-json`)
// inside Brawn's isolated worker process / git worktree so the main Antigravity
// conversation stays idle and interruptible while leveraging Antigravity models.
//
// Always sets `BRAWN_IN_WORKER=1` and strips parent Desktop Antigravity routing
// variables so a child `agy` worker never collides with the host session or
// triggers recursive Brawn hooks.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { parseStdout, parseText } from "../../telemetry/parsers/tracker";
import {
  executableEnvValue,
  executableNames,
  findExecutableInPath,
  isExecutableFile,
  lookupWindowsEnv,
  pathFallbacksEnabled,
} from "../../shared/executable";
import type { EnvironmentCapabilities } from "../capability_types";
import { isDict } from "../helpers";
import { PRIVATE_FILE_MODE, applyPrivateFileMode, expandHomePath } from "../../shared/utils";
import type {
  ExecutorAdapter,
  ExecutorBeforeSpawnContext,
  ExecutorCommandOptions,
  ExecutorResult,
} from "./types";
import {
  AGY_LOGGED_OUT_RE,
  invalidateAgyAuthCache,
  prepareAgySpawn,
} from "./agy_preflight";

const VALID_AGY_EFFORTS = new Set(["low", "medium", "high", "max"]);
const AGY_AUTH_TIMEOUT_RE =
  /authentication\s+failed\s+or\s+timed\s*out|\bauth(?:entication)?\s+timed?\s*out\b/i;
const AGY_TLS_REFRESH_RE =
  /tls\s+handshake\s+timeout|oauth2\.googleapis\.com|i\/o\s+timeout|context\s+deadline\s+exceeded|dial\s+tcp/i;
const AGY_UPSTREAM_EOF_RE =
  /eligibility\s+check\s+failed[^\n]*\beof\b|loadcodeassist[^\n]*\beof\b/i;

export interface AgyResolveOptions {
  homeDir?: string;
  fallbacks?: boolean;
  probe?: (filePath: string) => boolean;
}

function normalizeAgyEffort(raw?: string): string | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  return VALID_AGY_EFFORTS.has(normalized) ? normalized : null;
}

/** Platform fallback directories where the Antigravity CLI (`agy`) is installed. */
export function agyFallbackDirs(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = executableEnvValue(env, "HOME", "USERPROFILE") || os.homedir(),
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const push = (dir: string): void => {
    const trimmed = dir.trim();
    if (!trimmed) return;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(trimmed);
    }
  };

  if (platform === "win32") {
    const windowsHome =
      lookupWindowsEnv(env, "USERPROFILE") || homeDir || os.homedir();
    const localAppData =
      lookupWindowsEnv(env, "LOCALAPPDATA") ||
      path.win32.join(windowsHome, "AppData", "Local");
    const programFiles =
      lookupWindowsEnv(env, "ProgramFiles") || "C:\\Program Files";
    push(path.win32.join(localAppData, "Programs", "Antigravity", "bin"));
    push(
      path.win32.join(
        localAppData,
        "Programs",
        "Antigravity",
        "resources",
        "app",
        "bin",
      ),
    );
    push(path.win32.join(programFiles, "Antigravity", "bin"));
    push(path.win32.join(programFiles, "Antigravity", "resources", "app", "bin"));
    push(path.win32.join(windowsHome, ".antigravity", "bin"));
    push(path.win32.join(windowsHome, ".gemini", "antigravity", "bin"));
    return dirs;
  }

  if (platform === "darwin") {
    push("/Applications/Antigravity.app/Contents/Resources/app/bin");
    push(
      path.posix.join(
        homeDir,
        "Applications",
        "Antigravity.app",
        "Contents",
        "Resources",
        "app",
        "bin",
      ),
    );
  }
  push(path.posix.join(homeDir, ".antigravity", "bin"));
  push(path.posix.join(homeDir, ".gemini", "antigravity", "bin"));
  return dirs;
}

/** Resolve the `agy` binary, honoring `BRAWN_AGY_BIN` before PATH/fallbacks. */
export function resolveAgyBin(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  options: AgyResolveOptions = {},
): string | null {
  const homeDir =
    options.homeDir || executableEnvValue(env, "HOME", "USERPROFILE") || os.homedir();
  const probe = options.probe ?? ((candidate: string) => isExecutableFile(candidate, platform));

  const override = (env.BRAWN_AGY_BIN ?? "").trim();
  if (override) {
    const expanded = expandHomePath(override, homeDir);
    if (probe(expanded)) {
      return expanded;
    }
    return null;
  }
  const onPath = findExecutableInPath("agy", env, {
    platform,
    homeDir,
    fallbacks: options.fallbacks,
    probe: options.probe,
  });
  if (onPath) {
    return onPath;
  }

  if (options.fallbacks === false || !pathFallbacksEnabled(env)) {
    return null;
  }
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const names = executableNames("agy", platform, env);
  for (const dir of agyFallbackDirs(env, platform, homeDir)) {
    for (const name of names) {
      const candidate = pathApi.join(dir, name);
      if (probe(candidate)) {
        return candidate;
      }
      const foldedName = name.toLowerCase();
      if (platform === "win32" && foldedName !== name) {
        const folded = pathApi.join(dir, foldedName);
        if (probe(folded)) {
          return folded;
        }
      }
    }
  }
  return null;
}

function buildCommand(
  options: ExecutorCommandOptions,
  resumeSessionId: string | null,
): [string[], string | null] {
  const env = options.env ?? process.env;
  const effectivePrompt = options.prompt.startsWith("-")
    ? `Task:\n${options.prompt}`
    : options.prompt;
  const executable = resolveAgyBin(env) || "agy";
  const cmd = [
    executable,
    "--no-server",
    "-p",
    effectivePrompt,
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--dangerously-skip-permissions",
  ];
  if (resumeSessionId) {
    cmd.push("--conversation", resumeSessionId);
  }
  if (options.model) {
    cmd.push("--model", options.model);
  }
  const effort = normalizeAgyEffort(options.reasoningEffort);
  if (effort) {
    cmd.push("--effort", effort);
  }
  const timeoutSec = options.timeoutSec;
  if (
    typeof timeoutSec === "number" &&
    Number.isFinite(timeoutSec) &&
    timeoutSec > 0 &&
    String(env.BRAWN_AGY_PRINT_TIMEOUT ?? "").trim() !== "0"
  ) {
    cmd.push("--print-timeout", `${Math.trunc(timeoutSec) + 15}s`);
  }
  return [cmd, null];
}

function classifyAgyFailureReason(reason: string, extraContext = ""): string {
  const combined = extraContext ? `${reason}\n${extraContext}` : reason;
  const isUpstreamEof = AGY_UPSTREAM_EOF_RE.test(combined);
  const isLoggedOut = AGY_LOGGED_OUT_RE.test(combined);
  // Pure startup upstream EOF (e.g. loadCodeAssist: EOF) is a transient network
  // hiccup — do NOT invalidate the cached OAuth pre-flight status.
  if (isUpstreamEof && !isLoggedOut) {
    return (
      "Antigravity CLI hit a transient upstream network EOF during eligibility check " +
      "(loadCodeAssist: EOF). Retry the task shortly."
    );
  }
  if (AGY_AUTH_TIMEOUT_RE.test(combined) || isLoggedOut) {
    invalidateAgyAuthCache();
  }
  if (!AGY_AUTH_TIMEOUT_RE.test(combined)) {
    return reason;
  }
  if (AGY_TLS_REFRESH_RE.test(combined)) {
    return (
      "Antigravity CLI auth timed out on a transient OAuth TLS/network refresh error. " +
      "Retry the task or run `agy login --status` to verify credentials."
    );
  }
  if (isLoggedOut) {
    return (
      "Antigravity CLI is not signed in (authentication timed out). " +
      "Run `agy login --status` or `agy login` to sign in."
    );
  }
  return (
    "Antigravity CLI authentication failed or timed out (usually a transient OAuth TLS refresh " +
    "timeout rather than a logged-out session). Retry the task or run `agy login --status` to confirm auth state."
  );
}

function readSiblingStderr(stdoutPath: string): string {
  try {
    return fs.readFileSync(path.join(path.dirname(stdoutPath), "stderr.log"), "utf8").trim();
  } catch {
    return "";
  }
}

/** Extract conversation id, summary, and semantic failure from an `agy` stream log. */
export function extractAgyResult(
  stdoutPath: string,
  lastMsgPath: string,
  preloadedRaw?: string,
): ExecutorResult {
  let raw = "";
  if (preloadedRaw !== undefined) {
    raw = preloadedRaw.trim();
  } else {
    try {
      raw = fs.readFileSync(stdoutPath, "utf8").trim();
    } catch {
      raw = "";
    }
  }
  const stderrRaw = readSiblingStderr(stdoutPath);
  if (!raw) {
    if (stderrRaw && AGY_UPSTREAM_EOF_RE.test(stderrRaw) && !AGY_LOGGED_OUT_RE.test(stderrRaw)) {
      const failureReason = classifyAgyFailureReason(stderrRaw);
      fs.writeFileSync(lastMsgPath, failureReason, {
        encoding: "utf8",
        mode: PRIVATE_FILE_MODE,
      });
      applyPrivateFileMode(lastMsgPath);
      return { sessionId: null, failed: true, failureReason };
    }
    if (stderrRaw && AGY_LOGGED_OUT_RE.test(stderrRaw)) {
      invalidateAgyAuthCache();
    }
    if (stderrRaw && AGY_AUTH_TIMEOUT_RE.test(stderrRaw)) {
      const failureReason = classifyAgyFailureReason(stderrRaw);
      fs.writeFileSync(lastMsgPath, failureReason, {
        encoding: "utf8",
        mode: PRIVATE_FILE_MODE,
      });
      applyPrivateFileMode(lastMsgPath);
      return { sessionId: null, failed: true, failureReason };
    }
    return { sessionId: null };
  }

  const snapshot =
    preloadedRaw !== undefined
      ? parseStdout(stdoutPath, "agy")
      : parseText(raw);
  let sessionId: string | null = snapshot.session_id ?? null;
  let summary: string = snapshot.last_text || "";
  let failed = false;
  let failureReason: string | null = null;
  let sawSuccessResult = false;

  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isDict(event)) continue;

    if (event.event === "result" && isDict(event.result)) {
      const result = event.result;
      if (typeof result.conversation_id === "string" && result.conversation_id.trim()) {
        sessionId = result.conversation_id.trim();
      }
      if (typeof result.response === "string" && result.response.trim()) {
        summary = result.response.trim();
      }
      const status = String(result.status ?? "").trim().toUpperCase();
      const errText = typeof result.error === "string" ? result.error.trim() : "";
      if (errText || (status && status !== "SUCCESS")) {
        failed = true;
        const rawReason = errText || `Antigravity CLI exited with status ${status}`;
        failureReason = classifyAgyFailureReason(rawReason, stderrRaw);
        if (!summary) {
          summary = failureReason;
        }
      } else {
        sawSuccessResult = true;
      }
      break;
    }

    // Also handle single-envelope `--output-format json` fallback gracefully.
    if (typeof event.conversation_id === "string" && event.conversation_id.trim() && !sessionId) {
      sessionId = event.conversation_id.trim();
    }
    if (typeof event.response === "string" && event.response.trim() && !summary) {
      summary = event.response.trim();
    }
    if (typeof event.status === "string" && event.status.trim().toUpperCase() !== "SUCCESS" && !failed) {
      const errText = typeof event.error === "string" ? event.error.trim() : "";
      if (errText || event.status.trim().toUpperCase() !== "DONE") {
        failed = true;
        const rawReason = errText || `Antigravity CLI exited with status ${event.status}`;
        failureReason = classifyAgyFailureReason(rawReason, stderrRaw);
      } else {
        sawSuccessResult = true;
      }
    } else if (typeof event.status === "string" && event.status.trim().toUpperCase() === "SUCCESS") {
      sawSuccessResult = true;
    }
  }

  if (!failed && !sawSuccessResult) {
    const eofMatchSource = AGY_UPSTREAM_EOF_RE.test(raw)
      ? raw
      : AGY_UPSTREAM_EOF_RE.test(stderrRaw)
        ? stderrRaw
        : "";
    if (eofMatchSource && !AGY_LOGGED_OUT_RE.test(raw) && !AGY_LOGGED_OUT_RE.test(stderrRaw)) {
      failed = true;
      failureReason = classifyAgyFailureReason(eofMatchSource, stderrRaw);
      if (!summary || summary === raw) {
        summary = failureReason;
      }
    } else {
      if (AGY_LOGGED_OUT_RE.test(raw) || AGY_LOGGED_OUT_RE.test(stderrRaw)) {
        invalidateAgyAuthCache();
      }
      const authMatchSource = AGY_AUTH_TIMEOUT_RE.test(raw)
        ? raw
        : AGY_AUTH_TIMEOUT_RE.test(stderrRaw)
          ? stderrRaw
          : "";
      if (authMatchSource) {
        failed = true;
        failureReason = classifyAgyFailureReason(authMatchSource, stderrRaw);
        if (!summary || summary === raw) {
          summary = failureReason;
        }
      }
    }
  }

  if (!summary) {
    summary = raw;
  }
  if (summary) {
    fs.writeFileSync(lastMsgPath, summary, {
      encoding: "utf8",
      mode: PRIVATE_FILE_MODE,
    });
    applyPrivateFileMode(lastMsgPath);
  }
  return {
    sessionId,
    ...(failed ? { failed: true, failureReason } : {}),
  };
}

export const agyAdapter: ExecutorAdapter = {
  name: "agy",
  label: "Antigravity CLI",
  cli: "agy",
  installHint: "Install Antigravity CLI (`agy`) and run `agy login`",

  buildCommand(options: ExecutorCommandOptions): [string[], string | null] {
    return buildCommand(options, null);
  },

  buildResumeCommand(
    options: ExecutorCommandOptions,
    resumeSessionId: string,
  ): [string[], string | null] {
    return buildCommand(options, resumeSessionId);
  },

  buildEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const child: NodeJS.ProcessEnv = { ...base, BRAWN_IN_WORKER: "1" };
    // Detach child `agy` from the parent Desktop Antigravity conversation so it
    // never overwrites host conversation routing or inherits stale host RPC state.
    delete child.ANTIGRAVITY_CONVERSATION_ID;
    delete child.ANTIGRAVITY_LS_ADDRESS;
    delete child.ANTIGRAVITY_CSRF_TOKEN;
    delete child.ANTIGRAVITY_PROJECT_ID;
    return child;
  },

  async beforeSpawn(context: ExecutorBeforeSpawnContext): Promise<void> {
    await prepareAgySpawn(context);
  },

  isAvailable(capabilities: EnvironmentCapabilities): boolean {
    return Boolean(capabilities.agy);
  },

  extractResult(
    stdoutPath: string,
    lastMsgPath: string,
    preloadedRaw?: string,
  ): ExecutorResult {
    return extractAgyResult(stdoutPath, lastMsgPath, preloadedRaw);
  },

  missingMessage(): string {
    return (
      "Cannot start Antigravity CLI jobs because `agy` was not found on PATH. " +
      "Install Antigravity CLI (`agy`, or set BRAWN_AGY_BIN), sign in with `agy login`, then restart Antigravity. " +
      "Brawn's Context & Usage monitor and dashboard still work standalone without external CLIs."
    );
  },
};
