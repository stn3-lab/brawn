// Daemon discovery metadata, singleton acquisition, and client-side launch.

import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { getBackendBuildInfo } from "../shared/build_info";
import { PLUGIN_ROOT, SERVER_VERSION } from "../shared/constants";
import { applyPrivateDirMode, applyPrivateFileMode, atomicWriteJson, isPidAlive } from "../shared/utils";
import type { DaemonMetadata, DaemonMode } from "./types";

export { isPidAlive };

export const DAEMON_META_FILE = "daemon.json";
export const DAEMON_LOCK_FILE = "daemon.lock";
export const DAEMON_ENTRY_ENV = "BRAWN_DAEMON_ENTRY";
export const DAEMON_DATA_DIR_ENV = "BRAWN_DAEMON_DATA_DIR";
export const DAEMON_TOKEN_ENV = "BRAWN_DAEMON_TOKEN";
export const DAEMON_MODE_ENV = "BRAWN_DAEMON_MODE";

export type LifecycleFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface AcquireSingletonOptions {
  dataDir: string;
  mode: DaemonMode;
  version?: string;
  buildId?: string;
  hostAdapter?: string;
  fetchImpl?: LifecycleFetch;
  isPidAlive?: (pid: number) => boolean;
  handoffTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface AcquireSingletonResult {
  acquired: boolean;
  alreadyRunning?: boolean;
  handoffDeferred?: boolean;
  meta?: DaemonMetadata;
  existingMeta?: DaemonMetadata;
  staleCleaned?: boolean;
}

export interface EnsureDaemonOptions {
  dataDir: string;
  mode?: DaemonMode;
  env?: Record<string, string | undefined>;
  token?: string;
  daemonEntry?: string;
  expectedBuildId?: string;
  startupTimeoutMs?: number;
  handoffTimeoutMs?: number;
  pollIntervalMs?: number;
  spawnImpl?: typeof spawn;
  fetchImpl?: LifecycleFetch;
  isPidAlive?: (pid: number) => boolean;
}

export function daemonMetaPath(dataDir: string): string {
  return path.join(dataDir, DAEMON_META_FILE);
}

export function daemonLockPath(dataDir: string): string {
  return path.join(dataDir, DAEMON_LOCK_FILE);
}

export function createDaemonToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

function positiveInteger(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function metadataFrom(value: unknown): DaemonMetadata | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const pid = positiveInteger(raw.pid);
  const port = positiveInteger(raw.port);
  const token = typeof raw.token === "string" ? raw.token : "";
  const mode = raw.mode === "sidecar" || raw.mode === "standalone" ? raw.mode : null;
  const version = typeof raw.version === "string" ? raw.version : "";
  const startedAt = typeof raw.started_at === "string" ? raw.started_at : "";
  const hostAdapter =
    typeof raw.host_adapter === "string" ? raw.host_adapter : "generic";
  const buildId = typeof raw.build_id === "string" ? raw.build_id.trim() : "";
  if (pid === null || port === null || !token || mode === null) return null;
  return {
    pid,
    port,
    token,
    mode,
    version,
    started_at: startedAt,
    host_adapter: hostAdapter,
    ...(buildId ? { build_id: buildId } : {}),
  };
}

/** Atomic, owner-only discovery file write. */
export function writeDaemonMetadata(
  dataDir: string,
  meta: DaemonMetadata,
): void {
  atomicWriteJson(daemonMetaPath(dataDir), meta);
}

export function readDaemonMetadata(dataDir: string): DaemonMetadata | null {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(daemonMetaPath(dataDir), "utf8"),
    );
    return metadataFrom(parsed);
  } catch {
    return null;
  }
}

/** Remove discovery metadata, optionally only when it still belongs to `pid`. */
export function removeDaemonMetadata(dataDir: string, pid?: number): boolean {
  const current = readDaemonMetadata(dataDir);
  if (pid !== undefined && current !== null && current.pid !== pid) {
    return false;
  }
  try {
    fs.rmSync(daemonMetaPath(dataDir), { force: true });
    return true;
  } catch {
    return false;
  }
}

