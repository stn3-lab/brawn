// Lightweight detection of the external CLIs Brawn can orchestrate.
//
// The MCP server, Context Monitor, dashboard, and waiter all work without any
// external CLI installed. Dispatch and wake-ups are the only features that
// need `claude`, `codex`, `dsh`, or `agentapi`. Probes are cached briefly, and
// `dsh` is confirmed with `--version` so a stale override cannot look healthy.
//
// The probe exposes a per-executor status list (`executors`) alongside the
// boolean flags. Version probes are best-effort, capped at 5 s per CLI, and a
// missing/broken executable never fails the whole probe.

import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

import { resolveStateDir } from "../shared/constants";
import {
  clearWindowsRegistryPathCache,
  executableEnvValue,
  findExecutableInPath,
  isExecutableFile,
  withLiveWindowsPath,
} from "../shared/executable";
import { resolveSpawnCommand, terminateProcessGroup } from "../shared/utils";
import {
  hasDshTuiProfile,
  inspectDshReadiness,
  resolveDshBin,
} from "./dsh";
import { resolveAgyBin } from "./executors/agy";
import {
  EXECUTOR_NAMES,
  resolveDefaultExecutorSafe,
  type ExecutorName,
} from "../shared/settings";
import type {
  CapabilityProbeOptions,
  EnvironmentCapabilities,
  ExecutorCapability,
  ExecutorReadiness,
  ExecutorReadinessReason,
} from "./capability_types";

export type {
  CapabilityProbeOptions,
  EnvironmentCapabilities,
  ExecutorCapability,
  ExecutorReadiness,
  ExecutorReadinessReason,
};

const DEFAULT_CACHE_TTL_MS = 30_000;
const TRANSIENT_NEGATIVE_CACHE_TTL_MS = 2_000;
export const VERSION_PROBE_TIMEOUT_MS = 5_000;
const VERSION_PROBE_KILL_GRACE_MS = 200;
let versionProbeTimeoutMs = VERSION_PROBE_TIMEOUT_MS;
const defaultCache = new Map<string, { at: number; value: EnvironmentCapabilities }>();
const entryTtlMs = new WeakMap<EnvironmentCapabilities, number>();

/** Override the `--version` probe timeout in tests (pass `null` to restore default). */
export function setVersionProbeTimeoutMsForTests(ms: number | null): void {
  versionProbeTimeoutMs =
    typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : VERSION_PROBE_TIMEOUT_MS;
}

function homeDirFor(env: Record<string, string | undefined>, _platform: NodeJS.Platform): string {
  return executableEnvValue(env, "HOME", "USERPROFILE") || os.homedir();
}

/** Find an executable by name using path.delimiter, PATHEXT, and GUI fallbacks. */
export function findExecutable(
  command: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const homeDir = homeDirFor(env, platform);
  return findExecutableInPath(command, env, { platform, homeDir });
}

function hasAgentapi(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
): boolean {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const bundled = pathApi.join(homeDir, ".gemini", "antigravity", "bin");
  for (const name of ["agentapi", "agentapi.exe", "agentapi.cmd"]) {
    if (isExecutableFile(pathApi.join(bundled, name), platform)) {
      return true;
    }
  }
  return findExecutable("agentapi", env, platform) !== null;
}

function resolveExecutorPath(
  name: ExecutorName,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
): string | null {
  if (name === "dsh") {
    return resolveDshBin({ env, platform, homeDir });
  }
  if (name === "agy") {
    return resolveAgyBin(env, platform, { homeDir });
  }
  return findExecutable(name, env, platform);
}

function firstVersionLine(stdout: string, stderr: string): string | null {
  for (const line of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed.slice(0, 200);
    }
  }
  return null;
}

interface VersionProbeResult {
  ok: boolean;
  version: string | null;
  timedOut: boolean;
}

function probeVersion(
  bin: string,
  env: Record<string, string | undefined>,
): Promise<VersionProbeResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (ok: boolean, timedOut = false): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve({ ok, version: firstVersionLine(stdout, stderr), timedOut });
    };
    let child;
    try {
      const invocation = resolveSpawnCommand(bin, ["--version"], process.platform, env);
      child = spawn(invocation.command, invocation.args, {
        env: env as NodeJS.ProcessEnv,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32",
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });
    } catch {
      resolve({ ok: false, version: null, timedOut: false });
      return;
    }
    timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      timer = null;
      const done = (): void => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({ ok: false, version: firstVersionLine(stdout, stderr), timedOut: true });
      };
      if (child.pid) {
        void terminateProcessGroup(child.pid, VERSION_PROBE_KILL_GRACE_MS).then(done, done);
      } else {
        done();
      }
    }, versionProbeTimeoutMs);
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < 4_000) {
        stdout += String(chunk);
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 4_000) {
        stderr += String(chunk);
      }
    });
    child.on("error", () => finish(false, false));
    child.on("close", (code) => finish(code === 0, false));
  });
}

