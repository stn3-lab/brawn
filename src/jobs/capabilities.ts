// Lightweight detection of the external CLIs Brawn can orchestrate.
//
// Probes are cached briefly with single-flight deduplication; version probes
// are best-effort, capped at 5 s per CLI, and isolated per executor.

import { spawn } from "node:child_process";
import * as os from "node:os";

import { getDefaultHostAdapter } from "../adapters";
import type { HostAdapter } from "../adapters/types";
import { resolveStateDir } from "../shared/constants";
import {
  clearWindowsRegistryPathCache,
  executableEnvValue,
  findExecutableInPath,
  isExecutableFile,
  withLiveWindowsPath,
} from "../shared/executable";
import { resolveSpawnCommand, terminateProcessGroup } from "../shared/utils";
import { hasDshTuiProfile, inspectDshReadiness, resolveDshBin } from "./dsh";
import { resolveAgyBin } from "./executors/agy";
import { inspectExecutorAuthReadiness } from "./executors/auth_readiness";
import { EXECUTOR_NAMES, resolveDefaultExecutorSafe, type ExecutorName } from "../shared/settings";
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

type CapabilityCache = Map<string, { at: number; value: EnvironmentCapabilities }>;
type InFlightMap = WeakMap<CapabilityCache, Map<string, Promise<EnvironmentCapabilities>>>;

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const TRANSIENT_NEGATIVE_CACHE_TTL_MS = 2_000;
export const VERSION_PROBE_TIMEOUT_MS = 5_000;
const VERSION_PROBE_KILL_GRACE_MS = 200;
let versionProbeTimeoutMs = VERSION_PROBE_TIMEOUT_MS;

const defaultCache: CapabilityCache = new Map();
const entryTtlMs = new WeakMap<EnvironmentCapabilities, number>();
const inFlightProbes: InFlightMap = new WeakMap();
const singleExecutorCache = new WeakMap<CapabilityCache, CapabilityCache>();
const inFlightSingleProbes: InFlightMap = new WeakMap();

/** Override the `--version` probe timeout in tests (pass `null` to restore default). */
export function setVersionProbeTimeoutMsForTests(ms: number | null): void {
  versionProbeTimeoutMs =
    typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : VERSION_PROBE_TIMEOUT_MS;
}

function homeDirFor(env: Record<string, string | undefined>): string {
  return executableEnvValue(env, "HOME", "USERPROFILE") || os.homedir();
}

/** Find an executable by name using path.delimiter, PATHEXT, and GUI fallbacks. */
export function findExecutable(
  command: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): string | null {
  return findExecutableInPath(command, env, { platform, homeDir: homeDirFor(env) });
}

function resolveExecutorPath(
  name: ExecutorName,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
): string | null {
  if (name === "dsh") return resolveDshBin({ env, platform, homeDir });
  if (name === "agy") return resolveAgyBin(env, platform, { homeDir });
  return findExecutable(name, env, platform);
}

function firstVersionLine(stdout: string, stderr: string): string | null {
  for (const line of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed.slice(0, 200);
  }
  return null;
}

function probeVersion(
  bin: string,
  env: Record<string, string | undefined>,
): Promise<{ ok: boolean; version: string | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (ok: boolean, timedOut = false): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve({ ok, version: firstVersionLine(stdout, stderr), timedOut });
    };
    let child: ReturnType<typeof spawn>;
    try {
      const inv = resolveSpawnCommand(bin, ["--version"], process.platform, env);
      child = spawn(inv.command, inv.args, {
        env: env as NodeJS.ProcessEnv,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32",
        windowsVerbatimArguments: inv.windowsVerbatimArguments,
      });
    } catch {
      resolve({ ok: false, version: null, timedOut: false });
      return;
    }
    timer = setTimeout(() => {
      if (settled) return;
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
      if (stdout.length < 4_000) stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 4_000) stderr += String(chunk);
    });
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
}

function defaultExecutorFor(
  options: CapabilityProbeOptions,
  env: Record<string, string | undefined>,
): ExecutorName {
  const explicit = typeof options.defaultExecutor === "string" ? options.defaultExecutor.trim().toLowerCase() : "";
  if ((EXECUTOR_NAMES as readonly string[]).includes(explicit)) return explicit as ExecutorName;
  return resolveDefaultExecutorSafe(options.pluginRoot, options.stateDir ?? resolveStateDir(env), env);
}

