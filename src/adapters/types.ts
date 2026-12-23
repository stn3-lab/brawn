// Host integration contracts shared by the Daemon and its adapters.

import type { SidebarTitleStyle } from "../../shared/contracts/cockpit";
import { asString } from "../shared/utils";

export const BRAIN_RPC_TIMEOUT_MS = 400;
export const BRAIN_RPC_CACHE_MS = 1_500;

/** Sidebar decoration state for one conversation. */
export interface SidebarTitleState {
  runningCount: number;
  /** Unresolved failures only; resolved history must not light the red badge. */
  failedCount: number;
  /** Sorted unique job IDs for the unresolved failures counted in `failedCount`. */
  failedJobIds?: readonly string[];
  /** Unconfirmed completion notifications waiting in the inbox. */
  pendingCount?: number;
  needsAttention?: boolean;
  /** Prefix style (`emoji` by default; `symbols` for pure Unicode characters). */
  style?: SidebarTitleStyle;
}

/** Structured main-brain snapshot returned for one conversation. */
export interface BrainStateSnapshot {
  conversation_id: string;
  brain_active: boolean;
  source: string;
  reason: string | null;
  updated_at: string;
}

/** Lifecycle event forwarded by a host hook. */
export interface HostHookEvent {
  event: "stop" | "pre_invocation" | "session_start" | "tool_use";
  conversationId?: string;
  projectRoot?: string;
  payload?: Record<string, unknown>;
  timestamp?: number;
}

/** Outcome of one wake-message delivery attempt via `HostAdapter.sendWakeMessage`. */
export interface WakeDeliveryResult {
  ok: boolean;
  via: string;
  error?: string;
}

/** Outcome of one hub-targeted wake injection attempt. */
export interface WakeSendResult {
  ok: boolean;
  detail: string;
}

/** Conversation turn snapshot captured at dispatch time for interjection detection. */
export interface WakeAnchor {
  user_turns: number;
  /**
   * Latest *parsed* USER_INPUT timestamp, or null when the transcript has user
   * turns but none of them carry a usable timestamp. Never filled with the
   * read-time clock: a fake timestamp makes a later read look "advanced".
   */
  last_user_ts: number | null;
  step_count: number;
  captured_at: number;
  /** False when the transcript could not be read reliably. */
  reliable?: boolean;
}

/** Dispatch-time host endpoint metadata persisted in `meta.json` (never secrets). */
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

/** Window/host-process identity used to isolate conversation bindings per window. */
export interface LsIdentity {
  scopeKey: string;
  pid: number | null;
  httpPort: number | null;
  httpsPort: number | null;
  lsVersion: string | null;
  hubFile: string | null;
}

/** Live loopback hub descriptor used for owner-aware wake routing. */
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

export type ConversationDbState = "absent" | "unreadable" | "available";

export interface ConversationDbHead {
  path: string;
  state: ConversationDbState;
  /** `node:sqlite`, the read-only CLI fallback, or null. */
  reader: "node:sqlite" | "sqlite3" | null;
  available: boolean;
  stepCount: number;
  maxStepIndex: number;
  /** Newest mtime of the DB and its WAL file, epoch seconds. */
  activityAt: number;
  error: string | null;
}

export interface ConversationTranscriptHead {
  path: string;
  available: boolean;
  size: number;
  mtime: number;
}

export interface ConversationStepHead {
  conversationId: string;
  db: ConversationDbHead;
  transcript: ConversationTranscriptHead;
  /** DB is the authoritative baseline; transcript alone is informational. */
  authoritative: boolean;
}

export interface ConversationStepHeadOptions {
  agyDataDir?: string | null;
  antigravityDir?: string | null;
  dbPath?: string | null;
  transcriptPath?: string | null;
  readDb?: boolean;
  forceSqlite3?: boolean;
  disableNodeSqlite?: boolean;
}

export interface ResolveWakeTargetOptions {
  daemonDir?: string;
  presenceDir?: string | null;
  agyDataDir?: string | null;
  liveHubs?: LsHubInput[] | null;
  originLs?: OriginLs | OriginLs[] | null;
  projectRoot?: string | null;
  projectId?: string | null;
  workspace?: string | null;
  isPidAlive?: (pid: number) => boolean;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  now?: () => number;
}

export interface ResolveWindowIdentityOptions {
  env?: Record<string, string | undefined>;
  conversationId?: string | null;
  projectRoot?: string | null;
  daemonDir?: string;
  agyDataDir?: string | null;
  presenceDir?: string | null;
  ppid?: number;
  isPidAlive?: (pid: number) => boolean;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  allowPresenceOwner?: boolean;
}

