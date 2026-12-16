// Built-in environment doctor for the Settings health card.
//
// Every probe is asynchronous, bounded, error-tolerant, and cached for a short
// window. `getCachedDoctor()` is safe to call from synchronous cockpit assembly:
// it returns the last snapshot immediately and refreshes in the background.
// The snapshot never contains prompt text, CSRF tokens, or API keys.

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";

import {
  probeEnvironmentCapabilities,
  type EnvironmentCapabilities,
} from "../jobs/capabilities";
import { inspectStorage, type DiskUsageSummary } from "../jobs/retention";
import { resolveStateDir } from "../shared/constants";
import {
  resolveDefaultExecutorSafe,
  type ExecutorName,
} from "../shared/settings";
import { isPidAlive } from "../shared/utils";
import {
  formatSanitizedDiagnostics,
  redactHomePath,
  sanitizeDiagnosticText,
  type CockpitDoctorExecutorWire,
  type CockpitDoctorSqliteMode,
  type CockpitDoctorStorageWire,
  type CockpitDoctorWakeStatus,
  type CockpitDoctorWire,
} from "../../shared/contracts/cockpit";

export {
  formatSanitizedDiagnostics,
  redactHomePath,
  sanitizeDiagnosticText,
};
export type {
  CockpitDoctorExecutorWire,
  CockpitDoctorSqliteMode,
  CockpitDoctorStorageWire,
  CockpitDoctorWakeStatus,
  CockpitDoctorWire,
};

export interface DoctorStorageProbe {
  totalBytes: number;
  jobsCount: number;
  orphanWorktreesCount: number;
}

export interface DoctorWakeProbe {
  status: CockpitDoctorWakeStatus;
  detail: string;
}

export interface DoctorOptions {
  stateDir?: string;
  jobsDir?: string;
  worktreesDir?: string;
  appDataDir?: string;
  pluginRoot?: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  arch?: string;
  homeDir?: string;
  /** Milliseconds clock (injectable for tests). */
  now?: () => number;
  ttlMs?: number;
  forceRefresh?: boolean;
  cache?: Map<string, { at: number; value: CockpitDoctorWire }>;
  defaultExecutor?: string | null;
  getCapabilities?: () => EnvironmentCapabilities | Promise<EnvironmentCapabilities>;
  getStorage?: () => DoctorStorageProbe | Promise<DoctorStorageProbe>;
  getGitVersion?: () => string | null | Promise<string | null>;
  getSqliteMode?: () => CockpitDoctorSqliteMode | Promise<CockpitDoctorSqliteMode>;
  getWake?: () => DoctorWakeProbe | Promise<DoctorWakeProbe>;
  isDataDirWritable?: () => boolean | Promise<boolean>;
}

export const DOCTOR_CACHE_TTL_MS = 20_000;

type DoctorCache = Map<string, { at: number; value: CockpitDoctorWire }>;

const DEFAULT_CACHE: DoctorCache = new Map();
const INFLIGHT = new Map<string, Promise<CockpitDoctorWire>>();
let cacheGeneration = 0;

const EXECUTOR_ORDER: ExecutorName[] = ["dsh", "claude", "codex", "agy"];
const require = createRequire(import.meta.url);
let nodeSqliteAvailable: boolean | undefined;

function cloneSnapshot(value: CockpitDoctorWire): CockpitDoctorWire {
  return { ...value, executors: value.executors.map((item) => ({ ...item })) };
}

function homeDirFor(
  env: Record<string, string | undefined>,
  platform: string,
): string {
  const explicit = env.HOME || env.USERPROFILE || "";
  return explicit || os.homedir();
}

function defaultDaemonDir(appDataDir: string): string {
  return path.join(appDataDir, "daemon");
}

