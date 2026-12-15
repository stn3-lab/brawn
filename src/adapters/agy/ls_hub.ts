// Antigravity Language Server discovery shared by the notifier, the cockpit
// brain detector, and conversation binding.
//
// Every running LS writes a loopback hub descriptor (`daemon/hub_*.json`)
// containing its pid, HTTP/HTTPS ports, version, and CSRF token. Multiple
// Antigravity windows mean multiple live hubs; picking the first file is a
// split-brain bug. This module discovers *all* hubs, drops descriptors whose
// pid is dead, and resolves the one hub that actually owns a conversation via
// the `presence/<conversationId>.lock` flock held by that LS process.
//
// A hub's CSRF token is intentionally never persisted outside the descriptor:
// callers must re-read it at the moment of use.

import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import {
  normalizeLoopbackUrl,
  resolveAntigravityDaemonDir,
  resolveAntigravityDataDir,
  resolveDiscoveryPlatform,
  resolveFileOwnerPids,
  type ProbeCommandRunner,
} from "./platform_discovery";

export interface LsHubInfo {
  httpPort: number;
  csrfToken: string;
  pid: number | null;
  httpsPort: number | null;
  lsVersion: string | null;
  hubFile: string | null;
  projectId: string | null;
  workspace: string | null;
}

/** Minimal hub shape accepted from tests/embedding hosts. */
export type LsHubInput = Pick<LsHubInfo, "httpPort" | "csrfToken"> &
  Partial<Omit<LsHubInfo, "httpPort" | "csrfToken">>;

export interface LsConnection {
  address: string;
  token: string;
}

/** The exact shape persisted in a job's `origin_ls` (never a CSRF token). */
export interface OriginLs {
  pid: number | null;
  http_port: number | null;
  https_port: number | null;
  hub_file: string | null;
  ls_version: string | null;
  project_id: string | null;
  workspace: string | null;
  captured_at: number;
}

export type HubResolutionReason =
  | "presence_lock"
  | "origin_ls"
  | "workspace"
  | "single_live"
  | "ambiguous"
  | "no_live_hub"
  | "owner_hub_missing"
  | "owner_unknown";

export interface HubTargetResolution {
  /** The one hub that may be used; null means "queue as pending". */
  hub: LsHubInfo | null;
  /** Alias kept for callers that treat this as a list. */
  hubs: LsHubInfo[];
  target: LsHubInfo | null;
  reason: HubResolutionReason;
  /** Pid holding the presence lock (may be dead). */
  ownerPid: number | null;
  /** True when a *live* hub was proven to hold the presence lock. */
  lockedByLiveHub: boolean;
  liveHubCount: number;
  detail: string | null;
}

export interface LsHubDiscoveryOptions {
  daemonDir?: string;
  /** Liveness probe, injectable for unit tests. */
  isPidAlive?: (pid: number) => boolean;
  /** Include descriptors whose pid is dead (diagnostics/tests). */
  includeDead?: boolean;
}

export interface LsPresenceOptions {
  /** Antigravity data root (`~/.gemini/antigravity`). */
  agyDataDir?: string | null;
  presenceDir?: string | null;
  /** Platform override for lock-owner probes (tests). */
  platform?: NodeJS.Platform | string;
  /** Command runner override for lock-owner probes (tests). */
  commandRunner?: ProbeCommandRunner;
  /** `/proc` root override for Linux lock-owner probes (tests). */
  procRoot?: string;
  /** Override the platform owner resolver (tests / restricted hosts). */
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  /** Detailed override returning every holder pid and probe success. */
  lockOwnerPidsResolver?: (
    lockFile: string,
  ) => { ok: boolean; pids: number[]; error?: string | null };
  isPidAlive?: (pid: number) => boolean;
}

export interface ResolveHubTargetOptions extends LsHubDiscoveryOptions, LsPresenceOptions {
  /** Inject discovered hubs directly (tests/embedding hosts). */
  liveHubs?: LsHubInput[] | null;
  conversationId?: string | null;
  originLs?: OriginLs | OriginLs[] | null;
  projectRoot?: string | null;
  projectId?: string | null;
  workspace?: string | null;
  /** Probe each candidate's HTTP port before treating it as live. */
  probeHttp?: boolean | ((hub: LsHubInfo) => Promise<boolean> | boolean);
  probeTimeoutMs?: number;
  now?: () => number;
  /** Injectable parent-PID lookup for ancestor-chain window matching. */
  parentPidResolver?: (pid: number) => number | null;
  /** Max parent hops walked when matching this process's LS ancestor. */
  ancestorHops?: number;
}

export interface LsIdentity {
  scopeKey: string;
  pid: number | null;
  httpPort: number | null;
  httpsPort: number | null;
  lsVersion: string | null;
  hubFile: string | null;
}

export const LS_RPC_TIMEOUT_MS = 2000;
export const DEFAULT_HUB_PROBE_TIMEOUT_MS = 400;
const DEFAULT_LSOF_TIMEOUT_MS = 1200;