export interface ConversationRunStateQueryOptions {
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

export interface SendWakeHubOptions {
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  hub?: LsHubInput | null;
  daemonDir?: string;
}

export interface SendWakeMessageOptions {
  conversationId: string;
  message: string;
  title?: string;
  projectId?: string;
}

export interface StartConversationOptions {
  message: string;
  model?: string;
  title?: string;
  projectId?: string;
}

export interface HostPathOptions {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform | string;
}

export interface HostWakeVerifyOptions {
  conversationId: string;
  wakeToken: string;
  dataDir?: string;
}

export interface HostWakeVerifyResult {
  verified: boolean;
  reason: string;
}

/** Declarative feature capabilities exposed by a host adapter. */
export interface HostCapabilities {
  readonly supportsSidecar: boolean;
  readonly supportsNativeWake: boolean;
  readonly supportsContextTelemetry: boolean;
  readonly supportsSidebarTitle: boolean;
  readonly supportsHookInjection: boolean;
}

export const DEFAULT_HOST_CAPABILITIES: Readonly<HostCapabilities> = Object.freeze({
  supportsSidecar: false,
  supportsNativeWake: false,
  supportsContextTelemetry: false,
  supportsSidebarTitle: false,
  supportsHookInjection: false,
});

/** Return an adapter's declared capabilities, defaulting omitted fields to false. */
export function getHostCapabilities(
  adapter?: Pick<HostAdapter, "capabilities"> | null,
): HostCapabilities {
  return adapter?.capabilities ?? DEFAULT_HOST_CAPABILITIES;
}

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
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

/** Construct an empty absent conversation step head for hosts without step-head probes. */
export function emptyConversationStepHead(conversationId: string): ConversationStepHead {
  return {
    conversationId,
    db: {
      path: "",
      state: "absent",
      reader: null,
      available: false,
      stepCount: 0,
      maxStepIndex: -1,
      activityAt: 0,
      error: null,
    },
    transcript: { path: "", available: false, size: 0, mtime: 0 },
    authoritative: false,
  };
}

/** True when the user has sent a new message since `baseline` was captured. */
export function wakeAnchorAdvanced(
  baseline: WakeAnchor | null | undefined,
  current: WakeAnchor | null | undefined,
): boolean {
  if (!baseline || !current) {
    return false;
  }
  if (baseline.reliable === false || current.reliable === false) {
    return false;
  }
  const baselineTurns = Number(baseline.user_turns) || 0;
  const currentTurns = Number(current.user_turns) || 0;
  if (currentTurns > baselineTurns) {
    return true;
  }
  const baselineTs =
    typeof baseline.last_user_ts === "number" && Number.isFinite(baseline.last_user_ts)
      ? baseline.last_user_ts
      : null;
  const currentTs =
    typeof current.last_user_ts === "number" && Number.isFinite(current.last_user_ts)
      ? current.last_user_ts
      : null;
  if (baselineTs !== null && currentTs !== null && currentTs > baselineTs + 0.001) {
    return true;
  }
  return false;
}

/** True when the DB or transcript moved past the captured baseline. */
export function conversationHeadAdvanced(
  baseline: ConversationStepHead,
  current: ConversationStepHead,
): boolean {
  if (baseline.db.available && current.db.available) {
    return (
      current.db.stepCount > baseline.db.stepCount ||
      current.db.maxStepIndex > baseline.db.maxStepIndex
    );
  }
  if (baseline.transcript.available && current.transcript.available) {
    return (
      current.transcript.size > baseline.transcript.size ||
      current.transcript.mtime > baseline.transcript.mtime + 0.001
    );
  }
  return false;
}

/** Host-neutral CSRF/secret redaction fallback for wake logs and audits. */
export function scrubGenericWakeDetail(
  text: string,
  secrets: Array<string | null | undefined> = [],
): string {
  let value = String(text ?? "");
  for (const secret of secrets) {
    const token = typeof secret === "string" ? secret.trim() : "";
    if (token.length >= 4) value = value.split(token).join("[redacted]");
  }
  return value
    .replace(/((?:[A-Z0-9_]+_)?CSRF_TOKEN\s*[=:]\s*)[^\s"'`]+/gi, "$1[redacted]")
    .replace(
      /((?:x-[a-z0-9-]+-csrf-token|csrf-token|csrfToken)\s*[:=]\s*)[^\s"',;}]+/gi,
      "$1[redacted]",
    );
}

/** Host boundary consumed by the Daemon core. */
export interface HostAdapter {
  readonly name: string;
  readonly capabilities?: HostCapabilities;

  isAvailable(): boolean;

  /** Resolve the host's per-user data root (e.g. `~/.gemini/antigravity`), or null when host-agnostic. */
  resolveDataDir?(options?: HostPathOptions): string | null;

  /** Resolve the host CLI's per-user data root, or null when unsupported. */
  resolveCliDataDir?(options?: HostPathOptions): string | null;

  /** Resolve a conversation's transcript file path under the host data root. */
  getTranscriptPath?(conversationId: string, dataDir?: string): string | null;

  /** Resolve a conversation's transcript file path under an explicit artifact/brain directory. */
  getTranscriptPathInBrainDir?(brainDir: string, conversationId: string): string | null;

  /** True when a path points inside the host's internal artifact/brain store. */
  isHostArtifactPath?(
    candidatePath: string,
    options?: { brainOnly?: boolean },
  ): boolean;

  /** Canonical internal artifact/brain roots for this host. */
  resolveArtifactRoots?(options?: HostPathOptions): string[];

  /** Inspect a host conversation presence lock when supported. */
  inspectPresenceLock?(
    conversationId: string,
    dataDir?: string,
  ): {
    state: "absent" | "unheld" | "held" | "advisory" | "indeterminate";
    aliveOwnerPids: number[];
  };

  /** Capture a dispatch-time conversation wake anchor when supported. */
  readWakeAnchor?(
    conversationId: string,
    options?: { dataDir?: string; nowSec?: number },
  ): WakeAnchor | null;

  /** Capture host-specific dispatch-time origin context (never containing secrets). */
  captureOriginContext?(
    options?: Record<string, unknown>,
  ): OriginLs | null;

  /** Resolve this process's host window/scope identity. */
  resolveWindowIdentity?(
    options?: ResolveWindowIdentityOptions,
  ): LsIdentity;

  /** Resolve the single live hub owning a conversation for wake delivery. */
  resolveWakeTarget?(
    conversationId: string,
    options?: ResolveWakeTargetOptions,
  ): Promise<HubTargetResolution>;

  /** Read the conversation's step-head baseline for wake verification and freshness. */
  readConversationStepHead?(
    conversationId: string,
    options?: ConversationStepHeadOptions,
  ): ConversationStepHead;

  /** Query the host's authoritative conversation run state (true=running, false=idle, null=unknown). */
  queryConversationRunState?(
    conversationId: string | null | undefined,
    options?: ConversationRunStateQueryOptions,
  ): Promise<boolean | null>;

  /** Clear any short-lived host run-state RPC cache. */
  clearBrainRpcCache?(): void;

  /** Check whether a delivered wake marker landed in the host conversation. */
  verifyWakeDelivery?(
    options: HostWakeVerifyOptions,
  ): Promise<HostWakeVerifyResult> | HostWakeVerifyResult;

  /** Inject one wake message targeting a resolved host hub. */
  sendWakeToHub?(
    conversationId: string,
    message: string,
    options?: SendWakeHubOptions,
  ): Promise<WakeSendResult>;

  /** Scrub host secrets from wake error/audit strings. */
  scrubWakeDetail?(
    text: string,
    secrets?: Array<string | null | undefined>,
  ): string;

  sendWakeMessage(opts: SendWakeMessageOptions): Promise<WakeDeliveryResult>;

  startConversation?(
    opts: StartConversationOptions,
  ): Promise<Record<string, unknown>>;

  getConversationMetadata?(
    conversationId: string,
  ): Promise<Record<string, unknown> | null>;

  updateSidebarTitle(
    conversationId: string,
    state: SidebarTitleState,
  ): Promise<void>;

  getBrainState(conversationId: string): Promise<BrainStateSnapshot | null>;

  handleHookEvent(event: HostHookEvent): Promise<void>;

  /** Apply pending sidebar decorations before shutdown. */
  flushSidebarTitles?(): Promise<void>;

  /** Remove every managed status prefix this adapter applied. */
  clearSidebarTitles?(conversationIds?: readonly string[]): Promise<void>;

  /** Conversations currently carrying a managed status prefix (if known). */
  listDecoratedConversations?(): string[];

  dispose(): Promise<void> | void;
}