function readLockPid(dataDir: string): number | null {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(daemonLockPath(dataDir), "utf8"),
    );
    if (typeof parsed !== "object" || parsed === null) return null;
    return positiveInteger((parsed as Record<string, unknown>).pid);
  } catch {
    return null;
  }
}

const MAX_LOCK_ATTEMPTS = 5;

/** Take the advisory lock file; stale owners are replaced exclusively. */
export function acquireDaemonLock(
  dataDir: string,
  pid = process.pid,
  alive: (candidatePid: number) => boolean = isPidAlive,
): boolean {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  applyPrivateDirMode(dataDir);
  const target = daemonLockPath(dataDir);
  const payload = `${JSON.stringify({ pid, at: Date.now() })}\n`;

  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt += 1) {
    try {
      fs.writeFileSync(target, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
      applyPrivateFileMode(target);
      return readLockPid(dataDir) === pid;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        return false;
      }
      const owner = readLockPid(dataDir);
      if (owner === pid) {
        return true;
      }
      if (owner !== null && alive(owner)) {
        return false;
      }
      // Serialize stale-lock unlinking via an exclusive reclaim guard so two
      // contenders seeing the same stale lock cannot unlink each other's
      // newly created lock.
      const guardPath = `${target}.reclaim`;
      let guardAcquired = false;
      try {
        fs.writeFileSync(guardPath, `${pid}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
        guardAcquired = true;
        const currentOwner = readLockPid(dataDir);
        if (currentOwner === pid) {
          return true;
        }
        if (currentOwner !== null && alive(currentOwner)) {
          return false;
        }
        try {
          fs.unlinkSync(target);
        } catch (unlinkErr) {
          if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
            return false;
          }
        }
      } catch (guardErr) {
        if ((guardErr as NodeJS.ErrnoException)?.code !== "EEXIST") {
          return false;
        }
        try {
          const guardPid = positiveInteger(fs.readFileSync(guardPath, "utf8").trim());
          if (guardPid === null || !alive(guardPid)) {
            fs.unlinkSync(guardPath);
          }
        } catch {
          // Guard vanished; retry the outer loop.
        }
      } finally {
        if (guardAcquired) {
          try {
            fs.unlinkSync(guardPath);
          } catch {
            // ignore
          }
        }
      }
    }
  }
  return false;
}

export function releaseDaemonLock(dataDir: string, pid = process.pid): void {
  const owner = readLockPid(dataDir);
  if (owner !== null && owner !== pid) return;
  try {
    fs.rmSync(daemonLockPath(dataDir), { force: true });
  } catch {
    // Lock cleanup is best effort.
  }
}

function defaultFetch(): LifecycleFetch {
  return fetch as unknown as LifecycleFetch;
}

/** Probe `/api/health`; false on refusal, timeout, or malformed payload. */
export async function probeDaemonHealth(
  meta: DaemonMetadata,
  timeoutMs = 1_000,
  fetchImpl: LifecycleFetch = defaultFetch(),
): Promise<boolean> {
  try {
    const signal =
      typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(Math.max(1, timeoutMs))
        : undefined;
    const response = await fetchImpl(
      `http://127.0.0.1:${meta.port}/api/health`,
      { method: "GET", signal },
    );
    if (!response.ok) return false;
    const payload: unknown = await response.json();
    return (
      typeof payload === "object" &&
      payload !== null &&
      (payload as Record<string, unknown>).ok === true
    );
  } catch {
    return false;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, Math.max(1, ms));
    timer.unref?.();
  });
}

interface ShutdownAttempt {
  status: number;
  ok: boolean;
}

