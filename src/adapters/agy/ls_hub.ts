// Antigravity Language Server discovery, presence-lock ownership, and LS RPC
// shared by the notifier, cockpit brain detector, adapter, and binding store.
//
// Every running LS writes a loopback hub descriptor (`daemon/hub_*.json`) with
// its pid, HTTP/HTTPS ports, version, and CSRF token. Multiple windows mean
// multiple live hubs; this module resolves the one owning hub via
// `presence/<conversationId>.lock`. CSRF tokens are never persisted outside
// descriptors and are re-read at the moment of use.

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import { asString, isDict, isPidAlive } from "../../shared/utils";
import { loopbackRequest } from "../../wake/loopback_http";
import {
  normalizeLoopbackUrl,
  resolveAntigravityDaemonDir,
  resolveAntigravityDataDir,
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

type HubResolutionReason =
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

interface LsHubDiscoveryOptions {
  daemonDir?: string;
  /** Liveness probe, injectable for unit tests. */
  isPidAlive?: (pid: number) => boolean;
  /** Include descriptors whose pid is dead (diagnostics/tests). */
  includeDead?: boolean;
}

interface LsPresenceOptions {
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

interface ResolveHubTargetOptions extends LsHubDiscoveryOptions, LsPresenceOptions {
  /** Inject discovered hubs directly (tests/embedding hosts). */
  liveHubs?: LsHubInput[] | null;
  conversationId?: string | null;
  originLs?: OriginLs | OriginLs[] | null;
  projectRoot?: string | null;
  projectId?: string | null;
  workspace?: string | null;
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

type PresenceLockState =
  | "absent"
  | "unheld"
  | "held"
  | "advisory"
  | "indeterminate";

interface PresenceLockInspection {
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

interface ConversationRunStateQueryOptions {
  stateDir?: string | null;
  env?: Record<string, string | undefined>;
  rpcResult?: boolean | null;
  agyDataDir?: string | null;
  agy_data_dir?: string | null;
  antigravityDir?: string | null;
  antigravity_dir?: string | null;
  daemonDir?: string | null;
  presenceDir?: string | null;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  isPidAlive?: (pid: number) => boolean;
}

export const BRAIN_RPC_TIMEOUT_MS = 400;
export const BRAIN_RPC_CACHE_MS = 1_500;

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

function defaultParentPid(pid: number): number | null {
  const current = positiveInt(pid);
  if (current === null) return null;
  if (PARENT_PID_CACHE.has(current)) return PARENT_PID_CACHE.get(current) ?? null;
  let parent: number | null = null;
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
function ancestorPids(
  pid: number | null | undefined,
  options: { parentPidResolver?: (pid: number) => number | null; maxHops?: number } = {},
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
    try { current = positiveInt(parentOf(current)); } catch { current = null; }
  }
  return chain;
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
    projectId: asString(raw.projectId ?? raw.project_id ?? raw.project_root) || null,
    workspace: asString(raw.workspace ?? raw.workspacePath ?? raw.workspace_path ?? raw.cwd ?? raw.projectRoot) || null,
  };
}

function readHubFile(hubFile: string): LsHubInfo | null {
  try { return hubFromDescriptor(JSON.parse(fs.readFileSync(hubFile, "utf8")), hubFile); } catch { return null; }
}

function compareLsVersion(left: string | null | undefined, right: string | null | undefined): number {
  const parse = (v: string | null | undefined): number[] =>
    asString(v).split(/[^0-9]+/).filter(Boolean).map((p) => Number(p) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

function hubMtime(hub: LsHubInfo): number {
  try { return hub.hubFile ? fs.statSync(hub.hubFile).mtimeMs : 0; } catch { return 0; }
}

function compareHubsFreshness(left: LsHubInfo, right: LsHubInfo): number {
  return compareLsVersion(right.lsVersion, left.lsVersion) || hubMtime(right) - hubMtime(left);
}

/** Discover every hub descriptor and keep only live processes by default, ordered newest-first. */
export function listHubs(
  daemonDirOrOptions: string | LsHubDiscoveryOptions = {},
  maybeOptions: LsHubDiscoveryOptions = {},
): LsHubInfo[] {
  const options: LsHubDiscoveryOptions =
    typeof daemonDirOrOptions === "string"
      ? { ...maybeOptions, daemonDir: daemonDirOrOptions }
      : { ...daemonDirOrOptions, ...maybeOptions };
  const daemonDir = options.daemonDir ?? defaultDaemonDir();
  const alive = options.isPidAlive ?? isPidAlive;
  let names: string[];
  try {
    names = fs.readdirSync(daemonDir).filter((n) => n.startsWith("hub_") && n.endsWith(".json"));
  } catch {
    return [];
  }
  const hubs: LsHubInfo[] = [];
  for (const name of names.sort()) {
    const hub = readHubFile(path.join(daemonDir, name));
    if (!hub || (hub.pid !== null && !alive(hub.pid) && options.includeDead !== true)) continue;
    hubs.push(hub);
  }
  return hubs.sort(compareHubsFreshness);
}

function findLiveHub(
  identity: { pid?: number | null; httpPort?: number | null; httpsPort?: number | null } | null | undefined,
  hubs: LsHubInfo[],
): LsHubInfo | null {
  if (!identity) return null;
  const pid = positiveInt(identity.pid);
  if (pid !== null) return hubs.find((hub) => hub.pid === pid) ?? null;
  const httpPort = positiveInt(identity.httpPort);
  if (httpPort !== null) {
    const byHttp = hubs.find((hub) => hub.httpPort === httpPort);
    if (byHttp) return byHttp;
  }
  const httpsPort = positiveInt(identity.httpsPort);
  return httpsPort !== null ? (hubs.find((hub) => hub.httpsPort === httpsPort) ?? null) : null;
}

/** Backwards-compatible first-live-hub reader (with pid filtering). */
export function readHub(daemonDir = defaultDaemonDir()): LsHubInfo | null {
  return listHubs({ daemonDir })[0] ?? null;
}

interface LockOwnerProbe {
  ok: boolean;
  pids: number[];
  error: string | null;
  degraded: boolean;
}

function probeLockOwners(
  lockFile: string,
  options: LsPresenceOptions,
): LockOwnerProbe {
  try {
    if (options.lockOwnerPidsResolver) {
      const result = options.lockOwnerPidsResolver(lockFile);
      return {
        ok: result.ok,
        pids: (Array.isArray(result.pids) ? result.pids : [])
          .map((pid) => positiveInt(pid))
          .filter((pid): pid is number => pid !== null),
        error: result.error ?? null,
        degraded: false,
      };
    }
    if (options.lockOwnerResolver) {
      const raw = options.lockOwnerResolver(lockFile);
      const pids = (Array.isArray(raw) ? raw : [raw])
        .map((pid) => positiveInt(pid))
        .filter((pid): pid is number => pid !== null);
      return { ok: true, pids, error: null, degraded: false };
    }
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
    return {
      ok: false,
      pids: [],
      error: error instanceof Error ? error.message : String(error),
      degraded: false,
    };
  }
}

/**
 * Inspect `presence/<cid>.lock` and resolve every pid holding it open.
 *
 * Callers must fail closed on `indeterminate` and on multi-hub `advisory`.
 */
export function inspectPresenceLock(
  conversationId: string,
  options: LsPresenceOptions = {},
): PresenceLockInspection {
  const id = asString(conversationId);
  const lockFile = path.join(
    options.presenceDir || path.join(options.agyDataDir ?? defaultAgyDataDir(), "presence"),
    `${id}.lock`,
  );
  let exists = false;
  try { exists = fs.existsSync(lockFile); } catch { exists = false; }
  if (!exists) {
    return {
      conversationId: id, lockFile, state: "absent", exists: false,
      ownerPid: null, ownerPids: [], aliveOwnerPids: [], ownerAlive: false, degraded: false, error: null,
    };
  }
  const probe = probeLockOwners(lockFile, options);
  const alive = options.isPidAlive ?? isPidAlive;
  const aliveOwnerPids = probe.pids.filter((pid) => alive(pid));
  const state: PresenceLockState = !probe.ok
    ? "indeterminate"
    : probe.degraded ? "advisory" : probe.pids.length === 0 ? "unheld" : "held";
  return {
    conversationId: id, lockFile, state, exists: true,
    ownerPid: probe.pids[0] ?? null, ownerPids: probe.pids, aliveOwnerPids,
    ownerAlive: aliveOwnerPids.length > 0, degraded: probe.degraded, error: probe.error,
  };
}

function normalizeOrigins(
  origin: OriginLs | OriginLs[] | null | undefined,
): OriginLs[] {
  if (!origin) return [];
  return (Array.isArray(origin) ? origin : [origin]).filter(
    (entry): entry is OriginLs => isDict(entry),
  );
}

function hubMatchesProject(
  hub: LsHubInfo,
  projectId: string | null,
  workspace: string | null,
): boolean {
  const wanted = [projectId, workspace].filter(
    (value): value is string => Boolean(value && value.trim()),
  );
  const have = [hub.projectId, hub.workspace].filter(
    (value): value is string => Boolean(value && value.trim()),
  );
  if (wanted.length === 0 || have.length === 0) return false;
  const norm = (value: string): string =>
    path.normalize(value).replace(/\\/g, "/").replace(/\/+$/, "");
  for (const want of wanted.map(norm)) {
    for (const value of have.map(norm)) {
      if (
        value === want ||
        value.startsWith(`${want}/`) ||
        want.startsWith(`${value}/`)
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

function injectedLiveHubs(options: ResolveHubTargetOptions): LsHubInfo[] | null {
  if (!Array.isArray(options.liveHubs)) return null;
  return options.liveHubs.map((hub) => normalizeHub(hub)).sort(compareHubsFreshness);
}

function pushUniqueHub(list: LsHubInfo[], hub: LsHubInfo | null): void {
  if (
    hub &&
    !list.some((entry) => entry.pid === hub.pid && entry.httpPort === hub.httpPort)
  ) {
    list.push(hub);
  }
}

interface LockHubMatch {
  hub: LsHubInfo | null;
  lockedByLiveHub: boolean;
  ownerPid: number | null;
  ownerState: PresenceLockState;
  defer: boolean;
  reason?: HubResolutionReason;
  detail?: string | null;
}

function matchLockOwnerHub(liveHubs: LsHubInfo[], lock: PresenceLockInspection): LockHubMatch {
  const base = { hub: null, lockedByLiveHub: false, ownerPid: lock.ownerPid, ownerState: lock.state, defer: false };
  if (lock.state === "indeterminate") {
    return { ...base, defer: true, reason: "owner_unknown", detail: lock.error ?? "presence lock ownership indeterminate" };
  }
  if (lock.state === "advisory") {
    const defer = liveHubs.length > 1;
    return {
      ...base,
      defer,
      ...(defer ? { reason: "owner_unknown" as const, detail: lock.error ?? "presence lock holder unavailable with multiple live hubs" } : {}),
    };
  }
  if (lock.state === "held" && lock.aliveOwnerPids.length > 0) {
    const ownerHubs: LsHubInfo[] = [];
    for (const pid of lock.aliveOwnerPids) pushUniqueHub(ownerHubs, liveHubs.find((e) => e.pid === pid) ?? null);
    if (ownerHubs.length === 1) {
      return {
        hub: ownerHubs[0],
        lockedByLiveHub: true,
        ownerPid: ownerHubs[0].pid ?? lock.ownerPid,
        ownerState: lock.state,
        defer: false,
        reason: "presence_lock",
        detail: lock.lockFile,
      };
    }
    return {
      hub: null,
      lockedByLiveHub: true,
      ownerPid: lock.aliveOwnerPids[0] ?? lock.ownerPid,
      ownerState: lock.state,
      defer: true,
      reason: ownerHubs.length === 0 ? "owner_hub_missing" : "ambiguous",
      detail: ownerHubs.length === 0 ? lock.lockFile : "presence lock held by multiple live hubs",
    };
  }
  return base;
}

/**
 * Resolve the only hub allowed to receive a conversation's wake/RPC.
 * Priority: presence lock > recorded `origin_ls` > workspace/project > single live hub.
 */
export async function resolveTargetHubsForConversation(
  conversationId: string,
  options: ResolveHubTargetOptions = {},
): Promise<HubTargetResolution> {
  const cid = asString(conversationId);
  const liveHubs = injectedLiveHubs(options) ?? listHubs(options);
  const lock = cid ? inspectPresenceLock(cid, options) : null;
  const ownerPid = lock?.ownerPid ?? null;
  const finish = (
    hub: LsHubInfo | null,
    reason: HubResolutionReason,
    detail: string | null = null,
    lockedByLiveHub = false,
    resolvedOwnerPid = ownerPid,
  ): HubTargetResolution =>
    decorateResolution({ hub, reason, ownerPid: resolvedOwnerPid, lockedByLiveHub, liveHubCount: liveHubs.length, detail });

  if (lock) {
    const owned = matchLockOwnerHub(liveHubs, lock);
    if (owned.reason) return finish(owned.hub, owned.reason, owned.detail ?? null, owned.lockedByLiveHub, owned.ownerPid);
  }

  const origins = normalizeOrigins(options.originLs);
  const originHubs: LsHubInfo[] = [];
  for (const origin of origins) {
    pushUniqueHub(
      originHubs,
      findLiveHub({ pid: positiveInt(origin.pid), httpPort: positiveInt(origin.http_port), httpsPort: positiveInt(origin.https_port) }, liveHubs),
    );
  }
  if (originHubs.length === 1) return finish(originHubs[0], "origin_ls");
  if (originHubs.length > 1) return finish(null, "ambiguous", "origin_ls matched multiple live hubs");

  const projectId = asString(options.projectId ?? origins.find((e) => e.project_id)?.project_id) || null;
  const workspace = asString(options.workspace ?? options.projectRoot ?? origins.find((e) => e.workspace)?.workspace) || null;
  const projectHubs = liveHubs.filter((hub) => hubMatchesProject(hub, projectId, workspace));
  if (projectHubs.length > 0) {
    return finish(projectHubs[0], "workspace", projectHubs.length > 1 ? "multiple hubs for workspace; freshest version" : null);
  }
  if (liveHubs.length === 1) return finish(liveHubs[0], "single_live");
  return finish(null, liveHubs.length === 0 ? "no_live_hub" : "ambiguous", liveHubs.length === 0 ? null : "multiple live hubs without ownership evidence");
}

/** Presence-only owner lookup used by synchronous paths. */
export function resolveConversationOwnerHub(
  conversationId: string,
  options: ResolveHubTargetOptions = {},
): {
  hub: LsHubInfo | null;
  lockedByLiveHub: boolean;
  ownerPid: number | null;
  liveHubCount: number;
  ownerState: PresenceLockState;
  defer: boolean;
} {
  const liveHubs = injectedLiveHubs(options) ?? listHubs(options);
  const match = matchLockOwnerHub(liveHubs, inspectPresenceLock(conversationId, options));
  return {
    hub: match.hub,
    lockedByLiveHub: match.lockedByLiveHub,
    ownerPid: match.ownerPid,
    liveHubCount: liveHubs.length,
    ownerState: match.ownerState,
    defer: match.defer,
  };
}

function parseAddressPort(address: string): number | null {
  const match = asString(address).match(/:(\d+)(?:\/)?$/);
  return match ? positiveInt(match[1]) : null;
}

interface WindowHubResolution {
  env: Record<string, string | undefined>;
  hubs: LsHubInfo[];
  envPort: number | null;
  envPid: number | null;
  ppid: number;
  hub: LsHubInfo | null;
  deferred: boolean;
  envOnly: boolean;
}

/**
 * Shared LS hub ownership lookup for both `resolveLsIdentity` and `captureOriginLs`.
 *
 * Order: presence lock (when allowed) > host env (`ANTIGRAVITY_LS_ADDRESS`/`PID`) >
 * parent/ancestor PID match. Authoritative env values short-circuit before
 * walking ancestors so an unrelated hub never steals this window.
 */
function resolveWindowHub(
  options: ResolveHubTargetOptions & {
    env?: Record<string, string | undefined>;
    ppid?: number;
  },
  mode: { allowPresenceOwner: boolean; matchAncestors: boolean; envNeedsPortOnly: boolean },
): WindowHubResolution {
  const env = options.env ?? process.env;
  const hubs = injectedLiveHubs(options) ?? listHubs(options);
  const envPort = parseAddressPort(asString(env.ANTIGRAVITY_LS_ADDRESS));
  const envPid = positiveInt(env.ANTIGRAVITY_LS_PID);
  const ppid = positiveInt(options.ppid) ?? process.ppid;
  const conversationId =
    asString(options.conversationId ?? env.ANTIGRAVITY_CONVERSATION_ID) || null;

  let hub: LsHubInfo | null = null;
  let deferred = false;
  if (conversationId && mode.allowPresenceOwner) {
    const owner = resolveConversationOwnerHub(conversationId, options);
    hub = owner.hub;
    deferred = owner.defer;
  }
  if (!hub) {
    hub = findLiveHub({ pid: envPid, httpPort: envPort }, hubs);
  }
  const hasAuthoritativeEnv = mode.envNeedsPortOnly
    ? envPort !== null
    : envPort !== null || envPid !== null;
  if (!hub && hasAuthoritativeEnv) {
    return { env, hubs, envPort, envPid, ppid, hub: null, deferred, envOnly: true };
  }
  if (!hub) {
    if (mode.matchAncestors) {
      const ancestors = ancestorPids(ppid, {
        ...(options.parentPidResolver
          ? { parentPidResolver: options.parentPidResolver }
          : {}),
        maxHops: options.ancestorHops ?? 8,
      });
      for (const pid of ancestors) {
        const match = hubs.find((entry) => entry.pid === pid);
        if (match) {
          hub = match;
          break;
        }
      }
    } else if (ppid) {
      hub = hubs.find((entry) => entry.pid === ppid) ?? null;
    }
  }
  return { env, hubs, envPort, envPid, ppid, hub, deferred, envOnly: false };
}

/**
 * Resolve this process's LS instance identity.
 *
 * A sole unrelated live hub is deliberately NOT adopted; without positive
 * ownership or ancestor proof we fall back to a deterministic `pid:<ppid>` scope.
 */
export function resolveLsIdentity(
  options: ResolveHubTargetOptions & {
    env?: Record<string, string | undefined>;
    ppid?: number;
    allowPresenceOwner?: boolean;
  } = {},
): LsIdentity {
  const resolved = resolveWindowHub(options, {
    allowPresenceOwner: options.allowPresenceOwner !== false,
    matchAncestors: true,
    envNeedsPortOnly: false,
  });
  if (resolved.hub) {
    const hub = resolved.hub;
    return {
      scopeKey: hub.httpPort > 0 ? `ls:${hub.pid ?? "unknown"}:${hub.httpPort}` : `pid:${hub.pid ?? resolved.ppid}`,
      pid: hub.pid, httpPort: hub.httpPort, httpsPort: hub.httpsPort, lsVersion: hub.lsVersion, hubFile: hub.hubFile,
    };
  }
  const fallbackPid = resolved.envPid ?? resolved.ppid ?? null;
  const httpPort = resolved.envOnly ? resolved.envPort : null;
  const scopeKey = httpPort !== null ? `ls:${fallbackPid ?? "unknown"}:${httpPort}` : fallbackPid !== null ? `pid:${fallbackPid}` : "ls:unknown";
  return { scopeKey, pid: fallbackPid, httpPort, httpsPort: null, lsVersion: null, hubFile: null };
}

/**
 * Capture the dispatch-time LS identity for a job (never persisting CSRF tokens).
 */
export function captureOriginLs(
  options: ResolveHubTargetOptions & {
    env?: Record<string, string | undefined>;
    ppid?: number;
    now?: () => number;
  } = {},
): OriginLs | null {
  const now = options.now ?? (() => Date.now() / 1000);
  const resolved = resolveWindowHub(options, {
    allowPresenceOwner: true,
    matchAncestors: false,
    envNeedsPortOnly: true,
  });
  const projectRoot =
    asString(options.projectRoot ?? resolved.env.ANTIGRAVITY_PROJECT_ID) || null;
  const projectId =
    asString(options.projectId ?? resolved.env.ANTIGRAVITY_PROJECT_ID) || projectRoot;

  if (resolved.envOnly) {
    return {
      pid: resolved.envPid,
      http_port: resolved.envPort,
      https_port: null,
      hub_file: null,
      ls_version: null,
      project_id: projectId,
      workspace: projectRoot,
      captured_at: now(),
    };
  }
  let hub = resolved.hub;
  if (!hub && !resolved.deferred) {
    if (projectRoot || projectId) {
      const matches = resolved.hubs.filter((entry) =>
        hubMatchesProject(entry, projectId, projectRoot),
      );
      if (matches.length === 1) hub = matches[0];
    }
    if (!hub && resolved.hubs.length === 1) hub = resolved.hubs[0];
  }
  if (!hub) return null;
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

/** Parse `GetConversation` runState into `true` (running), `false` (idle), or `null`. */
export function parseConversationRunState(payload: unknown): boolean | null {
  if (!isDict(payload)) return null;
  const state = isDict(payload.state) ? payload.state : payload;
  const runState = asString(
    state.runState ?? state.run_state ?? payload.runState ?? payload.run_state ?? payload.state,
  );
  if (runState === "RUN_STATE_RUNNING") return true;
  if (runState === "RUN_STATE_IDLE") return false;
  return null;
}

interface RpcCacheEntry {
  key: string;
  at: number;
  value: boolean | null;
}

let rpcCache: RpcCacheEntry | null = null;

/** Forget the short-lived `GetConversation` RPC cache. */
export function clearBrainRpcCache(): void {
  rpcCache = null;
}

function resolveConversationRpcTarget(
  env: Record<string, string | undefined>,
  conversationId: string,
  options: ConversationRunStateQueryOptions,
): { url: string; token: string; key: string } | null {
  const agyDataDir =
    asString(
      options.agyDataDir ??
        options.agy_data_dir ??
        options.antigravityDir ??
        options.antigravity_dir,
    ) || resolveAntigravityDataDir();
  const discovery = {
    daemonDir: asString(options.daemonDir) || path.join(agyDataDir, "daemon"),
    presenceDir:
      asString(options.presenceDir) || path.join(agyDataDir, "presence"),
    agyDataDir,
    isPidAlive: options.isPidAlive,
    lockOwnerResolver: options.lockOwnerResolver,
  };
  const owner = conversationId
    ? resolveConversationOwnerHub(conversationId, discovery)
    : { hub: null, lockedByLiveHub: false, defer: false };
  if (owner.defer) return null;
  let hub: LsHubInfo | null = owner.hub;
  if (!hub && !owner.lockedByLiveHub && conversationId) {
    const hubs = listHubs(discovery);
    if (hubs.length === 1) hub = hubs[0];
  }
  if (hub) {
    const address = `http://127.0.0.1:${hub.httpPort}`;
    return {
      url: conversationServiceUrl(address, "GetConversation"),
      token: hub.csrfToken,
      key: `${address}|${hub.csrfToken}`,
    };
  }
  if (owner.lockedByLiveHub) return null;
  const address = asString(env.ANTIGRAVITY_LS_ADDRESS);
  const token = asString(env.ANTIGRAVITY_CSRF_TOKEN);
  if (!address || !token) return null;
  return {
    url: conversationServiceUrl(address, "GetConversation"),
    token,
    key: `${address}|${token}`,
  };
}

/**
 * Query the Language Server `ConversationService/GetConversation` RPC for a
 * conversation's authoritative run state (cached for 1.5s).
 */
export async function queryConversationRunState(
  conversationId: string | null | undefined,
  options: ConversationRunStateQueryOptions = {},
): Promise<boolean | null> {
  if (options.rpcResult !== undefined) return options.rpcResult;
  const id = asString(conversationId);
  const config = id
    ? resolveConversationRpcTarget(options.env ?? process.env, id, options)
    : null;
  if (!id || !config) return null;
  const cacheKey = `${config.key}|${id}`;
  if (rpcCache && rpcCache.key === cacheKey && Date.now() - rpcCache.at <= BRAIN_RPC_CACHE_MS) {
    return rpcCache.value;
  }
  let result: boolean | null = null;
  try {
    const response = await loopbackRequest(config.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": config.token,
      },
      body: JSON.stringify({ conversationId: id }),
      timeoutMs: BRAIN_RPC_TIMEOUT_MS,
      signal:
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(BRAIN_RPC_TIMEOUT_MS)
          : undefined,
    });
    if (response.ok) {
      result = parseConversationRunState(await response.json().catch(() => null));
    }
  } catch {
    result = null;
  }
  rpcCache = { key: cacheKey, at: Date.now(), value: result };
  return result;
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
  const alive = options.isPidAlive ?? isPidAlive;
  const file = asString(hub.hubFile);
  if (file) {
    const fresh = readHubFile(file);
    if (!fresh) return null;
    return fresh.pid !== null && !alive(fresh.pid) ? null : fresh;
  }
  const httpPort = positiveInt(hub.httpPort);
  const csrfToken = asString(hub.csrfToken);
  if (httpPort === null || !csrfToken) return null;
  const pid = positiveInt(hub.pid);
  if (pid !== null && !alive(pid)) return null;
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
