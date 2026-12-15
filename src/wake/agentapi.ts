// AgentAPI binary discovery, invocation, CSRF scrubbing, and wake message delivery.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";

import {
  findExecutableInPath,
  isExecutableFile,
  lookupWindowsEnv,
  pathFallbacksEnabled,
} from "../shared/executable";
import { resolveSpawnCommand, type SpawnCommand } from "../shared/utils";
import {
  readHub,
  refreshHub,
  type LsHubInfo,
  type LsHubInput,
} from "../adapters/agy/ls_hub";
import { normalizeLoopbackUrl } from "../adapters/agy/platform_discovery";

const AGENTAPI_WRAPPER_MAX_BYTES = 4096;
const AGENTAPI_WINDOWS_BIN_NAMES = [
  "agentapi.bat",
  "agentapi.cmd",
  "agentapi.exe",
  "agentapi",
] as const;
const AGENTAPI_BATCH_TRIVIAL_LINE_RE =
  /^\s*(?:@?echo\s+off|rem(?:\s|$)|::|@?setlocal\b|@?endlocal\b)/i;
const AGENTAPI_BATCH_QUOTED_EXE_RE =
  /^\s*@?(?:call\s+)?"((?:[^"\r\n]*[\\/])?language_server[^"\\/\r\n]*\.exe)"\s+agentapi\s+%\*\s*$/i;
const AGENTAPI_BATCH_UNQUOTED_EXE_RE =
  /^\s*@?(?:call\s+)?((?:[^\s"&|<>^\r\n]*[\\/])?language_server[^\s"&|<>^\\/\r\n]*\.exe)\s+agentapi\s+%\*\s*$/i;

export interface ResolveAgentapiOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  /** Injectable existence check for deterministic cross-platform tests. */
  existsSync?: (filePath: string) => boolean;
  /** Injectable file reader for deterministic cross-platform tests. */
  readFileSync?: (filePath: string, encoding: "utf8") => string;
}

function readAgentapiWrapper(
  filePath: string,
  readFileSyncImpl?: (filePath: string, encoding: "utf8") => string,
): string | null {
  if (readFileSyncImpl) {
    try {
      const raw = readFileSyncImpl(filePath, "utf8");
      return typeof raw === "string"
        ? raw.slice(0, AGENTAPI_WRAPPER_MAX_BYTES)
        : null;
    } catch {
      return null;
    }
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) {
      return null;
    }
    const length = Math.min(stat.size, AGENTAPI_WRAPPER_MAX_BYTES);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, buffer, offset, length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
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

function extractLanguageServerFromAgentapiWrapper(content: string): string | null {
  let matchedExe: string | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || AGENTAPI_BATCH_TRIVIAL_LINE_RE.test(line)) {
      continue;
    }
    const quoted = AGENTAPI_BATCH_QUOTED_EXE_RE.exec(line);
    const unquoted = quoted ? null : AGENTAPI_BATCH_UNQUOTED_EXE_RE.exec(line);
    const exePath = quoted?.[1] ?? unquoted?.[1] ?? null;
    if (!exePath || matchedExe !== null) {
      return null;
    }
    matchedExe = exePath;
  }
  return matchedExe;
}

function resolveWindowsAgentapiCandidate(
  candidate: string,
  args: string[],
  env: Record<string, string | undefined>,
  exists: (filePath: string) => boolean,
  readFileSyncImpl?: (filePath: string, encoding: "utf8") => string,
): SpawnCommand {
  const ext = path.win32.extname(candidate).toLowerCase();
  if (ext === ".bat" || ext === ".cmd") {
    const content = readAgentapiWrapper(candidate, readFileSyncImpl);
    const exePath = content
      ? extractLanguageServerFromAgentapiWrapper(content)
      : null;
    if (exePath && exists(exePath)) {
      return {
        command: exePath,
        args: ["agentapi", ...args],
        shell: false,
        windowsVerbatimArguments: false,
      };
    }
    return resolveSpawnCommand(candidate, args, "win32", env);
  }
  return {
    command: candidate,
    args: [...args],
    shell: false,
    windowsVerbatimArguments: false,
  };
}