function probeGitVersionAsync(
  env: Record<string, string | undefined>,
): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        "git",
        ["--version"],
        {
          env: env as NodeJS.ProcessEnv,
          encoding: "utf8",
          timeout: 1_500,
          windowsHide: true,
        },
        (error, stdout) => {
          if (error) {
            resolve(null);
            return;
          }
          const line = String(stdout ?? "").split(/\r?\n/).find((entry) => entry.trim());
          resolve(line ? line.trim().slice(0, 200) : null);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

function hasNodeSqlite(): boolean {
  if (nodeSqliteAvailable !== undefined) {
    return nodeSqliteAvailable;
  }
  try {
    require("node:sqlite");
    nodeSqliteAvailable = true;
  } catch {
    nodeSqliteAvailable = false;
  }
  return nodeSqliteAvailable;
}

async function findExecutableAsync(
  command: string,
  env: Record<string, string | undefined>,
  platform: string,
): Promise<string | null> {
  const pathValue = env.PATH || env.Path || env.path || "";
  if (!pathValue) {
    return null;
  }
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const delimiter = platform === "win32" ? ";" : ":";
  const names =
    platform === "win32"
      ? [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`]
      : [command];
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    for (const name of names) {
      const candidate = pathApi.join(dir, name);
      try {
        const stat = await fs.promises.stat(candidate);
        if (!stat.isFile()) continue;
        await fs.promises.access(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Not executable or absent.
      }
    }
  }
  return null;
}

async function probeSqliteModeAsync(
  env: Record<string, string | undefined>,
  platform: string,
): Promise<CockpitDoctorSqliteMode> {
  if (hasNodeSqlite()) {
    return "node:sqlite";
  }
  return (await findExecutableAsync("sqlite3", env, platform)) !== null
    ? "sqlite3-cli"
    : "degraded";
}

async function probeWakeAsync(appDataDir: string): Promise<DoctorWakeProbe> {
  const daemonDir = defaultDaemonDir(appDataDir);
  let daemonPresent = false;
  let names: string[] = [];
  try {
    const stat = await fs.promises.stat(daemonDir);
    daemonPresent = stat.isDirectory();
    if (daemonPresent) {
      names = (await fs.promises.readdir(daemonDir))
        .filter((name) => name.startsWith("hub_") && name.endsWith(".json"))
        .sort();
    }
  } catch {
    daemonPresent = false;
  }
  let hubs = 0;
  for (const name of names) {
    try {
      const raw = JSON.parse(
        await fs.promises.readFile(path.join(daemonDir, name), "utf8"),
      ) as Record<string, unknown>;
      const pid = Number(raw.pid);
      // A descriptor without a pid predates pid metadata and cannot be proven
      // dead, so keep it (same rule as hub discovery).
      if (!Number.isInteger(pid) || pid <= 0 || isPidAlive(pid)) {
        hubs += 1;
      }
    } catch {
      // A malformed/vanishing descriptor is not a live hub.
    }
  }
  if (hubs > 0) {
    return {
      status: "ready",
      detail: `${hubs} live hub${hubs === 1 ? "" : "s"}`,
    };
  }
  return daemonPresent
    ? { status: "degraded", detail: "daemon directory present; no live hub" }
    : { status: "unavailable", detail: "daemon directory not found" };
}

async function canWriteAsync(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target, fs.constants.W_OK);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return false;
    }
    try {
      await fs.promises.access(path.dirname(target), fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }
}

function storageFromProbe(value: DoctorStorageProbe): CockpitDoctorStorageWire {
  return {
    total_bytes: Math.max(0, Math.trunc(Number(value.totalBytes) || 0)),
    jobs_count: Math.max(0, Math.trunc(Number(value.jobsCount) || 0)),
    orphan_worktrees_count: Math.max(0, Math.trunc(Number(value.orphanWorktreesCount) || 0)),
  };
}

async function buildStorage(input: {
  jobsDir: string;
  worktreesDir: string;
  nowSec: number;
}): Promise<CockpitDoctorStorageWire> {
  const summary: DiskUsageSummary = await inspectStorage({
    jobsDir: input.jobsDir,
    worktreesDir: input.worktreesDir,
    nowSec: input.nowSec,
    auditOrphans: false,
  });
  const entries = await fs.promises.readdir(input.jobsDir, { withFileTypes: true }).catch(() => []);
  const jobsCount = entries.filter((entry) => entry.isDirectory()).length;
  return {
    total_bytes: summary.totalBytes,
    jobs_count: jobsCount,
    orphan_worktrees_count: summary.orphanWorktreeCount,
  };
}

function executorSnapshot(
  capabilities: EnvironmentCapabilities,
  defaultExecutor: ExecutorName | null,
  homeDir: string,
  platform: string,
): CockpitDoctorExecutorWire[] {
  const statuses = Array.isArray(capabilities.executors) && capabilities.executors.length > 0
    ? capabilities.executors
    : EXECUTOR_ORDER.map((name) => ({
        name,
        available: capabilities[name] === true,
        path: null,
        version: null,
        is_default: name === defaultExecutor,
      }));
  const byName = new Map(statuses.map((status) => [status.name, status]));
  return EXECUTOR_ORDER.map((name) => {
    const status = byName.get(name);
    const rawPath = typeof status?.path === "string" ? status.path : "";
    const rawVersion = typeof status?.version === "string" ? status.version : "";
    return {
      name,
      available: status?.available === true,
      version: rawVersion
        ? sanitizeDiagnosticText(rawVersion, homeDir, platform).slice(0, 200)
        : null,
      path_redacted: rawPath
        ? redactHomePath(rawPath, homeDir, platform)
        : null,
    };
  });
}

function normalizeExecutor(value: string | null | undefined): ExecutorName | null {
  const text = String(value ?? "").trim().toLowerCase();
  return EXECUTOR_ORDER.includes(text as ExecutorName) ? (text as ExecutorName) : null;
}

/** Build a snapshot with async probes. Prefer the cached/async APIs below. */
export async function buildDoctorSnapshotAsync(
  options: DoctorOptions = {},
): Promise<CockpitDoctorWire> {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const homeDir = options.homeDir ?? homeDirFor(env, platform);
  const stateDir = options.stateDir ?? resolveStateDir(env);
  const jobsDir = options.jobsDir ?? path.join(stateDir, "jobs");
  const worktreesDir = options.worktreesDir ?? path.join(stateDir, "worktrees");
  const appDataDir = options.appDataDir ?? path.join(homeDir, ".gemini", "antigravity");
  const nowMs = options.now ? options.now() : Date.now();
  const defaultExecutor =
    normalizeExecutor(options.defaultExecutor) ??
    resolveDefaultExecutorSafe(options.pluginRoot, stateDir, env);
  try {
    const capabilities = options.getCapabilities
      ? await options.getCapabilities()
      : await probeEnvironmentCapabilities({
          env,
          stateDir,
          pluginRoot: options.pluginRoot,
          defaultExecutor,
        });
    const gitVersion = options.getGitVersion
      ? await options.getGitVersion()
      : await probeGitVersionAsync(env);
    const sqliteMode = options.getSqliteMode
      ? await options.getSqliteMode()
      : await probeSqliteModeAsync(env, platform);
    const wake = options.getWake ? await options.getWake() : await probeWakeAsync(appDataDir);
    const writable = options.isDataDirWritable
      ? await options.isDataDirWritable()
      : await canWriteAsync(stateDir);
    const storage = options.getStorage
      ? storageFromProbe(await options.getStorage())
      : await buildStorage({ jobsDir, worktreesDir, nowSec: nowMs / 1000 });
    return {
      platform,
      arch,
      node_version: process.version,
      git_available: Boolean(gitVersion),
      git_version: gitVersion
        ? sanitizeDiagnosticText(gitVersion, homeDir, platform)
        : null,
      sqlite_mode: sqliteMode,
      data_dir_writable: writable,
      wake_status: wake.status,
      wake_detail: sanitizeDiagnosticText(wake.detail, homeDir, platform).slice(0, 300),
      default_executor: defaultExecutor,
      executors: executorSnapshot(capabilities, defaultExecutor, homeDir, platform),
      storage,
      checked_at: new Date(nowMs).toISOString(),
    };
  } catch {
    return {
      platform,
      arch,
      node_version: process.version,
      git_available: false,
      git_version: null,
      sqlite_mode: "degraded",
      data_dir_writable: false,
      wake_status: "unavailable",
      wake_detail: "environment probe failed",
      default_executor: defaultExecutor,
      executors: [],
      storage: { total_bytes: 0, jobs_count: 0, orphan_worktrees_count: 0 },
      checked_at: new Date(nowMs).toISOString(),
    };
  }
}

function cacheKey(options: DoctorOptions): string {
  return [
    options.stateDir ?? "",
    options.jobsDir ?? "",
    options.worktreesDir ?? "",
    options.appDataDir ?? "",
    options.platform ?? "",
    options.arch ?? "",
    options.homeDir ?? "",
    options.defaultExecutor ?? "",
  ].join("\u0000");
}

function cacheTtl(options: DoctorOptions): number {
  return options.ttlMs ?? DOCTOR_CACHE_TTL_MS;
}

function cachedEntry(
  options: DoctorOptions,
  nowMs: number,
): { cache: DoctorCache; entry: { at: number; value: CockpitDoctorWire } | undefined } {
  const cache = options.cache ?? DEFAULT_CACHE;
  return { cache, entry: cache.get(cacheKey(options)) };
}

function refreshDoctor(
  options: DoctorOptions,
  forceRefresh = false,
): Promise<CockpitDoctorWire> {
  const cache = options.cache ?? DEFAULT_CACHE;
  const key = cacheKey(options);
  const existing = INFLIGHT.get(key);
  if (existing && !forceRefresh) {
    return existing;
  }
  const generation = cacheGeneration;
  const promise = (async () => {
    if (existing) {
      try {
        await existing;
      } catch {
        // A superseded probe can fail without blocking the forced refresh.
      }
    }
    const value = await buildDoctorSnapshotAsync(options);
    if (generation === cacheGeneration) {
      if (cache.size > 16) cache.clear();
      cache.set(key, { at: options.now ? options.now() : Date.now(), value });
    }
    return cloneSnapshot(value);
  })().finally(() => {
    if (INFLIGHT.get(key) === promise) {
      INFLIGHT.delete(key);
    }
  });
  INFLIGHT.set(key, promise);
  return promise;
}

/**
 * Non-blocking read for synchronous cockpit assembly.
 *
 * Returns the last snapshot immediately (possibly stale) and starts one
 * deduplicated background refresh when the cache is empty or older than TTL.
 */
export function getCachedDoctor(options: DoctorOptions = {}): CockpitDoctorWire | null {
  const nowMs = options.now ? options.now() : Date.now();
  const { entry } = cachedEntry(options, nowMs);
  const stale = !entry || nowMs - entry.at >= cacheTtl(options);
  if (stale) {
    void refreshDoctor(options, false).catch(() => undefined);
  }
  return entry ? cloneSnapshot(entry.value) : null;
}

/** Await a fresh (or cached) snapshot; `forceRefresh` bypasses the TTL. */
export function getDoctorSnapshotAsync(
  options: DoctorOptions = {},
): Promise<CockpitDoctorWire> {
  const nowMs = options.now ? options.now() : Date.now();
  const { entry } = cachedEntry(options, nowMs);
  if (!options.forceRefresh && entry && nowMs - entry.at < cacheTtl(options)) {
    return Promise.resolve(cloneSnapshot(entry.value));
  }
  return refreshDoctor(options, options.forceRefresh === true);
}

/** Drop cached snapshots and supersede any in-flight refresh. */
export function invalidateDoctorCache(
  cache?: Map<string, { at: number; value: CockpitDoctorWire }>,
): void {
  cacheGeneration += 1;
  DEFAULT_CACHE.clear();
  cache?.clear();
  INFLIGHT.clear();
}

/** Backend copy formatter: always scrubs the real host home directory. */
export function formatHostDiagnostics(
  doctor: CockpitDoctorWire | null | undefined,
  buildInfo: Parameters<typeof formatSanitizedDiagnostics>[1],
): string {
  return formatSanitizedDiagnostics(doctor, buildInfo, {
    homeDir: os.homedir(),
    platform: process.platform,
  });
}