async function requestGracefulShutdown(
  meta: DaemonMetadata,
  fetchImpl: LifecycleFetch,
): Promise<ShutdownAttempt | null> {
  try {
    const signal =
      typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(1_500)
        : undefined;
    const response = await fetchImpl(
      `http://127.0.0.1:${meta.port}/api/daemon/shutdown`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${meta.token}`,
        },
        body: JSON.stringify({ force: false, drain_when_idle: true }),
        signal,
      },
    );
    return { status: response.status, ok: response.ok };
  } catch {
    return null;
  }
}

export interface StaleCleanupResult {
  removedMeta: boolean;
  removedLock: boolean;
}

/**
 * Remove discovery artifacts only when their owner is provably dead.
 * A live PID always wins, even when its health probe is briefly unavailable.
 */
export function cleanStaleDaemonState(
  dataDir: string,
  alive: (pid: number) => boolean = isPidAlive,
): StaleCleanupResult {
  const result: StaleCleanupResult = { removedMeta: false, removedLock: false };
  const meta = readDaemonMetadata(dataDir);
  if (meta === null || !alive(meta.pid)) {
    try {
      fs.rmSync(daemonMetaPath(dataDir), { force: true });
      result.removedMeta = true;
    } catch {
      // Metadata cleanup is best effort.
    }
  }
  const lockPid = readLockPid(dataDir);
  if (lockPid === null || !alive(lockPid)) {
    try {
      fs.rmSync(daemonLockPath(dataDir), { force: true });
      result.removedLock = true;
    } catch {
      // Lock cleanup is best effort.
    }
  }
  return result;
}

async function waitForSingletonRelease(
  dataDir: string,
  previousPid: number,
  alive: (pid: number) => boolean,
  deadline: number,
  pollIntervalMs: number,
): Promise<boolean> {
  while (Date.now() < deadline) {
    const meta = readDaemonMetadata(dataDir);
    const lockPid = readLockPid(dataDir);
    if (!alive(previousPid)) return true;
    if (meta === null && lockPid === null) return true;
    await sleep(pollIntervalMs);
  }
  return false;
}

function parseSemverPrefix(value: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:$|[+-])/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(
  a: [number, number, number],
  b: [number, number, number],
): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]! ? 1 : -1;
  }
  return 0;
}

function parseBuildIdEpoch(value: string): number | null {
  const match = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\+[^+\s.]+\.(\d+)$/.exec(
    value.trim(),
  );
  if (!match) return null;
  const epoch = Number(match[1]);
  return Number.isSafeInteger(epoch) ? epoch : null;
}

function isBuildIdStrictlyNewer(candidate: string, current: string): boolean {
  const cand = candidate.trim();
  const curr = current.trim();
  if (!cand || !curr) return false;
  if (cand === curr) return false;

  const candSemver = parseSemverPrefix(cand);
  const currSemver = parseSemverPrefix(curr);
  if (candSemver !== null && currSemver !== null) {
    const cmp = compareSemver(candSemver, currSemver);
    if (cmp > 0) return true;
    if (cmp < 0) return false;
  }

  const candEpoch = parseBuildIdEpoch(cand);
  const currEpoch = parseBuildIdEpoch(curr);
  if (candEpoch !== null && currEpoch !== null) {
    return candEpoch > currEpoch;
  }
  if (candEpoch === null) {
    return true;
  }
  return false;
}

function isDaemonEntryNewerThanStartedAt(
  daemonEntryPath: string,
  startedAt: string,
): boolean {
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) return false;
  try {
    return fs.statSync(daemonEntryPath).mtimeMs > startedMs + 1_000;
  } catch {
    return false;
  }
}

function isSemverDowngrade(
  existing: DaemonMetadata,
  expectedBuildId?: string,
): boolean {
  const candidate = typeof expectedBuildId === "string" ? expectedBuildId.trim() : "";
  if (!candidate) return false;
  const current =
    (typeof existing.build_id === "string" ? existing.build_id.trim() : "") ||
    (typeof existing.version === "string" ? existing.version.trim() : "");
  if (!current) return false;
  const candSemver = parseSemverPrefix(candidate);
  const currSemver = parseSemverPrefix(current);
  return candSemver !== null && currSemver !== null && compareSemver(candSemver, currSemver) < 0;
}

/**
 * Strictly monotonic check for whether a live healthy Daemon should be asked
 * to hand off to a newer bundle. Never downgrades or loops against a newer Daemon.
 */
export function shouldUpgradeRunningDaemon(
  existing: DaemonMetadata,
  expectedBuildId?: string,
  daemonEntryPath?: string,
): boolean {
  const candidate = typeof expectedBuildId === "string" ? expectedBuildId.trim() : "";
  const current = typeof existing.build_id === "string" ? existing.build_id.trim() : "";

  if (isSemverDowngrade(existing, candidate)) {
    return false;
  }

  if (candidate && isBuildIdStrictlyNewer(candidate, current)) {
    return true;
  }

  if (daemonEntryPath && !(candidate && current && candidate === current)) {
    if (isDaemonEntryNewerThanStartedAt(daemonEntryPath, existing.started_at)) {
      return true;
    }
  }

  return false;
}

async function performGracefulHandoff(
  dataDir: string,
  existing: DaemonMetadata,
  fetchImpl: LifecycleFetch,
  alive: (pid: number) => boolean,
  handoffTimeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  const shutdown = await requestGracefulShutdown(existing, fetchImpl);
  if (shutdown === null || !shutdown.ok) {
    return false;
  }
  const deadline = Date.now() + Math.max(1, handoffTimeoutMs);
  let stopped = false;
  while (Date.now() < deadline) {
    if (await probeDaemonHealth(existing, 300, fetchImpl)) {
      await sleep(pollIntervalMs);
      continue;
    }
    stopped = true;
    break;
  }
  if (!stopped) {
    return false;
  }
  const released = await waitForSingletonRelease(
    dataDir,
    existing.pid,
    alive,
    Date.now() + Math.max(1, handoffTimeoutMs),
    pollIntervalMs,
  );
  if (!released) {
    removeDaemonMetadata(dataDir, existing.pid);
    releaseDaemonLock(dataDir, existing.pid);
  }
  return true;
}

/**
 * Decide whether this process may bind the Daemon.
 *
 * Standalone never disturbs a live Daemon unless upgrading to a strictly newer
 * build. Sidecar asks a live standalone Daemon (or older build) to hand off,
 * and defers instead when it still has active jobs.
 */
export async function acquireSingletonDaemon(
  options: AcquireSingletonOptions,
): Promise<AcquireSingletonResult> {
  const {
    dataDir,
    mode,
    fetchImpl = defaultFetch(),
    isPidAlive: alive = isPidAlive,
    pollIntervalMs = 100,
    handoffTimeoutMs = 3_000,
  } = options;
  const effectiveBuildId =
    options.buildId !== undefined ? options.buildId.trim() : getBackendBuildInfo().build_id;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const existing = readDaemonMetadata(dataDir);
  if (existing !== null) {
    const live = alive(existing.pid);
    if (live && (await probeDaemonHealth(existing, 1_000, fetchImpl))) {
      const sidecarTakesOverStandalone = mode === "sidecar" && existing.mode === "standalone";
      const buildUpgrade = shouldUpgradeRunningDaemon(existing, effectiveBuildId);
      if (!sidecarTakesOverStandalone && !buildUpgrade) {
        return { acquired: false, alreadyRunning: true, meta: existing };
      }
      const handedOff = await performGracefulHandoff(
        dataDir,
        existing,
        fetchImpl,
        alive,
        handoffTimeoutMs,
        pollIntervalMs,
      );
      if (!handedOff) {
        return {
          acquired: false,
          handoffDeferred: true,
          existingMeta: existing,
          meta: existing,
        };
      }
    }
    cleanStaleDaemonState(dataDir, alive);
  }

  if (!acquireDaemonLock(dataDir, process.pid, alive)) {
    const owner = readDaemonMetadata(dataDir);
    if (owner !== null) {
      return { acquired: false, alreadyRunning: true, meta: owner };
    }
    return {
      acquired: false,
      handoffDeferred: true,
    };
  }
  return { acquired: true, staleCleaned: existing !== null };
}

function defaultDaemonEntry(): string {
  return path.join(PLUGIN_ROOT, "dist", "daemon.mjs");
}

/**
 * Ensure a Daemon is reachable, launching `dist/daemon.mjs` when necessary.
 * Used by the MCP bridge and by gain verification.
 */
export async function ensureDaemonRunning(
  options: EnsureDaemonOptions,
): Promise<DaemonMetadata> {
  const {
    dataDir,
    mode = "standalone",
    env = process.env,
    startupTimeoutMs = 8_000,
    handoffTimeoutMs = 3_000,
    pollIntervalMs = 100,
    spawnImpl = spawn,
    fetchImpl = defaultFetch(),
    isPidAlive: alive = isPidAlive,
  } = options;
  const entry = options.daemonEntry ?? env[DAEMON_ENTRY_ENV] ?? defaultDaemonEntry();
  const explicitExpectedBuildId =
    options.expectedBuildId !== undefined ? options.expectedBuildId.trim() : undefined;
  const expectedBuildId = explicitExpectedBuildId ?? getBackendBuildInfo().build_id;
  const existing = readDaemonMetadata(dataDir);
  if (existing !== null && alive(existing.pid)) {
    const deadline = Date.now() + Math.max(1, startupTimeoutMs);
    let healthy = false;
    while (Date.now() < deadline) {
      if (await probeDaemonHealth(existing, 1_000, fetchImpl)) {
        healthy = true;
        break;
      }
      await sleep(pollIntervalMs);
    }
    if (!healthy) {
      throw new Error(
        `daemon pid ${existing.pid} is live but did not become healthy within ` +
          `${startupTimeoutMs}ms; refusing to replace a live process`,
      );
    }
    const needsUpgrade =
      !isSemverDowngrade(existing, expectedBuildId) &&
      (shouldUpgradeRunningDaemon(existing, expectedBuildId, entry) ||
        (explicitExpectedBuildId === undefined &&
          isDaemonEntryNewerThanStartedAt(entry, existing.started_at)));
    if (!needsUpgrade) {
      return existing;
    }
    const handedOff = await performGracefulHandoff(
      dataDir,
      existing,
      fetchImpl,
      alive,
      handoffTimeoutMs,
      pollIntervalMs,
    );
    if (!handedOff) {
      return existing;
    }
  }
  cleanStaleDaemonState(dataDir, alive);

  const token = options.token ?? createDaemonToken();
  const spawnEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...env,
    [DAEMON_DATA_DIR_ENV]: dataDir,
    [DAEMON_TOKEN_ENV]: token,
    [DAEMON_MODE_ENV]: mode,
  };
  if (spawnEnv.BRAWN_ALLOW_NODE_OPTIONS !== "1") {
    for (const key of Object.keys(spawnEnv)) {
      if (key.toUpperCase() === "NODE_OPTIONS") {
        delete spawnEnv[key];
      }
    }
  }
  const child: ChildProcess = spawnImpl(process.execPath, [entry], {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: spawnEnv,
  });
  let spawnError: Error | null = null;
  let stderrSnippet = "";
  const appendStderr = (chunk: unknown): void => {
    stderrSnippet = `${stderrSnippet}${String(chunk)}`.slice(-4_096);
  };
  child.stderr?.setEncoding?.("utf8");
  child.stderr?.on?.("data", appendStderr);
  child.on?.("error", (error: Error) => {
    spawnError = error;
  });
  child.unref?.();

  const disposePipes = (): void => {
    child.stderr?.removeListener?.("data", appendStderr);
    child.stderr?.destroy?.();
    child.stdout?.destroy?.();
  };
  const diagnostics = (): string => {
    const detail = stderrSnippet.trim();
    return detail ? `: ${detail}` : "";
  };

  const spawnFailure = (): Error | null => spawnError;
  const deadline = Date.now() + Math.max(1, startupTimeoutMs);
  while (Date.now() < deadline) {
    const failure = spawnFailure();
    if (failure !== null) {
      disposePipes();
      throw new Error(`failed to spawn daemon ${entry}: ${failure.message}${diagnostics()}`);
    }
    if (child.exitCode !== null && child.exitCode !== 0) {
      disposePipes();
      throw new Error(`daemon exited with code ${child.exitCode}${diagnostics()}`);
    }
    if (child.signalCode) {
      disposePipes();
      throw new Error(`daemon exited from signal ${child.signalCode}${diagnostics()}`);
    }
    const meta = readDaemonMetadata(dataDir);
    if (
      meta !== null &&
      meta.port > 0 &&
      (await probeDaemonHealth(meta, 500, fetchImpl))
    ) {
      disposePipes();
      return meta;
    }
    await sleep(pollIntervalMs);
  }
  disposePipes();
  throw new Error(
    `daemon did not become healthy within ${startupTimeoutMs}ms (${entry})${diagnostics()}`,
  );
}

/** Version stamped into daemon metadata. */
export function daemonVersion(): string {
  return SERVER_VERSION;
}