/**
 * Resolve how to invoke `agentapi` cleanly across POSIX and Windows.
 *
 * On Windows, Antigravity ships `~/.gemini/antigravity/bin/agentapi.bat` as a
 * thin wrapper around `"<install>\resources\bin\language_server.exe" agentapi %*`.
 * Unwrapping that `.bat`/`.cmd` directly to `language_server.exe` with
 * `shell: false` prevents `cmd.exe` from truncating or mangling multi-line
 * wake messages containing quotes, non-ASCII characters, `&`, `|`, or `%`.
 */
export function resolveAgentapiInvocation(
  args: string[],
  options: ResolveAgentapiOptions = {},
): SpawnCommand {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists =
    options.existsSync ??
    ((candidate: string): boolean => isExecutableFile(candidate, platform));

  if (platform === "win32") {
    const homeDir =
      (options.homeDir && options.homeDir.trim()) ||
      lookupWindowsEnv(env, "USERPROFILE", "HOME") ||
      os.homedir();
    const agyBinDir = path.win32.join(homeDir, ".gemini", "antigravity", "bin");
    for (const name of AGENTAPI_WINDOWS_BIN_NAMES) {
      const candidate = path.win32.join(agyBinDir, name);
      if (exists(candidate)) {
        return resolveWindowsAgentapiCandidate(
          candidate,
          args,
          env,
          exists,
          options.readFileSync,
        );
      }
    }

    const localAppData =
      lookupWindowsEnv(env, "LOCALAPPDATA") ||
      path.win32.join(homeDir, "AppData", "Local");
    const programFiles =
      lookupWindowsEnv(env, "ProgramFiles") ||
      (pathFallbacksEnabled(env) ? "C:\\Program Files" : "");
    const directLanguageServers = [
      path.win32.join(
        localAppData,
        "Programs",
        "antigravity",
        "resources",
        "bin",
        "language_server.exe",
      ),
      ...(programFiles
        ? [
            path.win32.join(
              programFiles,
              "antigravity",
              "resources",
              "bin",
              "language_server.exe",
            ),
          ]
        : []),
    ];
    for (const lsExe of directLanguageServers) {
      if (exists(lsExe)) {
        return {
          command: lsExe,
          args: ["agentapi", ...args],
          shell: false,
          windowsVerbatimArguments: false,
        };
      }
    }

    const onPath = findExecutableInPath("agentapi", env, {
      platform: "win32",
      homeDir,
      probe: exists,
    });
    if (onPath) {
      return resolveWindowsAgentapiCandidate(
        onPath,
        args,
        env,
        exists,
        options.readFileSync,
      );
    }

    return { command: "agentapi", args: [...args], shell: false };
  }

  const homeDir =
    (options.homeDir && options.homeDir.trim()) ||
    (typeof env.HOME === "string" && env.HOME.trim()) ||
    os.homedir();
  const posixCandidate = path.posix.join(
    homeDir,
    ".gemini",
    "antigravity",
    "bin",
    "agentapi",
  );
  if (exists(posixCandidate)) {
    return { command: posixCandidate, args: [...args], shell: false };
  }
  return { command: "agentapi", args: [...args], shell: false };
}

export interface SendResult {
  ok: boolean;
  detail: string;
}

/**
 * Remove CSRF material from anything that may be logged or persisted.
 *
 * Child processes sometimes echo the request they made, which would otherwise
 * put a live token into `wake_delivery.last_error` or stderr logs.
 */
