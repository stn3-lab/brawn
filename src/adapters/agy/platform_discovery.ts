// Cross-platform lock-owner probing, loopback normalization, and Antigravity path resolution.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import { asString } from "../../shared/utils";

export type DiscoveryPlatform = "darwin" | "linux" | "win32";

export interface ProbeCommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
  code: string | null;
}

export interface ProbeCommandOptions {
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface SyncSpawnResult {
  status?: number | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: NodeJS.ErrnoException | null;
}

export type SyncSpawn = (
  command: string,
  args: string[],
  options: Record<string, unknown>,
) => SyncSpawnResult;

export type ProbeCommandRunner = (
  command: string,
  args: string[],
  options?: ProbeCommandOptions,
) => ProbeCommandResult;

const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_PROBE_MAX_BUFFER = 1024 * 1024;

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function textOf(value: string | Buffer | null | undefined): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

function failureDetail(result: ProbeCommandResult, fallback: string): string {
  return result.error || result.stderr || fallback;
}

/** Build a command runner that always hides the child console on Windows. */
export function createProbeCommandRunner(
  spawnImpl: SyncSpawn = spawnSync as unknown as SyncSpawn,
): ProbeCommandRunner {
  return (command, args, options = {}) => {
    try {
      const result = spawnImpl(command, args, {
        encoding: "utf8",
        timeout: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? DEFAULT_PROBE_MAX_BUFFER,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const error = result.error ?? null;
      return {
        ok: error === null && result.status === 0,
        status: result.status ?? null,
        stdout: textOf(result.stdout),
        stderr: textOf(result.stderr),
        error: error ? error.message : null,
        code: error?.code ?? null,
      };
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      return {
        ok: false,
        status: null,
        stdout: "",
        stderr: "",
        error: err.message,
        code: err.code ?? null,
      };
    }
  };
}

/** Default probe runner used by every discovery adapter. */
export const runProbeCommand: ProbeCommandRunner = createProbeCommandRunner();

export function resolveDiscoveryPlatform(
  platform: NodeJS.Platform | string = process.platform,
): DiscoveryPlatform {
  if (platform === "darwin" || platform === "win32") return platform;
  return "linux";
}

function joinForPlatform(
  platform: DiscoveryPlatform,
  ...parts: string[]
): string {
  const adapter = platform === "win32" ? path.win32 : path.posix;
  return adapter.join(...parts);
}

export interface AntigravityPathOptions {
  platform?: NodeJS.Platform | string;
  homedir?: string;
  env?: Record<string, string | undefined>;
}

/** Home directory that is always absolute, even when the env omits HOME. */
function homeFor(options: AntigravityPathOptions): string {
  return asString(options.homedir) || os.homedir();
}

/** Antigravity's platform application-data directory. */
export function resolveAntigravityAppDataDir(
  options: AntigravityPathOptions = {},
): string {
  const platform = resolveDiscoveryPlatform(options.platform);
  const home = homeFor(options);
  const env = options.env ?? process.env;
  if (platform === "darwin") {
    return joinForPlatform(
      platform,
      home,
      "Library",
      "Application Support",
      "Antigravity",
    );
  }
  if (platform === "win32") {
    const appData =
      asString(env.APPDATA) ||
      joinForPlatform(platform, home, "AppData", "Roaming");
    return joinForPlatform(platform, appData, "Antigravity");
  }
  const configHome =
    asString(env.XDG_CONFIG_HOME) ||
    joinForPlatform(platform, home, ".config");
  return joinForPlatform(platform, configHome, "Antigravity");
}

export const AGY_ENV_KEYS = [
  "ANTIGRAVITY_SIDECAR_WEB_PORT",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_AGENTAPI_EXE",
  "ANTIGRAVITY_CONVERSATION_ID",
] as const;

/** True when any Antigravity host environment variable is populated. */
export function hasAntigravityEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return AGY_ENV_KEYS.some((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim() !== "";
  });
}

/** Antigravity's per-user data root (`~/.gemini/antigravity` or `ANTIGRAVITY_DIR`). */
export function resolveAntigravityDataDir(
  options: AntigravityPathOptions = {},
): string {
  const configured = asString(options.env?.ANTIGRAVITY_DIR);
  if (configured) return configured;
  const platform = resolveDiscoveryPlatform(options.platform);
  return joinForPlatform(platform, homeFor(options), ".gemini", "antigravity");
}

/** Antigravity's plugins directory (`ANTIGRAVITY_PLUGINS_DIR` or `~/.gemini/config/plugins`). */
export function resolveAntigravityPluginsDir(
  options: AntigravityPathOptions = {},
): string {
  const configured = asString(options.env?.ANTIGRAVITY_PLUGINS_DIR);
  if (configured) return configured;
  const platform = resolveDiscoveryPlatform(options.platform);
  return joinForPlatform(platform, homeFor(options), ".gemini", "config", "plugins");
}

/** Resolve Antigravity startup conversation id from env. */
export function resolveAntigravityConversationId(
  env: Record<string, string | undefined> = process.env,
): string | null {
  return asString(env.ANTIGRAVITY_CONVERSATION_ID) || null;
}

/** Resolve Antigravity sidecar web port, UI token, and preload script path from env. */
export function resolveAntigravitySidecarConfig(
  env: Record<string, string | undefined> = process.env,
  options: AntigravityPathOptions = {},
): { webPort: string | null; uiToken: string | null; preloadPath: string | null } {
  const dataDir = resolveAntigravityDataDir({ ...options, env });
  const platform = resolveDiscoveryPlatform(options.platform);
  const defaultPreload = joinForPlatform(
    platform,
    dataDir,
    "lib",
    "node_modules",
    "sidecar_sdk",
    "preload.js",
  );
  return {
    webPort: asString(env.ANTIGRAVITY_SIDECAR_WEB_PORT) || null,
    uiToken: asString(env.ANTIGRAVITY_SIDECAR_UI_TOKEN) || null,
    preloadPath: asString(env.ANTIGRAVITY_PRELOAD_PATH) || defaultPreload,
  };
}

/** Collect Antigravity secret env values for wake log scrubbing. */
export function resolveAntigravitySecretEnvValues(
  env: Record<string, string | undefined> = process.env,
): Array<string | null | undefined> {
  return [env.ANTIGRAVITY_CSRF_TOKEN, process.env.ANTIGRAVITY_CSRF_TOKEN];
}

/** Antigravity CLI's per-user data root (`~/.gemini/antigravity-cli`). */
export function resolveAntigravityCliDataDir(
  options: AntigravityPathOptions = {},
): string {
  const platform = resolveDiscoveryPlatform(options.platform);
  return joinForPlatform(
    platform,
    homeFor(options),
    ".gemini",
    "antigravity-cli",
  );
}

/** Directory holding the language-server hub descriptors. */
export function resolveAntigravityDaemonDir(
  options: AntigravityPathOptions = {},
): string {
  return joinForPlatform(
    resolveDiscoveryPlatform(options.platform),
    resolveAntigravityDataDir(options),
    "daemon",
  );
}

/** Antigravity's per-user brain artifact root (`~/.gemini/antigravity/brain`). */
export function resolveAntigravityBrainDir(
  options: AntigravityPathOptions = {},
): string {
  return joinForPlatform(
    resolveDiscoveryPlatform(options.platform),
    resolveAntigravityDataDir(options),
    "brain",
  );
}

/** All discovered Antigravity brain roots under `~/.gemini/antigravity*`. */
export function resolveAntigravityBrainRoots(
  options: AntigravityPathOptions = {},
): string[] {
  const home = homeFor(options);
  const roots = [resolveAntigravityBrainDir(options)];
  const geminiHome = path.join(home, ".gemini");
  try {
    for (const entry of fs.readdirSync(geminiHome, { withFileTypes: true })) {
      if (entry.isDirectory() && /^antigravity/i.test(entry.name)) {
        const candidate = path.join(geminiHome, entry.name, "brain");
        if (!roots.includes(candidate)) roots.push(candidate);
      }
    }
  } catch {
    // Missing/unreadable host config falls back to the default root.
  }
  return roots;
}

/** Transcript path under an explicit brain directory. */
export function transcriptPathInBrainDir(
  brainDir: string,
  conversationId: string,
): string {
  return path.join(
    brainDir,
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

/** Transcript path under an Antigravity data root. */
export function resolveAntigravityTranscriptPath(
  conversationId: string,
  dataDir: string = resolveAntigravityDataDir(),
): string {
  return transcriptPathInBrainDir(path.join(dataDir, "brain"), conversationId);
}

/** Canonical `.../.gemini/antigravity.../brain` root matched from a normalized path. */
export function matchAntigravityBrainRoot(
  normalizedPath: string,
): string | null {
  const match = /^(.*?\/\.gemini\/antigravity[^/]*\/brain)(?:\/|$)/.exec(
    normalizedPath,
  );
  return match ? match[1] : null;
}

/** True when a path sits under Antigravity's `.gemini/antigravity*` store. */
export function isAntigravityArtifactPath(candidatePath: string): boolean {
  const normalized = candidatePath.replace(/\\/g, "/");
  return normalized.includes("/.gemini/antigravity");
}

export { isLoopbackHost, normalizeLoopbackUrl } from "../../shared/utils";

export interface FileOwnerProbeOptions {
  platform?: NodeJS.Platform | string;
  commandRunner?: ProbeCommandRunner;
  procRoot?: string;
  timeoutMs?: number;
  /** Test seam for `/proc/<pid>/fd` readability. */
  readFdDir?: (fdDir: string) => string[];
}

export interface FileOwnerProbeResult {
  ok: boolean;
  pids: number[];
  source: "lsof" | "proc" | null;
  error: string | null;
  /** True when the platform cannot observe file ownership directly. */
  degraded: boolean;
}

export interface FileOwnerProcOptions {
  procRoot?: string;
  /** Test seam for `/proc/<pid>/fd` readability. */
  readFdDir?: (fdDir: string) => string[];
}

function lsofExitIsEmpty(result: ProbeCommandResult): boolean {
  return result.status === 1 && result.stdout.trim() === "";
}

function lsofLockPids(output: string): number[] {
  const pids: number[] = [];
  for (const token of String(output ?? "").split(/\s+/)) {
    const pid = positiveInt(token);
    if (pid !== null && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}

/**
 * Find every process holding `lockFile` open.
 *
 * Linux falls back to scanning `/proc/<pid>/fd` when `lsof` is absent, so a
 * lock holder is still provable on a minimal image. An unreadable fd table
 * returns null because absence of evidence is not proof of an unheld lock.
 */
export function findFileOwnerPids(
  lockFile: string,
  options: FileOwnerProcOptions = {},
): number[] | null {
  const procRoot = options.procRoot ?? "/proc";
  const readFdDir = options.readFdDir ?? fs.readdirSync;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockFile);
  } catch {
    return null;
  }
  let names: string[];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return null;
  }
  const pids: number[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = positiveInt(name);
    if (pid === null) continue;
    try {
      if (fs.statSync(path.join(procRoot, name)).uid !== stat.uid) continue;
    } catch {
      continue;
    }
    const fdDir = path.join(procRoot, name, "fd");
    let descriptors: string[];
    try {
      descriptors = readFdDir(fdDir);
    } catch (error) {
      if (isPermissionError(error)) return null;
      continue;
    }
    let holds = false;
    for (const fd of descriptors) {
      try {
        const linkStat = fs.statSync(path.join(fdDir, fd));
        if (linkStat.dev === stat.dev && linkStat.ino === stat.ino) {
          holds = true;
          break;
        }
      } catch (error) {
        if (isPermissionError(error)) return null;
      }
    }
    if (holds) pids.push(pid);
  }
  return pids;
}

/** Resolve lock-file owner pids using lsof, then Linux `/proc`. */
export function resolveFileOwnerPids(
  lockFile: string,
  options: FileOwnerProbeOptions = {},
): FileOwnerProbeResult {
  const platform = resolveDiscoveryPlatform(options.platform);
  const runner = options.commandRunner ?? runProbeCommand;
  const result = runner("lsof", ["-t", "--", lockFile], {
    timeoutMs: options.timeoutMs,
  });
  if (result.ok) {
    return {
      ok: true,
      pids: lsofLockPids(result.stdout),
      source: "lsof",
      error: null,
      degraded: false,
    };
  }
  if (lsofExitIsEmpty(result)) {
    return { ok: true, pids: [], source: "lsof", error: null, degraded: false };
  }
  const lsofError = failureDetail(result, "lsof failed");
  if (platform === "linux") {
    const pids = findFileOwnerPids(lockFile, {
      procRoot: options.procRoot,
      readFdDir: options.readFdDir,
    });
    if (pids !== null) {
      return { ok: true, pids, source: "proc", error: null, degraded: false };
    }
  }
  if (platform === "win32") {
    // Windows exposes no built-in handle query. Treat the presence lock as
    // advisory so an origin-ls or single-live hub can still receive wakes.
    return {
      ok: true,
      pids: [],
      source: null,
      error: `lock owner probe unavailable on win32 (${lsofError}); presence lock treated as advisory`,
      degraded: true,
    };
  }
  return { ok: false, pids: [], source: null, error: lsofError, degraded: false };
}