function executorSpecs(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
): Array<{ name: ExecutorName; path: string | null }> {
  return EXECUTOR_NAMES.map((name) => ({
    name,
    path: resolveExecutorPath(name, env, platform, homeDir),
  }));
}

function defaultExecutorFor(
  options: CapabilityProbeOptions,
  env: Record<string, string | undefined>,
): ExecutorName {
  const explicit =
    typeof options.defaultExecutor === "string"
      ? options.defaultExecutor.trim().toLowerCase()
      : "";
  if ((EXECUTOR_NAMES as readonly string[]).includes(explicit)) {
    return explicit as ExecutorName;
  }
  return resolveDefaultExecutorSafe(
    options.pluginRoot,
    options.stateDir ?? resolveStateDir(env),
    env,
  );
}

function buildCapabilities(
  statuses: ExecutorCapability[],
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
  dshTuiAvailable: boolean,
): EnvironmentCapabilities {
  const byName = new Map(statuses.map((status) => [status.name, status]));
  return {
    claude: byName.get("claude")?.available === true,
    codex: byName.get("codex")?.available === true,
    dsh: byName.get("dsh")?.available === true,
    agy: byName.get("agy")?.available === true,
    agentapi: hasAgentapi(env, platform, homeDir),
    dsh_tui_available: dshTuiAvailable,
    executors: statuses.map((status) => ({ ...status })),
  };
}

function cacheKey(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
  defaultExecutor: ExecutorName,
): string {
  const pathValue = executableEnvValue(env, "PATH", "Path", "path");
  const overrides = [
    executableEnvValue(env, "BRAWN_DSH_BIN"),
    executableEnvValue(env, "DSH_BIN"),
    executableEnvValue(env, "BRAWN_AGY_BIN"),
    executableEnvValue(env, "BRAWN_DSH_PATCH"),
    executableEnvValue(env, "BRAWN_DSH_PROFILE"),
    executableEnvValue(env, "DSH_HOME"),
    executableEnvValue(env, "DEEPSEEK_API_KEY") ? "1" : "0",
  ].join("\u0000");
  return `${platform}\u0000${homeDir}\u0000${pathValue}\u0000${overrides}\u0000${defaultExecutor}`;
}

function cachedValue(
  cache: Map<string, { at: number; value: EnvironmentCapabilities }>,
  key: string,
  options: CapabilityProbeOptions,
): EnvironmentCapabilities | null {
  if (options.forceRefresh === true) {
    return null;
  }
  const requestedTtlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const at = now();
  const cached = cache.get(key);
  if (!cached) {
    return null;
  }
  const storedTtlMs = entryTtlMs.get(cached.value);
  const ttlMs = storedTtlMs !== undefined ? Math.min(requestedTtlMs, storedTtlMs) : requestedTtlMs;
  if (at - cached.at >= 0 && at - cached.at < ttlMs) {
    return cloneCapabilities(cached.value);
  }
  return null;
}

function cloneCapabilities(value: EnvironmentCapabilities): EnvironmentCapabilities {
  return {
    ...value,
    executors: value.executors?.map((item) => ({ ...item })),
  };
}

function storeValue(
  cache: Map<string, { at: number; value: EnvironmentCapabilities }>,
  key: string,
  value: EnvironmentCapabilities,
  options: CapabilityProbeOptions,
  ttlOverrideMs?: number,
): void {
  const now = options.now ?? (() => Date.now());
  const stored = cloneCapabilities(value);
  if (ttlOverrideMs !== undefined) {
    entryTtlMs.set(stored, ttlOverrideMs);
  }
  cache.set(key, { at: now(), value: stored });
}

/**
 * Pure cache/default synchronous snapshot of environment capabilities.
 *
 * Never spawns any subprocess. Returns the cached value when warm, or a clean
 * default empty capabilities object for synchronous unit-test callers that did
 * not pass pre-probed capabilities.
 */
export function getCachedEnvironmentCapabilities(
  options: CapabilityProbeOptions = {},
): EnvironmentCapabilities {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homeDirFor(env, platform);
  const cache = options.cache ?? defaultCache;
  const defaultExecutor = defaultExecutorFor(options, env);
  const key = cacheKey(env, platform, homeDir, defaultExecutor);
  const cached = cachedValue(cache, key, options);
  if (cached) {
    return cached;
  }
  const dshTuiAvailable = hasDshTuiProfile({ env, platform, homeDir });
  return {
    claude: false,
    codex: false,
    dsh: false,
    agy: false,
    agentapi: false,
    dsh_tui_available: dshTuiAvailable,
    executors: EXECUTOR_NAMES.map((name) => ({
      name,
      available: false,
      path: null,
      version: null,
      is_default: name === defaultExecutor,
      native_open_supported: name === "dsh" ? dshTuiAvailable : true,
    })),
  };
}

/**
 * Probe all CLI executors concurrently with `Promise.all`.
 *
 * Results are cached for a short window because the dashboard and cockpit poll
 * this on every refresh. Each child is bounded to ~5 s and failures are
 * isolated per executor.
 */