export function scrubWakeDetail(
  text: string,
  secrets: Array<string | null | undefined> = [],
): string {
  let value = String(text ?? "");
  for (const secret of secrets) {
    const token = typeof secret === "string" ? secret.trim() : "";
    if (token.length >= 4) {
      value = value.split(token).join("[redacted]");
    }
  }
  value = value.replace(
    /(ANTIGRAVITY_CSRF_TOKEN\s*[=:]\s*)[^\s"'`]+/gi,
    "$1[redacted]",
  );
  value = value.replace(
    /((?:x-antigravity-csrf-token|csrf-token|csrfToken)\s*[:=]\s*)[^\s"',;}]+/gi,
    "$1[redacted]",
  );
  return value;
}

/**
 * Inject one message into an Antigravity conversation.
 *
 * `agentapi send-message` goes through the language server, so the target
 * conversation resumes exactly as if the user had typed it — no extra
 * conversation, no extra system prompt.
 */
export async function sendWake(
  conversationId: string,
  message: string,
  options: {
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    homeDir?: string;
    existsSync?: (filePath: string) => boolean;
    readFileSync?: (filePath: string, encoding: "utf8") => string;
    /** Owner hub resolved for this conversation; never an arbitrary first hub. */
    hub?: LsHubInput | null;
    daemonDir?: string;
    /** Injectable spawn for unit tests (child stdout/stderr redaction). */
    spawnImpl?: typeof spawn;
  } = {},
): Promise<SendResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  let hub: LsHubInfo | null;
  if (options.hub) {
    // Re-read the descriptor at wake time: tokens rotate and a stale in-memory
    // copy must never be trusted. A dead owner is a hard failure, not a retry
    // through another live hub (that would split the conversation's cursor).
    hub = refreshHub(options.hub);
    if (!hub) {
      return { ok: false, detail: "owner language server hub is no longer alive" };
    }
  } else {
    const address = normalizeLoopbackUrl(String(env.ANTIGRAVITY_LS_ADDRESS ?? ""));
    const token = String(env.ANTIGRAVITY_CSRF_TOKEN ?? "").trim();
    hub = address && token
      ? {
          httpPort: Number(address.match(/:(\d+)(?:\/)?$/)?.[1]) || 0,
          csrfToken: token,
          pid: null,
          httpsPort: null,
          lsVersion: null,
          hubFile: null,
          projectId: null,
          workspace: null,
        }
      : readHub(options.daemonDir);
    if (!hub || !hub.httpPort || !hub.csrfToken) {
      return { ok: false, detail: "language server hub descriptor not found" };
    }
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ANTIGRAVITY_LS_ADDRESS: `http://127.0.0.1:${hub.httpPort}`,
    ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken,
  };
  if (env.PATH) {
    childEnv.PATH = env.PATH;
  }
  const runChild = options.spawnImpl ?? spawn;
  let invocation: SpawnCommand;
  try {
    invocation = resolveAgentapiInvocation(
      ["send-message", conversationId, message],
      {
        platform,
        env: options.env ?? childEnv,
        homeDir: options.homeDir,
        existsSync: options.existsSync,
        readFileSync: options.readFileSync,
      },
    );
  } catch (error) {
    return {
      ok: false,
      detail: scrubWakeDetail(
        error instanceof Error ? error.message : String(error),
        [hub?.csrfToken, env.ANTIGRAVITY_CSRF_TOKEN],
      ),
    };
  }
  return await new Promise<SendResult>((resolve) => {
    const child = runChild(invocation.command, invocation.args, {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      ...(platform === "win32" ? { windowsHide: true } : {}),
      ...(invocation.windowsVerbatimArguments !== undefined
        ? { windowsVerbatimArguments: invocation.windowsVerbatimArguments }
        : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 15000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        detail: scrubWakeDetail(error.message, [
          hub?.csrfToken,
          env.ANTIGRAVITY_CSRF_TOKEN,
        ]),
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const detail = scrubWakeDetail((stderr || stdout).trim().slice(0, 400), [
        hub?.csrfToken,
        env.ANTIGRAVITY_CSRF_TOKEN,
      ]);
      resolve({ ok: code === 0, detail: detail || `exit ${code}` });
    });
  });
}