function isDict(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Default Antigravity daemon directory (`~/.gemini/antigravity/daemon`). */
export function defaultDaemonDir(): string {
  return resolveAntigravityDaemonDir();
}

/** Default Antigravity data root (`~/.gemini/antigravity`). */
export function defaultAgyDataDir(): string {
  return resolveAntigravityDataDir();
}

const PARENT_PID_CACHE = new Map<number, number | null>();

/** Clear the cached parent-PID chain (tests / process re-parenting). */
export function resetParentPidCache(): void {
  PARENT_PID_CACHE.clear();
}

function defaultParentPid(pid: number): number | null {
  const current = positiveInt(pid);
  if (current === null) return null;
  if (PARENT_PID_CACHE.has(current)) return PARENT_PID_CACHE.get(current) ?? null;
  let parent: number | null = null;
  // Linux exposes the parent directly and cheaply; macOS falls back to `ps`.
  try {
    const status = fs.readFileSync(`/proc/${current}/status`, "utf8");
    const match = status.match(/^PPid:\s*(\d+)/m);
    parent = match ? positiveInt(match[1]) : null;
  } catch {
    // not Linux / proc unavailable
  }
  if (parent === null) {
    try {
      const result = spawnSync("ps", ["-o", "ppid=", "-p", String(current)], {
        encoding: "utf8",
        timeout: 1_000,
      });
      if (result.status === 0 && typeof result.stdout === "string") {
        parent = positiveInt(result.stdout.trim());
      }
    } catch {
      parent = null;
    }
  }
  PARENT_PID_CACHE.set(current, parent);
  return parent;
}

/** Bounded ancestor pids starting at `pid` itself, nearest first. */
export function ancestorPids(
  pid: number | null | undefined,
  options: {
    parentPidResolver?: (pid: number) => number | null;
    maxHops?: number;
  } = {},
): number[] {
  const start = positiveInt(pid);
  if (start === null) return [];
  const parentOf = options.parentPidResolver ?? defaultParentPid;
  const maxHops = Math.max(1, Math.min(32, options.maxHops ?? 8));
  const chain: number[] = [];
  const seen = new Set<number>();
  let current: number | null = start;
  for (let hop = 0; hop < maxHops && current !== null; hop += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    chain.push(current);
    try {
      current = positiveInt(parentOf(current));
    } catch {
      current = null;
    }
  }
  return chain;
}

/** PID liveness with the usual EPERM-is-alive semantics. */
export function pidAlive(pid: number | null | undefined): boolean {
  if (!Number.isInteger(pid) || (pid ?? 0) <= 0) {
    return false;
  }
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function hubFromDescriptor(raw: unknown, hubFile: string): LsHubInfo | null {
  if (!isDict(raw)) return null;
  const httpPort = positiveInt(raw.httpPort ?? raw.http_port);
  const csrfToken = asString(raw.csrfToken ?? raw.csrf_token);
  if (httpPort === null || !csrfToken) return null;
  return {
    httpPort,
    csrfToken,
    pid: positiveInt(raw.pid),
    httpsPort: positiveInt(raw.httpsPort ?? raw.https_port),
    lsVersion: asString(raw.lsVersion ?? raw.ls_version) || null,
    hubFile,
    projectId:
      asString(raw.projectId ?? raw.project_id ?? raw.project_root) || null,
    workspace:
      asString(
        raw.workspace ??
          raw.workspacePath ??
          raw.workspace_path ??
          raw.cwd ??
          raw.projectRoot,
      ) || null,
  };
}

/** Parse one descriptor file; returns null for half-written/invalid files. */
export function readHubFile(hubFile: string): LsHubInfo | null {
  try {
    const raw = JSON.parse(fs.readFileSync(hubFile, "utf8"));
    return hubFromDescriptor(raw, hubFile);
  } catch {
    return null;
  }
}

/** Numeric-aware version comparison (`2.39.0` > `2.9.0`). */
export function compareLsVersion(
  left: string | null | undefined,
  right: string | null | undefined,
): number {
  const parse = (value: string | null | undefined): number[] =>
    asString(value)
      .split(/[^0-9]+/)
      .filter(Boolean)
      .map((part) => Number(part) || 0);
  const a = parse(left);
  const b = parse(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

function hubMtime(hub: LsHubInfo): number {
  if (!hub.hubFile) return 0;
  try {
    return fs.statSync(hub.hubFile).mtimeMs;
  } catch {
    return 0;
  }
}

/** Newest LS version first, then newest descriptor. */
export function compareHubsFreshness(left: LsHubInfo, right: LsHubInfo): number {
  const version = compareLsVersion(right.lsVersion, left.lsVersion);
  if (version !== 0) return version;
  return hubMtime(right) - hubMtime(left);
}

function normalizeListArgs(
  daemonDirOrOptions: string | LsHubDiscoveryOptions,
  maybeOptions: LsHubDiscoveryOptions,
): LsHubDiscoveryOptions {
  if (typeof daemonDirOrOptions === "string") {
    return { ...maybeOptions, daemonDir: daemonDirOrOptions };
  }
  return { ...daemonDirOrOptions, ...maybeOptions };
}

/**
 * Discover every hub descriptor and keep only live processes by default.
 *
 * The result is ordered newest-first so a caller that must choose one
 * unambiguous hub prefers the freshest LS version / descriptor.
 */
export function listHubs(
  daemonDirOrOptions: string | LsHubDiscoveryOptions = {},
  maybeOptions: LsHubDiscoveryOptions = {},
): LsHubInfo[] {
  const options = normalizeListArgs(daemonDirOrOptions, maybeOptions);
  const daemonDir = options.daemonDir ?? defaultDaemonDir();
  const isAlive = options.isPidAlive ?? pidAlive;
  let names: string[];
  try {
    names = fs
      .readdirSync(daemonDir)
      .filter((name) => name.startsWith("hub_") && name.endsWith(".json"));
  } catch {
    return [];
  }
  const hubs: LsHubInfo[] = [];
  for (const name of names.sort()) {
    const hub = readHubFile(path.join(daemonDir, name));
    if (!hub) continue;
    // A descriptor without a pid predates pid metadata; it cannot be proven
    // dead, so keep it but never let it win a pid-specific ownership match.
    if (hub.pid !== null && !isAlive(hub.pid) && options.includeDead !== true) {
      continue;
    }
    hubs.push(hub);
  }
  hubs.sort(compareHubsFreshness);
  return hubs;
}

/** Resolve one descriptor by pid/port identity (deduplicated). */
export function findLiveHub(
  identity: { pid?: number | null; httpPort?: number | null; httpsPort?: number | null } | null | undefined,
  hubs: LsHubInfo[],
): LsHubInfo | null {
  if (!identity) return null;
  const pid = positiveInt(identity.pid);
  if (pid !== null) {
    // A recorded PID is a hard identity. Falling back to a reused port when
    // that pid is dead would deliver into a different window's conversation.
    return hubs.find((hub) => hub.pid === pid) ?? null;
  }
  const httpPort = positiveInt(identity.httpPort);
  if (httpPort !== null) {
    const byHttp = hubs.find((hub) => hub.httpPort === httpPort);
    if (byHttp) return byHttp;
  }
  const httpsPort = positiveInt(identity.httpsPort);
  if (httpsPort !== null) {
    const byHttps = hubs.find((hub) => hub.httpsPort === httpsPort);
    if (byHttps) return byHttps;
  }
  return null;
}

/** Backwards-compatible first-live-hub reader (with pid filtering). */
export function readHub(daemonDir = defaultDaemonDir()): LsHubInfo | null {
  return listHubs({ daemonDir })[0] ?? null;
}

/** Fast HTTP reachability probe: any HTTP response means the port is bound. */
export function probeHubReachable(
  hub: LsHubInfo,
  timeoutMs = DEFAULT_HUB_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let request: http.ClientRequest;
    try {
      const transport = hub.httpsPort && !hub.httpPort ? https : http;
      request = transport.request(
        {
          host: "127.0.0.1",
          port: hub.httpPort,
          path: "/",
          method: "GET",
          timeout: Math.max(50, timeoutMs),
        },
        (response) => {
          response.resume();
          finish(true);
        },
      );
    } catch {
      finish(false);
      return;
    }
    request.on("timeout", () => {
      try {
        request.destroy();
      } catch {
        // ignore
      }
      finish(false);
    });
    request.on("error", () => finish(false));
    request.end();
  });
}

/** PID-filtered hubs, then optional HTTP reachability filtering. */
export async function listLiveHubs(
  options: ResolveHubTargetOptions = {},
): Promise<LsHubInfo[]> {
  const hubs = listHubs(options);
  const probe = options.probeHttp;
  if (!probe) return hubs;
  const timeout = options.probeTimeoutMs ?? DEFAULT_HUB_PROBE_TIMEOUT_MS;
  const results = await Promise.all(
    hubs.map(async (hub) => {
      const reachable =
        typeof probe === "function"
          ? await probe(hub)
          : await probeHubReachable(hub, timeout);
      return reachable ? hub : null;
    }),
  );
  return results.filter((hub): hub is LsHubInfo => hub !== null);
}

/** `<agyDataDir>/presence` directory. */
export function defaultPresenceDir(
  agyDataDir = defaultAgyDataDir(),
): string {
  return path.join(agyDataDir, "presence");
}

export function presenceLockPath(
  conversationId: string,
  agyDataDir = defaultAgyDataDir(),
): string {
  return path.join(defaultPresenceDir(agyDataDir), `${conversationId}.lock`);
}

interface LsofProbeResult {
  ok: boolean;
  pids: number[];
  error: string | null;
  degraded: boolean;
}

function fileOwners(
  lockFile: string,
  options: LsPresenceOptions,
): LsofProbeResult {
  try {
    const probe = resolveFileOwnerPids(lockFile, {
      platform: options.platform,
      commandRunner: options.commandRunner,
      procRoot: options.procRoot,
    });
    return {
      ok: probe.ok,
      pids: probe.pids,
      error: probe.error,
      degraded: probe.degraded,
    };
  } catch (error) {
    // The probe is missing or timed out: ownership is unknown, not absent.
    return {
      ok: false,
      pids: [],
      error: error instanceof Error ? error.message : String(error),
      degraded: false,
    };
  }
}

export type PresenceLockState =
  | "absent"
  | "unheld"
  | "held"
  | "advisory"
  | "indeterminate";

export interface PresenceLockInspection {
  conversationId: string;
  lockFile: string;
  state: PresenceLockState;
  exists: boolean;
  /** First holder, kept for backwards compatibility. */
  ownerPid: number | null;
  /** Every pid holding the lock file open. */
  ownerPids: number[];
  aliveOwnerPids: number[];
  ownerAlive: boolean;
  /** True when the platform cannot observe the lock holder (Windows). */
  degraded: boolean;
  error: string | null;
}

/**
 * Inspect `presence/<cid>.lock` and resolve every pid holding it open.
 *
 * Five explicit states keep a failed probe from looking like "no owner":
 *   absent        -> no lock file
 *   unheld        -> the probe ran cleanly and no process holds it
 *   held          -> one or more holder pids (all captured)
 *   advisory      -> a lock exists but the platform cannot query its holder
 *   indeterminate -> the lock exists but no ownership probe could run
 *
 * Callers must fail closed on `indeterminate` and on multi-hub `advisory`.
 */
export function inspectPresenceLock(
  conversationId: string,
  options: LsPresenceOptions = {},
): PresenceLockInspection {
  const id = asString(conversationId);
  const presetDir = options.presenceDir;
  const lockFile = presetDir
    ? path.join(presetDir, `${id}.lock`)
    : presenceLockPath(id, options.agyDataDir ?? defaultAgyDataDir());
  let exists = false;
  try {
    exists = fs.existsSync(lockFile);
  } catch {
    exists = false;
  }
  if (!exists) {
    return {
      conversationId: id,
      lockFile,
      state: "absent",
      exists: false,
      ownerPid: null,
      ownerPids: [],
      aliveOwnerPids: [],
      ownerAlive: false,
      degraded: false,
      error: null,
    };
  }
  let probe: LsofProbeResult;
  if (options.lockOwnerPidsResolver) {
    try {
      const result = options.lockOwnerPidsResolver(lockFile);
      probe = {
        ok: result.ok,
        pids: (Array.isArray(result.pids) ? result.pids : [])
          .map((pid) => positiveInt(pid))
          .filter((pid): pid is number => pid !== null),
        error: result.error ?? null,
        degraded: false,
      };
    } catch (error) {
      probe = {
        ok: false,
        pids: [],
        error: error instanceof Error ? error.message : String(error),
        degraded: false,
      };
    }
  } else if (options.lockOwnerResolver) {
    try {
      const raw = options.lockOwnerResolver(lockFile);
      const candidates = Array.isArray(raw) ? raw : [raw];
      const pids = candidates
        .map((pid) => positiveInt(pid))
        .filter((pid): pid is number => pid !== null);
      probe = { ok: true, pids, error: null, degraded: false };
    } catch (error) {
      probe = {
        ok: false,
        pids: [],
        error: error instanceof Error ? error.message : String(error),
        degraded: false,
      };
    }
  } else {
    probe = fileOwners(lockFile, options);
  }
  const isAlive = options.isPidAlive ?? pidAlive;
  const aliveOwnerPids = probe.pids.filter((pid) => isAlive(pid));
  const state: PresenceLockState = !probe.ok
    ? "indeterminate"
    : probe.degraded
      ? "advisory"
      : probe.pids.length === 0
        ? "unheld"
        : "held";
  return {
    conversationId: id,
    lockFile,
    state,
    exists: true,
    ownerPid: probe.pids[0] ?? null,
    ownerPids: probe.pids,
    aliveOwnerPids,
    ownerAlive: aliveOwnerPids.length > 0,
    degraded: probe.degraded,
    error: probe.error,
  };
}

/**
 * Inspect many presence locks with ONE `lsof` invocation.
 *
 * Auto-follow may need to prove ownership of several monitor transcripts in a
 * poll; probing each file separately spawned dozens of synchronous processes.
 * Missing files are reported as absent without probing, and a single lsof
 * result is mapped back by path. Any permission failure/timeout is treated as
 * `indeterminate` for every probed file (no ownership proof).
 */
export function inspectPresenceLockOwnersBatch(
  conversationIds: readonly string[],
  options: LsPresenceOptions = {},
): Map<string, PresenceLockInspection> {
  const result = new Map<string, PresenceLockInspection>();
  const effectivePlatform = resolveDiscoveryPlatform(
    options.platform ?? process.platform,
  );
  // A raw `lsof` batch is only valid where `lsof` is the native probe. Windows
  // and injected runners must go through the platform-aware single-lock path so
  // an advisory state (Windows) or a `/proc` fallback (minimal Linux) is never
  // misreported as `indeterminate`.
  if (effectivePlatform === "win32" || options.commandRunner !== undefined) {
    for (const raw of conversationIds) {
      const id = asString(raw);
      if (!id || result.has(id)) continue;
      result.set(id, inspectPresenceLock(id, options));
    }
    return result;
  }
  const presenceDir = options.presenceDir;
  const agyDataDir = options.agyDataDir ?? defaultAgyDataDir();
  const pending: Array<{ id: string; file: string }> = [];
  for (const raw of conversationIds) {
    const id = asString(raw);
    if (!id || result.has(id)) continue;
    const file = presenceDir
      ? path.join(presenceDir, `${id}.lock`)
      : presenceLockPath(id, agyDataDir);
    let exists = false;
    try {
      exists = fs.existsSync(file);
    } catch {
      exists = false;
    }
    if (!exists) {
      result.set(id, {
        conversationId: id,
        lockFile: file,
        state: "absent",
        exists: false,
        ownerPid: null,
        ownerPids: [],
        aliveOwnerPids: [],
        ownerAlive: false,
        degraded: false,
        error: null,
      });
      continue;
    }
    pending.push({ id, file });
  }
  if (pending.length === 0) return result;

  let pidsByFile: Map<string, number[]> | null = null;
  let probeError: string | null = null;
  try {
    const args = ["-Fpn", "--", ...pending.map((entry) => entry.file)];
    const lsof = spawnSync("lsof", args, {
      encoding: "utf8",
      timeout: DEFAULT_LSOF_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const stdout = String(lsof.stdout ?? "");
    if (lsof.error) {
      probeError = lsof.error.message;
    } else if (lsof.status === 1 && stdout.trim() === "") {
      pidsByFile = new Map();
    } else if (lsof.status !== 0) {
      probeError = `lsof exited ${lsof.status ?? "unknown"}`;
    } else {
      pidsByFile = new Map();
      let currentPid: number | null = null;
      for (const line of stdout.split(/\r?\n/)) {
        if (line.startsWith("p")) {
          currentPid = positiveInt(line.slice(1));
        } else if (line.startsWith("n") && currentPid !== null) {
          const file = line.slice(1);
          const owners = pidsByFile.get(file) ?? [];
          if (!owners.includes(currentPid)) owners.push(currentPid);
          pidsByFile.set(file, owners);
        }
      }
    }
  } catch (error) {
    probeError = error instanceof Error ? error.message : String(error);
  }

  if (!pidsByFile && effectivePlatform === "linux") {
    // `lsof` is absent or unusable: re-probe each lock through the platform
    // resolver, which scans `/proc/<pid>/fd` before giving up. Treating this
    // as `indeterminate` would permanently block wake delivery on minimal
    // images that have a perfectly readable proc filesystem.
    for (const entry of pending) {
      result.set(entry.id, inspectPresenceLock(entry.id, options));
    }
    return result;
  }

  const isAlive = options.isPidAlive ?? pidAlive;
  for (const entry of pending) {
    if (!pidsByFile) {
      result.set(entry.id, {
        conversationId: entry.id,
        lockFile: entry.file,
        state: "indeterminate",
        exists: true,
        ownerPid: null,
        ownerPids: [],
        aliveOwnerPids: [],
        ownerAlive: false,
        degraded: false,
        error: probeError,
      });
      continue;
    }
    const ownerPids = pidsByFile.get(entry.file) ?? [];
    const aliveOwnerPids = ownerPids.filter((pid) => isAlive(pid));
    result.set(entry.id, {
      conversationId: entry.id,
      lockFile: entry.file,
      state: ownerPids.length === 0 ? "unheld" : "held",
      exists: true,
      ownerPid: ownerPids[0] ?? null,
      ownerPids,
      aliveOwnerPids,
      ownerAlive: aliveOwnerPids.length > 0,
      degraded: false,
      error: null,
    });
  }
  return result;
}

function normalizeOrigins(
  origin: OriginLs | OriginLs[] | null | undefined,
): OriginLs[] {
  if (!origin) return [];
  return (Array.isArray(origin) ? origin : [origin]).filter(
    (entry): entry is OriginLs => isDict(entry),
  );
}

function originIdentity(origin: OriginLs): {
  pid: number | null;
  httpPort: number | null;
  httpsPort: number | null;
} {
  return {
    pid: positiveInt(origin.pid),
    httpPort: positiveInt(origin.http_port),
    httpsPort: positiveInt(origin.https_port),
  };
}

function hubMatchesProject(
  hub: LsHubInfo,
  projectId: string | null,
  workspace: string | null,
): boolean {
  const wanted = [projectId, workspace].filter(
    (value): value is string => Boolean(value && value.trim()),
  );
  if (wanted.length === 0) return false;
  const have = [hub.projectId, hub.workspace].filter(
    (value): value is string => Boolean(value && value.trim()),
  );
  if (have.length === 0) return false;
  for (const want of wanted) {
    const normalizedWant = path.normalize(want).replace(/\\/g, "/").replace(/\/+$/, "");
    for (const value of have) {
      const normalizedHave = path.normalize(value).replace(/\\/g, "/").replace(/\/+$/, "");
      if (
        normalizedHave === normalizedWant ||
        normalizedHave.startsWith(`${normalizedWant}/`) ||
        normalizedWant.startsWith(`${normalizedHave}/`)
      ) {
        return true;
      }
    }
  }
  return false;
}

function decorateResolution(
  resolution: Omit<HubTargetResolution, "hubs" | "target">,
): HubTargetResolution {
  const hubs = resolution.hub ? [resolution.hub] : [];
  return { ...resolution, hubs, target: resolution.hub };
}

/**
 * Resolve the only hub allowed to receive a conversation's wake/RPC.
 *
 * Priority:
 *   1. live hub holding `presence/<cid>.lock` (strict, no cross-write)
 *   2. live hub matching the job's recorded `origin_ls`
 *   3. live hub matching workspace/project (freshest `lsVersion`)
 *   4. an unambiguous single live hub
 *
 * Multiple unrelated live hubs with no ownership evidence return no target;
 * the caller must queue the work as pending rather than guess.
 */
function injectedLiveHubs(
  options: ResolveHubTargetOptions,
): LsHubInfo[] | null {
  if (!Array.isArray(options.liveHubs)) return null;
  // Explicitly injected hubs are already declared live by the caller.
  return options.liveHubs.map((hub) => normalizeHub(hub)).sort(compareHubsFreshness);
}

export async function resolveTargetHubsForConversation(
  conversationId: string,
  options: ResolveHubTargetOptions = {},
): Promise<HubTargetResolution> {
  const cid = asString(conversationId);
  const liveHubs = injectedLiveHubs(options) ?? (await listLiveHubs(options));
  const lock = cid ? inspectPresenceLock(cid, options) : null;

  if (lock?.state === "indeterminate") {
    // The lock file exists but no ownership probe could run. Ownership is
    // unknown, so never fall through to another hub: defer until it is provable.
    return decorateResolution({
      hub: null,
      reason: "owner_unknown",
      ownerPid: lock.ownerPid,
      lockedByLiveHub: false,
      liveHubCount: liveHubs.length,
      detail: lock.error ?? "presence lock ownership indeterminate",
    });
  }

  if (lock?.state === "advisory" && liveHubs.length > 1) {
    // A lock exists but Windows cannot identify its holder. With multiple
    // hubs, a stale origin_ls must not be allowed to bypass that lock.
    return decorateResolution({
      hub: null,
      reason: "owner_unknown",
      ownerPid: lock.ownerPid,
      lockedByLiveHub: false,
      liveHubCount: liveHubs.length,
      detail: lock.error ?? "presence lock holder unavailable with multiple live hubs",
    });
  }

  if (lock?.state === "held" && lock.aliveOwnerPids.length > 0) {
    const ownerHubs: LsHubInfo[] = [];
    for (const pid of lock.aliveOwnerPids) {
      const hub = liveHubs.find((entry) => entry.pid === pid);
      if (
        hub &&
        !ownerHubs.some(
          (entry) => entry.pid === hub.pid && entry.httpPort === hub.httpPort,
        )
      ) {
        ownerHubs.push(hub);
      }
    }
    if (ownerHubs.length === 1) {
      return decorateResolution({
        hub: ownerHubs[0],
        reason: "presence_lock",
        ownerPid: ownerHubs[0].pid ?? lock.ownerPid,
        lockedByLiveHub: true,
        liveHubCount: liveHubs.length,
        detail: lock.lockFile,
      });
    }
    if (ownerHubs.length === 0) {
      // A live process holds the flock but its descriptor is gone/unreadable.
      // Routing anywhere else could write through a second LS: defer instead.
      return decorateResolution({
        hub: null,
        reason: "owner_hub_missing",
        ownerPid: lock.aliveOwnerPids[0] ?? lock.ownerPid,
        lockedByLiveHub: true,
        liveHubCount: liveHubs.length,
        detail: lock.lockFile,
      });
    }
    return decorateResolution({
      hub: null,
      reason: "ambiguous",
      ownerPid: lock.aliveOwnerPids[0] ?? lock.ownerPid,
      lockedByLiveHub: true,
      liveHubCount: liveHubs.length,
      detail: "presence lock held by multiple live hubs",
    });
  }
  // absent/unheld, or a stale lock whose holders are all dead: fall through to
  // origin_ls/workspace/single-live resolution.

  const origins = normalizeOrigins(options.originLs);
  const originHubs: LsHubInfo[] = [];
  for (const origin of origins) {
    const match = findLiveHub(originIdentity(origin), liveHubs);
    if (match && !originHubs.some((hub) => hub.pid === match.pid && hub.httpPort === match.httpPort)) {
      originHubs.push(match);
    }
  }
  if (originHubs.length === 1) {
    return decorateResolution({
      hub: originHubs[0],
      reason: "origin_ls",
      ownerPid: lock?.ownerPid ?? null,
      lockedByLiveHub: false,
      liveHubCount: liveHubs.length,
      detail: null,
    });
  }
  if (originHubs.length > 1) {
    return decorateResolution({
      hub: null,
      reason: "ambiguous",
      ownerPid: lock?.ownerPid ?? null,
      lockedByLiveHub: false,
      liveHubCount: liveHubs.length,
      detail: "origin_ls matched multiple live hubs",
    });
  }

  const projectId =
    asString(options.projectId ?? origins.find((entry) => entry.project_id)?.project_id) ||
    null;
  const workspace =
    asString(
      options.workspace ??
        options.projectRoot ??
        origins.find((entry) => entry.workspace)?.workspace,
    ) || null;
  const projectHubs = liveHubs.filter((hub) =>
    hubMatchesProject(hub, projectId, workspace),
  );
  if (projectHubs.length > 0) {
    return decorateResolution({
      hub: projectHubs[0],
      reason: "workspace",
      ownerPid: lock?.ownerPid ?? null,
      lockedByLiveHub: false,
      liveHubCount: liveHubs.length,
      detail: projectHubs.length > 1 ? "multiple hubs for workspace; freshest version" : null,
    });
  }

  if (liveHubs.length === 1) {
    return decorateResolution({
      hub: liveHubs[0],
      reason: "single_live",
      ownerPid: lock?.ownerPid ?? null,
      lockedByLiveHub: false,
      liveHubCount: 1,
      detail: null,
    });
  }
  if (liveHubs.length === 0) {
    return decorateResolution({
      hub: null,
      reason: "no_live_hub",
      ownerPid: lock?.ownerPid ?? null,
      lockedByLiveHub: false,
      liveHubCount: 0,
      detail: null,
    });
  }
  return decorateResolution({
    hub: null,
    reason: "ambiguous",
    ownerPid: lock?.ownerPid ?? null,
    lockedByLiveHub: false,
    liveHubCount: liveHubs.length,
    detail: "multiple live hubs without ownership evidence",
  });
}

/**
 * Presence-only owner lookup used by the synchronous cockpit path.
 * HTTP reachability is intentionally skipped (it must not block a poll).
 */
export function resolveConversationOwnerHub(
  conversationId: string,
  options: ResolveHubTargetOptions = {},
): {
  hub: LsHubInfo | null;
  lockedByLiveHub: boolean;
  ownerPid: number | null;
  liveHubCount: number;
  ownerState: PresenceLockState;
  /** True when ownership exists but cannot be proven; callers must not fall back. */
  defer: boolean;
} {
  const liveHubs = injectedLiveHubs(options) ?? listHubs(options);
  const lock = inspectPresenceLock(conversationId, options);
  if (lock.state === "indeterminate") {
    return {
      hub: null,
      lockedByLiveHub: false,
      ownerPid: lock.ownerPid,
      liveHubCount: liveHubs.length,
      ownerState: lock.state,
      defer: true,
    };
  }
  if (lock.state === "advisory") {
    return {
      hub: null,
      lockedByLiveHub: false,
      ownerPid: lock.ownerPid,
      liveHubCount: liveHubs.length,
      ownerState: lock.state,
      // A single live hub is unambiguous; multiple hubs need proof.
      defer: liveHubs.length > 1,
    };
  }
  if (lock.state === "held" && lock.aliveOwnerPids.length > 0) {
    const ownerHubs: LsHubInfo[] = [];
    for (const pid of lock.aliveOwnerPids) {
      const hub = liveHubs.find((entry) => entry.pid === pid);
      if (
        hub &&
        !ownerHubs.some(
          (entry) => entry.pid === hub.pid && entry.httpPort === hub.httpPort,
        )
      ) {
        ownerHubs.push(hub);
      }
    }
    if (ownerHubs.length === 1) {
      return {
        hub: ownerHubs[0],
        lockedByLiveHub: true,
        ownerPid: ownerHubs[0].pid ?? lock.ownerPid,
        liveHubCount: liveHubs.length,
        ownerState: lock.state,
        defer: false,
      };
    }
    return {
      hub: null,
      lockedByLiveHub: true,
      ownerPid: lock.aliveOwnerPids[0] ?? lock.ownerPid,
      liveHubCount: liveHubs.length,
      ownerState: lock.state,
      defer: true,
    };
  }
  return {
    hub: null,
    lockedByLiveHub: false,
    ownerPid: lock.ownerPid,
    liveHubCount: liveHubs.length,
    ownerState: lock.state,
    defer: false,
  };
}

function parseAddressPort(address: string): number | null {
  const value = asString(address);
  if (!value) return null;
  const match = value.match(/:(\d+)(?:\/)?$/);
  return match ? positiveInt(match[1]) : null;
}

/**
 * Resolve this process's LS instance identity.
 *
 * Order: explicit conversation ownership, host-provided LS address, then a
 * live hub whose pid matches a bounded ancestor chain (a shell/node shim may
 * sit between this MCP server and `language_server`). A sole unrelated live
 * hub is deliberately NOT adopted: that would bind this window to another
 * window's LS. The final fallback is a deterministic parent-pid window scope.
 */
export function resolveLsIdentity(
  options: ResolveHubTargetOptions & {
    env?: Record<string, string | undefined>;
    ppid?: number;
    allowPresenceOwner?: boolean;
  } = {},
): LsIdentity {
  const env = options.env ?? process.env;
  const hubs = injectedLiveHubs(options) ?? listHubs(options);
  const envPort = parseAddressPort(asString(env.ANTIGRAVITY_LS_ADDRESS));
  const envPid = positiveInt(env.ANTIGRAVITY_LS_PID);
  const ppid = positiveInt(options.ppid) ?? process.ppid;
  const projectRoot = asString(options.projectRoot ?? env.ANTIGRAVITY_PROJECT_ID) || null;
  const envScopePid = envPid ?? ppid ?? null;
  const envIdentity =
    envPort !== null || envPid !== null
      ? {
          scopeKey:
            envPort !== null
              ? `ls:${envScopePid ?? "unknown"}:${envPort}`
              : envScopePid !== null
                ? `pid:${envScopePid}`
                : "ls:unknown",
          pid: envScopePid,
          httpPort: envPort,
          httpsPort: null,
          lsVersion: null,
          hubFile: null,
        }
      : null;
  const ancestors = ancestorPids(ppid, {
    ...(options.parentPidResolver
      ? { parentPidResolver: options.parentPidResolver }
      : {}),
    maxHops: options.ancestorHops ?? 8,
  });
  const hubForAncestor = (): LsHubInfo | null => {
    for (const pid of ancestors) {
      const match = hubs.find((entry) => entry.pid === pid);
      if (match) return match;
    }
    return null;
  };
  const conversationId =
    asString(options.conversationId ?? env.ANTIGRAVITY_CONVERSATION_ID) || null;

  let hub: LsHubInfo | null = null;
  let ownerDeferred = false;
  if (conversationId && options.allowPresenceOwner !== false) {
    const owner = resolveConversationOwnerHub(conversationId, options);
    hub = owner.hub;
    ownerDeferred = owner.defer;
  }
  if (!hub && ownerDeferred) {
    // Ownership is unprovable (lock held by an unknown PID or the probe failed).
    // Only an explicit self identity may be trusted; never another hub.
    hub = findLiveHub({ pid: envPid, httpPort: envPort }, hubs);
    if (!hub && envIdentity) return envIdentity;
    if (!hub) hub = hubForAncestor();
    if (!hub) {
      const fallbackPid = ppid ?? null;
      return {
        scopeKey: fallbackPid ? `pid:${fallbackPid}` : "ls:unknown",
        pid: fallbackPid,
        httpPort: null,
        httpsPort: null,
        lsVersion: null,
        hubFile: null,
      };
    }
  }
  if (!hub && envIdentity) {
    hub = findLiveHub({ pid: envPid, httpPort: envPort }, hubs);
    // The host-provided identity is authoritative even when no descriptor is
    // visible; an unrelated ancestor hub must never steal this window.
    if (!hub) return envIdentity;
  }
  if (!hub) {
    hub = hubForAncestor();
  }
  // A sole live hub (or a project-matching hub) is not proof of ownership:
  // adopting it would bind this window to another window's LS. Only env,
  // presence ownership, or a positive ancestor match may identify the hub.

  if (hub) {
    const scopeKey =
      hub.httpPort > 0
        ? `ls:${hub.pid ?? "unknown"}:${hub.httpPort}`
        : `pid:${hub.pid ?? ppid}`;
    return {
      scopeKey,
      pid: hub.pid,
      httpPort: hub.httpPort,
      httpsPort: hub.httpsPort,
      lsVersion: hub.lsVersion,
      hubFile: hub.hubFile,
    };
  }
  const fallbackPid = envPid ?? ppid ?? null;
  // No hub identity is available. The verified `ls:<pid>:<port>` scope can only
  // come from env, but a hubless process still needs a *distinct* key: two
  // unrelated hubless windows must not share one `by_scope` slot (that would
  // let either one steal the other's wake binding). The deterministic
  // `pid:<ppid>` fallback is stable for this window and is honoured by
  // `isKnownWindowScopeKey`; it is never promoted to a verified LS scope.
  // Project roots are intentionally not part of the key either; a window that
  // switches projects keeps its LS scope.
  const scopeKey = envPort !== null
    ? `ls:${envPid ?? ppid ?? "unknown"}:${envPort}`
    : fallbackPid !== null
      ? `pid:${fallbackPid}`
      : "ls:unknown";
  return {
    scopeKey,
    pid: fallbackPid,
    httpPort: envPort,
    httpsPort: null,
    lsVersion: null,
    hubFile: null,
  };
}

/**
 * Capture the dispatch-time LS identity for a job.
 *
 * The CSRF token is deliberately absent from `OriginLs`: it must be re-read
 * from the live hub descriptor when a wake is actually delivered.
 */
export function captureOriginLs(
  options: ResolveHubTargetOptions & {
    env?: Record<string, string | undefined>;
    ppid?: number;
    now?: () => number;
  } = {},
): OriginLs | null {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now() / 1000);
  const hubs = injectedLiveHubs(options) ?? listHubs(options);
  const envPort = parseAddressPort(asString(env.ANTIGRAVITY_LS_ADDRESS));
  const envPid = positiveInt(env.ANTIGRAVITY_LS_PID);
  const ppid = positiveInt(options.ppid) ?? process.ppid;
  const conversationId =
    asString(options.conversationId ?? env.ANTIGRAVITY_CONVERSATION_ID) || null;
  const projectRoot =
    asString(options.projectRoot ?? env.ANTIGRAVITY_PROJECT_ID) || null;
  const projectId =
    asString(options.projectId ?? env.ANTIGRAVITY_PROJECT_ID) || projectRoot;
  const envOrigin: OriginLs | null =
    envPort !== null
      ? {
          pid: envPid,
          http_port: envPort,
          https_port: null,
          hub_file: null,
          ls_version: null,
          project_id: projectId,
          workspace: projectRoot,
          captured_at: now(),
        }
      : null;

  let hub: LsHubInfo | null = null;
  let ownerDeferred = false;
  if (conversationId) {
    const owner = resolveConversationOwnerHub(conversationId, options);
    hub = owner.hub;
    ownerDeferred = owner.defer;
  }
  if (!hub && ownerDeferred) {
    // Never persist another hub's origin when ownership cannot be proven.
    // Only the exact self identity (env address/pid or parent pid) is safe.
    hub = findLiveHub({ pid: envPid, httpPort: envPort }, hubs);
    if (!hub && envOrigin) return envOrigin;
    if (!hub && ppid) hub = hubs.find((entry) => entry.pid === ppid) ?? null;
    if (!hub) return null;
  }
  if (!hub) hub = findLiveHub({ pid: envPid, httpPort: envPort }, hubs);
  // The host-provided address is authoritative even when no descriptor is
  // visible; an unrelated ancestor hub must never steal this window.
  if (!hub && envOrigin) return envOrigin;
  if (!hub && ppid) hub = hubs.find((entry) => entry.pid === ppid) ?? null;
  if (!hub && (projectRoot || projectId)) {
    const matches = hubs.filter((entry) =>
      hubMatchesProject(entry, projectId, projectRoot),
    );
    if (matches.length === 1) hub = matches[0];
  }
  if (!hub && hubs.length === 1) hub = hubs[0];

  if (hub) {
    return {
      pid: hub.pid,
      http_port: hub.httpPort,
      https_port: hub.httpsPort,
      hub_file: hub.hubFile,
      ls_version: hub.lsVersion,
      project_id: projectId,
      workspace: projectRoot ?? hub.workspace,
      captured_at: now(),
    };
  }
  return null;
}

/**
 * Resolve the LS connection from explicit env vars first, then the hub file.
 * Returns `null` when no server is reachable — callers must silently no-op.
 */
export function resolveLsConnection(
  env: Record<string, string | undefined> = process.env,
  daemonDir?: string,
): LsConnection | null {
  const address = normalizeLoopbackUrl(asString(env.ANTIGRAVITY_LS_ADDRESS));
  const token = asString(env.ANTIGRAVITY_CSRF_TOKEN);
  if (address && token) return { address, token };
  const hub = readHub(daemonDir);
  if (!hub) return null;
  return {
    address: `http://127.0.0.1:${hub.httpPort}`,
    token: hub.csrfToken,
  };
}

/** Build a Connect/JSON endpoint URL for the product ConversationService. */
export function conversationServiceUrl(address: string, method: string): string {
  const trimmed = normalizeLoopbackUrl(address).replace(/\/+$/, "");
  const base = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return `${base}/product.v1.ConversationService/${method}`;
}

/** Fill in optional hub metadata for a minimal `{httpPort, csrfToken}` input. */
export function normalizeHub(hub: LsHubInput): LsHubInfo {
  return {
    httpPort: positiveInt(hub.httpPort) ?? 0,
    csrfToken: asString(hub.csrfToken),
    pid: positiveInt(hub.pid),
    httpsPort: positiveInt(hub.httpsPort),
    lsVersion: asString(hub.lsVersion) || null,
    hubFile: asString(hub.hubFile) || null,
    projectId: asString(hub.projectId) || null,
    workspace: asString(hub.workspace) || null,
  };
}

/** Re-read a hub descriptor (fresh CSRF) and verify its pid is still alive. */
export function refreshHub(
  hub: Partial<LsHubInfo> | null | undefined,
  options: { isPidAlive?: (pid: number) => boolean } = {},
): LsHubInfo | null {
  if (!hub) return null;
  const file = asString(hub.hubFile);
  if (file) {
    const fresh = readHubFile(file);
    if (!fresh) return null;
    const alive = (options.isPidAlive ?? pidAlive)(fresh.pid ?? 0);
    return fresh.pid !== null && !alive ? null : fresh;
  }
  const httpPort = positiveInt(hub.httpPort);
  const csrfToken = asString(hub.csrfToken);
  if (httpPort === null || !csrfToken) return null;
  const pid = positiveInt(hub.pid);
  if (pid !== null && !(options.isPidAlive ?? pidAlive)(pid)) return null;
  return {
    httpPort,
    csrfToken,
    pid,
    httpsPort: positiveInt(hub.httpsPort),
    lsVersion: asString(hub.lsVersion) || null,
    hubFile: null,
    projectId: null,
    workspace: null,
  };
}