export async function probeEnvironmentCapabilities(
  options: CapabilityProbeOptions = {},
): Promise<EnvironmentCapabilities> {
  const rawEnv = options.env ?? (process.env as Record<string, string | undefined>);
  const platform = options.platform ?? process.platform;
  if (options.forceRefresh === true) {
    clearWindowsRegistryPathCache();
  }
  const env = withLiveWindowsPath(rawEnv, {
    platform,
    forceRefresh: options.forceRefresh,
    ttlMs: options.ttlMs,
  });
  const homeDir = options.homeDir ?? homeDirFor(env, platform);
  const cache = options.cache ?? defaultCache;
  const defaultExecutor = defaultExecutorFor(options, env);
  const key = cacheKey(env, platform, homeDir, defaultExecutor);
  const cached = cachedValue(cache, key, options);
  if (cached) {
    return cached;
  }
  const previousEntry = cache.get(key);
  const previousByName = new Map(
    (previousEntry?.value.executors ?? []).map((item) => [item.name, item]),
  );
  let hasUncachedTimeout = false;
  let hasShortTtlResult = false;
  const dshTuiAvailable = hasDshTuiProfile({ env, platform, homeDir });
  const statuses = await Promise.all(
    executorSpecs(env, platform, homeDir).map(async (spec) => {
      const nativeOpenSupported = spec.name === "dsh" ? dshTuiAvailable : true;
      if (!spec.path) {
        return {
          name: spec.name,
          available: false,
          path: null,
          version: null,
          is_default: spec.name === defaultExecutor,
          native_open_supported: nativeOpenSupported,
        } satisfies ExecutorCapability;
      }
      // A file that exists but cannot answer `--version` is a broken/stale
      // shim, not a usable executor: marking it available would prevent the
      // smart default from falling through to a working CLI.
      let probe = await probeVersion(spec.path, env);
      if (!probe.ok && probe.timedOut) {
        probe = await probeVersion(spec.path, env);
      }
      let available = probe.ok;
      let version = probe.version;
      if (!available) {
        const previous = previousByName.get(spec.name);
        if (
          probe.timedOut &&
          previous?.available === true &&
          previous.path === spec.path &&
          isExecutableFile(spec.path, platform)
        ) {
          // Binary still exists on disk and was previously confirmed healthy;
          // retain last-known-good across transient timeouts and re-verify soon.
          available = true;
          version = previous.version;
          hasShortTtlResult = true;
        } else if (probe.timedOut) {
          // Do not poison the 30 s cache with a transient timeout failure.
          hasUncachedTimeout = true;
        } else {
          // Binary exists on disk but exited non-zero; use a short negative TTL
          // so transient startup failures recover quickly.
          hasShortTtlResult = true;
        }
      }
      const readiness =
        spec.name === "dsh" && available
          ? inspectDshReadiness({ env, platform, homeDir })
          : null;
      return {
        name: spec.name,
        available,
        path: spec.path,
        version,
        is_default: spec.name === defaultExecutor,
        ...(readiness
          ? {
              readiness: readiness.status,
              readiness_reason: readiness.reason,
            }
          : {}),
        native_open_supported: nativeOpenSupported,
      } satisfies ExecutorCapability;
    }),
  );
  const value = buildCapabilities(statuses, env, platform, homeDir, dshTuiAvailable);
  const ttlOverrideMs = hasUncachedTimeout
    ? 0
    : hasShortTtlResult
      ? TRANSIENT_NEGATIVE_CACHE_TTL_MS
      : undefined;
  storeValue(cache, key, value, options, ttlOverrideMs);
  if (options.onProbe) {
    try {
      const summary = statuses
        .map((item) => {
          const state = item.available
            ? item.version
              ? `ok(${item.version})`
              : "ok"
            : item.path
              ? "broken"
              : "missing";
          return `${item.name}=${state}`;
        })
        .join(" ");
      options.onProbe(
        `probe default=${defaultExecutor} agentapi=${value.agentapi ? "yes" : "no"} ${summary}`,
      );
    } catch {
      // Diagnostic callback failures must never break capability detection.
    }
  }
  return cloneCapabilities(value);
}

/** Derive a status list from a booleans-only capability object. */
export function executorStatusesFromCapabilities(
  capabilities: Partial<EnvironmentCapabilities> | null | undefined,
  defaultExecutor: string = "dsh",
): ExecutorCapability[] {
  if (Array.isArray(capabilities?.executors)) {
    return capabilities!.executors!.map((item) => ({
      ...item,
      is_default: item.name === defaultExecutor,
    }));
  }
  const fallback = (capabilities ?? {}) as Partial<Record<ExecutorName, unknown>>;
  return EXECUTOR_NAMES.map((name) => ({
    name,
    available: fallback[name] === true,
    path: null,
    version: null,
    is_default: name === defaultExecutor,
  }));
}

/** Clear the process-wide probe cache (used by tests and environment reloads). */
export function clearCapabilityCache(): void {
  defaultCache.clear();
  clearWindowsRegistryPathCache();
}
