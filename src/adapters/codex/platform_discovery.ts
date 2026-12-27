// Cross-platform Codex host environment detection, path resolution, and CLI binary probing.

import * as os from "node:os";
import * as path from "node:path";

import { findExecutableInPath, isExecutableFile } from "../../shared/executable";
import { asString } from "../../shared/utils";
import {
  hasAntigravityEnv,
  resolveDiscoveryPlatform,
  type DiscoveryPlatform,
} from "../agy/platform_discovery";

export const CODEX_ENV_KEYS = [
  "CODEX_THREAD_ID",
  "CODEX_CLI_PATH",
  "CODEX_APP_RUNTIME_CLI_PATH",
  "CODEX_MCP_PARENT_BINDING_ID",
  "CODEX_HOME",
] as const;

/** Bundled Codex CLI location inside ChatGPT Desktop on macOS. */
export const MACOS_CHATGPT_CODEX_CLI_PATH =
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";

export interface CodexPathOptions {
  platform?: NodeJS.Platform | string;
  homeDir?: string;
  homedir?: string;
  env?: Record<string, string | undefined>;
}

export interface ProbeCodexBinaryOptions extends CodexPathOptions {
  /** Disable GUI/user PATH fallback directories (isolated tests). */
  fallbacks?: boolean;
  /** Injectable executable check for deterministic cross-platform tests. */
  isExecutable?: (filePath: string) => boolean;
}

function joinForPlatform(platform: DiscoveryPlatform, ...parts: string[]): string {
  const adapter = platform === "win32" ? path.win32 : path.posix;
  return adapter.join(...parts);
}

function homeFor(options: CodexPathOptions): string {
  return asString(options.homeDir) || asString(options.homedir) || os.homedir();
}

function expandHomeForPlatform(
  target: string,
  home: string,
  platform: DiscoveryPlatform,
): string {
  if (target === "~") return home;
  if (target.startsWith("~/") || target.startsWith("~\\")) {
    return joinForPlatform(platform, home, target.slice(2));
  }
  return target;
}

/**
 * True when Codex host environment variables are populated and Antigravity
 * host environment variables are not active.
 */
export function hasCodexEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (hasAntigravityEnv(env)) return false;
  return CODEX_ENV_KEYS.some((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim() !== "";
  });
}

/** Resolve Codex's per-user home directory (`CODEX_HOME` or `~/.codex`). */
export function resolveCodexHome(options: CodexPathOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = resolveDiscoveryPlatform(options.platform);
  const home = homeFor(options);
  const configured = asString(env.CODEX_HOME);
  if (configured) {
    return expandHomeForPlatform(configured, home, platform);
  }
  return joinForPlatform(platform, home, ".codex");
}

/** Resolve Codex's plugins directory (`<codexHome>/plugins`). */
export function resolveCodexPluginsDir(options: CodexPathOptions = {}): string {
  const platform = resolveDiscoveryPlatform(options.platform);
  return joinForPlatform(platform, resolveCodexHome(options), "plugins");
}

/** Resolve Codex startup thread id from `CODEX_THREAD_ID`, or null. */
export function resolveCodexThreadId(
  env: Record<string, string | undefined> = process.env,
): string | null {
  return asString(env.CODEX_THREAD_ID) || null;
}

/**
 * Probe for an executable `codex` CLI binary:
 * 1. Explicit `CODEX_CLI_PATH` / `CODEX_APP_RUNTIME_CLI_PATH`
 * 2. `codex` on PATH (and platform fallback dirs)
 * 3. Bundled ChatGPT.app Codex CLI on macOS
 */
export function probeCodexBinary(options: ProbeCodexBinaryOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = resolveDiscoveryPlatform(options.platform);
  const home = homeFor(options);
  const probe =
    options.isExecutable ??
    ((candidate: string) => isExecutableFile(candidate, platform));

  for (const key of ["CODEX_CLI_PATH", "CODEX_APP_RUNTIME_CLI_PATH"] as const) {
    const raw = asString(env[key]);
    if (!raw) continue;
    const candidate = expandHomeForPlatform(raw, home, platform);
    if (probe(candidate)) return candidate;
  }

  const inPath = findExecutableInPath("codex", env, {
    platform,
    homeDir: home,
    fallbacks: options.fallbacks,
    probe,
  });
  if (inPath) return inPath;

  if (platform === "darwin" && probe(MACOS_CHATGPT_CODEX_CLI_PATH)) {
    return MACOS_CHATGPT_CODEX_CLI_PATH;
  }

  return null;
}