function capabilityStatus(
  name: ExecutorName,
  available: boolean,
  pathValue: string | null,
  version: string | null,
  defaultExecutor: ExecutorName,
  dshTuiAvailable: boolean,
): ExecutorCapability {
  return {
    name,
    available,
    path: pathValue,
    version,
    is_default: name === defaultExecutor,
    native_open_supported: name === "dsh" ? dshTuiAvailable : true,
  };
}

function unavailableStatus(
  name: ExecutorName,
  defaultExecutor: ExecutorName,
  dshTuiAvailable: boolean,
): ExecutorCapability {
  return capabilityStatus(name, false, null, null, defaultExecutor, dshTuiAvailable);
}

function buildCapabilities(
  statuses: ExecutorCapability[],
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
  dshTuiAvailable: boolean,
  hostAdapter: HostAdapter,
): EnvironmentCapabilities {
  const byName = new Map(statuses.map((s) => [s.name, s]));
  return {
    claude: byName.get("claude")?.available === true,
    codex: byName.get("codex")?.available === true,
    dsh: byName.get("dsh")?.available === true,
    agy: byName.get("agy")?.available === true,
    agentapi: hostAdapter.probeNativeWakeBinary?.({ env, platform, homeDir }) === true,
    dsh_tui_available: dshTuiAvailable,
    executors: statuses.map((s) => ({ ...s })),
  };
}

function cacheKey(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
  defaultExecutor: ExecutorName,
  hostAdapterName: string,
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
    executableEnvValue(env, "OPENAI_API_KEY") ? "1" : "0",
    executableEnvValue(env, "OPENAI_BASE_URL") ? "1" : "0",
    executableEnvValue(env, "CODEX_HOME"),
    executableEnvValue(env, "ANTHROPIC_API_KEY") ? "1" : "0",
    executableEnvValue(env, "ANTHROPIC_AUTH_TOKEN") ? "1" : "0",
    executableEnvValue(env, "ANTHROPIC_BASE_URL") ? "1" : "0",
    executableEnvValue(env, "CLAUDE_CONFIG_DIR"),
    executableEnvValue(env, "BRAWN_DISABLE_PATH_FALLBACKS") ? "1" : "0",
  ].join("\u0000");
  return `${platform}\u0000${homeDir}\u0000${pathValue}\u0000${overrides}\u0000${defaultExecutor}\u0000${hostAdapterName}`;
}

function cloneCapabilities(value: EnvironmentCapabilities): EnvironmentCapabilities {
  return { ...value, executors: value.executors?.map((item) => ({ ...item })) };
}

function cachedEntry(
  cache: CapabilityCache,
  key: string,
  options: CapabilityProbeOptions,
): { at: number; value: EnvironmentCapabilities } | null {
  if (options.forceRefresh === true) return null;
  const cached = cache.get(key);
  if (!cached) return null;
  const requestedTtl = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const storedTtl = entryTtlMs.get(cached.value);
  const ttlMs = storedTtl !== undefined ? Math.min(requestedTtl, storedTtl) : requestedTtl;
  const age = (options.now ?? Date.now)() - cached.at;
  return age >= 0 && age < ttlMs ? cached : null;
}

function storeValue(
  cache: CapabilityCache,
  key: string,
  value: EnvironmentCapabilities,
  options: CapabilityProbeOptions,
  ttlOverrideMs?: number,
): void {
  const stored = cloneCapabilities(value);
  if (ttlOverrideMs !== undefined) entryTtlMs.set(stored, ttlOverrideMs);
  cache.set(key, { at: (options.now ?? Date.now)(), value: stored });
}

interface PreparedProbe {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  homeDir: string;
  defaultExecutor: ExecutorName;
  hostAdapter: HostAdapter;
  key: string;
}

function prepareProbe(options: CapabilityProbeOptions): PreparedProbe {
  const rawEnv = options.env ?? (process.env as Record<string, string | undefined>);
  const platform = options.platform ?? process.platform;
  if (options.forceRefresh === true) clearWindowsRegistryPathCache();
  const env = withLiveWindowsPath(rawEnv, {
    platform,
    forceRefresh: options.forceRefresh,
    ttlMs: options.ttlMs,
  });
  const homeDir = options.homeDir ?? homeDirFor(env);
  const defaultExecutor = defaultExecutorFor(options, env);
  const hostAdapter = options.hostAdapter ?? getDefaultHostAdapter(env);
  return {
    env,
    platform,
    homeDir,
    defaultExecutor,
    hostAdapter,
    key: cacheKey(env, platform, homeDir, defaultExecutor, hostAdapter.name),
  };
}

async function withSingleFlight(
  inFlightMap: InFlightMap,
  cache: CapabilityCache,
  key: string,
  forceRefresh: boolean,
  run: () => Promise<EnvironmentCapabilities>,
): Promise<EnvironmentCapabilities> {
  if (!forceRefresh) {
    const pending = inFlightMap.get(cache)?.get(key);
    if (pending) return cloneCapabilities(await pending);
  }
  const probe = run();
  let pendingByKey = inFlightMap.get(cache);
  if (!pendingByKey) {
    pendingByKey = new Map();
    inFlightMap.set(cache, pendingByKey);
  }
  pendingByKey.set(key, probe);
  try {
    return cloneCapabilities(await probe);
  } finally {
    if (pendingByKey.get(key) === probe) {
      pendingByKey.delete(key);
      if (pendingByKey.size === 0) inFlightMap.delete(cache);
    }
  }
}

interface ExecutorProbeOutcome {
  status: ExecutorCapability;
  uncachedTimeout: boolean;
  shortTtl: boolean;
}

async function probeOneExecutor(
  name: ExecutorName,
  view: PreparedProbe,
  dshTuiAvailable: boolean,
  previousByName: ReadonlyMap<string, ExecutorCapability>,
  options: CapabilityProbeOptions,
): Promise<ExecutorProbeOutcome> {
  const { env, platform, homeDir, defaultExecutor } = view;
  const binPath = resolveExecutorPath(name, env, platform, homeDir);
  if (!binPath) {
    return {
      status: unavailableStatus(name, defaultExecutor, dshTuiAvailable),
      uncachedTimeout: false,
      shortTtl: false,
    };
  }
  let probe = await probeVersion(binPath, env);
  if (!probe.ok && probe.timedOut) probe = await probeVersion(binPath, env);

  let available = probe.ok;
  let version = probe.version;
  let uncachedTimeout = false;
  let shortTtl = false;
  if (!available) {
    const previous = previousByName.get(name);
    if (
      probe.timedOut &&
      previous?.available === true &&
      previous.path === binPath &&
      isExecutableFile(binPath, platform)
    ) {
      available = true;
      version = previous.version;
      shortTtl = true;
    } else if (probe.timedOut) {
      uncachedTimeout = true;
    } else {
      shortTtl = true;
    }
  }
  const readiness = !available
    ? null
    : name === "dsh"
      ? inspectDshReadiness({ env, platform, homeDir })
      : await inspectExecutorAuthReadiness(name, {
          binPath,
          env,
          platform,
          homeDir,
          forceRefresh: options.forceRefresh,
          forceProbe: options.forceAuthProbe,
          now: options.now,
          probe: options.authProbe,
        });
  const status: ExecutorCapability = {
    ...capabilityStatus(name, available, binPath, version, defaultExecutor, dshTuiAvailable),
    ...(readiness ? { readiness: readiness.status, readiness_reason: readiness.reason } : {}),
  };
  return { status, uncachedTimeout, shortTtl };
}

function formatProbeState(item: ExecutorCapability): string {
  if (item.available) return item.version ? `ok(${item.version})` : "ok";
  return item.path ? "broken" : "missing";
}

function emitProbeLog(
  options: CapabilityProbeOptions,
  prefix: string,
  defaultExecutor: ExecutorName,
  agentapi: boolean,
  summary: string,
): void {
  if (!options.onProbe) return;
  try {
    options.onProbe(`${prefix}default=${defaultExecutor} agentapi=${agentapi ? "yes" : "no"} ${summary}`);
  } catch {
    // Diagnostic callback failures must never break capability detection.
  }
}

function singleExecutorCacheFor(cache: CapabilityCache): CapabilityCache {
  let single = singleExecutorCache.get(cache);
  if (!single) {
    single = new Map();
    singleExecutorCache.set(cache, single);
  }
  return single;
}

async function runProbeCore(
  options: CapabilityProbeOptions,
  view: PreparedProbe,
  fullCache: CapabilityCache,
  singleName?: ExecutorName,
): Promise<EnvironmentCapabilities> {
  const { env, platform, homeDir, defaultExecutor, key: fullKey } = view;
  const targetCache = singleName ? singleExecutorCacheFor(fullCache) : fullCache;
  const targetKey = singleName ? `${fullKey}\u0000${singleName}` : fullKey;

  const previousByName = new Map<string, ExecutorCapability>();
  for (const item of fullCache.get(fullKey)?.value.executors ?? []) previousByName.set(item.name, item);
  if (singleName) {
    for (const item of targetCache.get(targetKey)?.value.executors ?? []) previousByName.set(item.name, item);
  }

  const dshTuiAvailable = hasDshTuiProfile({ env, platform, homeDir });
  const targetNames: readonly ExecutorName[] = singleName ? [singleName] : EXECUTOR_NAMES;
  const outcomes = await Promise.all(
    targetNames.map((name) => probeOneExecutor(name, view, dshTuiAvailable, previousByName, options)),
  );
  const outcomeByName = new Map(outcomes.map((o) => [o.status.name, o]));
  const statuses = EXECUTOR_NAMES.map(
    (name) => outcomeByName.get(name)?.status ?? unavailableStatus(name, defaultExecutor, dshTuiAvailable),
  );

  const value = buildCapabilities(statuses, env, platform, homeDir, dshTuiAvailable, view.hostAdapter);
  const ttlOverrideMs = outcomes.some((o) => o.uncachedTimeout)
    ? 0
    : outcomes.some((o) => o.shortTtl)
      ? TRANSIENT_NEGATIVE_CACHE_TTL_MS
      : undefined;
  storeValue(targetCache, targetKey, value, options, ttlOverrideMs);
  if (singleName && (ttlOverrideMs !== 0 || options.forceRefresh === true)) {
    // Invalidate older full snapshot so it never shadows a refreshed single-executor result.
    fullCache.delete(fullKey);
  }

  if (singleName) {
    const status = outcomeByName.get(singleName)!.status;
    emitProbeLog(options, `probe single=${singleName} `, defaultExecutor, value.agentapi, `${singleName}=${formatProbeState(status)}`);
  } else {
    const summary = statuses.map((item) => `${item.name}=${formatProbeState(item)}`).join(" ");
    emitProbeLog(options, "probe ", defaultExecutor, value.agentapi, summary);
  }
  return value;
}

/** Pure cache/default synchronous snapshot of environment capabilities (never spawns). */
export function getCachedEnvironmentCapabilities(
  options: CapabilityProbeOptions = {},
): EnvironmentCapabilities {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homeDirFor(env);
  const cache = options.cache ?? defaultCache;
  const defaultExecutor = defaultExecutorFor(options, env);
  const hostAdapter = options.hostAdapter ?? getDefaultHostAdapter(env);
  const cached = cachedEntry(
    cache,
    cacheKey(env, platform, homeDir, defaultExecutor, hostAdapter.name),
    options,
  );
  if (cached) return cloneCapabilities(cached.value);

  const dshTuiAvailable = hasDshTuiProfile({ env, platform, homeDir });
  return {
    claude: false,
    codex: false,
    dsh: false,
    agy: false,
    agentapi: false,
    dsh_tui_available: dshTuiAvailable,
    executors: EXECUTOR_NAMES.map((name) => unavailableStatus(name, defaultExecutor, dshTuiAvailable)),
  };
}

/** Probe all CLI executors concurrently with caching and single-flight dedup. */
export async function probeEnvironmentCapabilities(
  options: CapabilityProbeOptions = {},
): Promise<EnvironmentCapabilities> {
  const cache = options.cache ?? defaultCache;
  const view = prepareProbe(options);
  const cached = cachedEntry(cache, view.key, options);
  if (cached) return cloneCapabilities(cached.value);
  return withSingleFlight(inFlightProbes, cache, view.key, options.forceRefresh === true, () =>
    runProbeCore(options, view, cache),
  );
}

/** Probe one executor without waiting for the other CLIs. */
export async function probeSingleExecutor(
  name: ExecutorName,
  options: CapabilityProbeOptions = {},
): Promise<EnvironmentCapabilities> {
  const cache = options.cache ?? defaultCache;
  const singleCache = singleExecutorCacheFor(cache);
  const view = prepareProbe(options);
  const key = `${view.key}\u0000${name}`;
  const full = cachedEntry(cache, view.key, options);
  const single = cachedEntry(singleCache, key, options);
  if (full !== null && (single === null || full.at >= single.at)) return cloneCapabilities(full.value);
  if (single !== null) return cloneCapabilities(single.value);
  return withSingleFlight(inFlightSingleProbes, cache, key, options.forceRefresh === true, () =>
    runProbeCore(options, view, cache, name),
  );
}

/** Derive a status list from a booleans-only capability object. */
export function executorStatusesFromCapabilities(
  capabilities: Partial<EnvironmentCapabilities> | null | undefined,
  defaultExecutor: string = "dsh",
): ExecutorCapability[] {
  if (Array.isArray(capabilities?.executors)) {
    return capabilities.executors.map((item) => ({ ...item, is_default: item.name === defaultExecutor }));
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
  inFlightProbes.delete(defaultCache);
  singleExecutorCache.delete(defaultCache);
  inFlightSingleProbes.delete(defaultCache);
  clearWindowsRegistryPathCache();
}
