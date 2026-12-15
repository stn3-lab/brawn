/**
 * Cockpit contract types consumed by the panel.
 *
 * Identical wire shapes are re-exported from `shared/contracts/cockpit.ts`;
 * the remaining declarations are panel view models (camelCase, orb-aware).
 * Keep wire inputs typed against the shared contract so the two sides cannot
 * drift.
 */

import type {
  Brain,
  BrainHealthSummary,
  CockpitDoctorWire,
  CockpitFailureDiagnostics,
  CockpitLifecycle,
  CockpitSessionSource,
  ExecutorName,
  ExecutorReadiness,
  ExecutorReadinessReason,
} from "../../../../shared/contracts/cockpit";
import type { OrbModel } from "../../orbFamily";
import type { OrbState } from "../../orbs";
import type { OrbVendor } from "../../orbs";

// Identical wire shapes are re-exported from the single shared source of truth.
export type {
  Brain,
  BrainHealthSummary,
  CockpitBrainHealthSummary,
  CockpitBrainState,
  CockpitDoctorExecutorWire,
  CockpitDoctorSqliteMode,
  CockpitDoctorStorageWire,
  CockpitDoctorWakeStatus,
  CockpitDoctorWire,
  CockpitFailureCode,
  CockpitFailureDiagnostics,
  CockpitLifecycle,
  CockpitSessionSource,
  ExecutorName,
  ExecutorReadiness,
  ExecutorReadinessReason,
  FailureCode,
  FailureDiagnostics,
} from "../../../../shared/contracts/cockpit";

export type CockpitGranularity = "coarse" | "balanced" | "fine";
export type CockpitTone = "run" | "pass" | "warn" | "fail" | "queued" | "verify";
export type CockpitReviewStatus = "none" | "pending" | "approved" | "rejected";
export type CockpitUsageWindow = "5h" | "reset";

/**
 * Panel view model: the shared wire brain plus the camelCase aliases the views
 * consume. Only the aliases are UI-specific; the wire fields stay aligned.
 */
export interface CockpitBrain extends Omit<Brain, "source" | "active_subagents"> {
  brainActive: boolean;
  subagent_active: boolean;
  subagentActive: boolean;
  active_subagents: number;
  activeSubagents: number;
  source: string;
  health_summary: BrainHealthSummary;
}

export interface CockpitFile {
  path: string;
  additions: number;
  deletions: number;
  outside: boolean;
}

export interface CockpitReview {
  status: CockpitReviewStatus;
  summary: string;
  implementer: string;
  reviewer: string;
  /** True only when the backend recorded a genuinely cross-engine review. */
  crossReviewed: boolean;
}

export interface CockpitRecentSession {
  conversationId: string;
  title: string;
  updatedAt: number;
  jobCount: number;
  active: boolean;
  /** Project that owns the conversation; used for the cross-project tag. */
  projectRoot: string;
  projectName: string;
  /** Number of currently running subagents in this conversation (optional). */
  runningCount?: number;
  /** Number of unresolved attention alerts in this conversation (optional). */
  attentionCount?: number;
}

export interface CockpitSession {
  conversationId: string;
  title: string;
  scoped: boolean;
  source: CockpitSessionSource;
  /** Backend provenance only; the UI no longer locks a session on this flag. */
  pinned: boolean;
  /**
   * True while a manually opened (`+` menu) panel has no owning conversation.
   * The panel then paints a "waiting to bind" card instead of another
   * session's scorecard / Star Map / Git Graph.
   */
  unbound: boolean;
  /** Legacy wire field; Plan A keeps the unbound clock out of the panel. */
  openedAt: number | null;
  /** True when Brawn session orchestration is active for this conversation. */
  orchestrationEnabled?: boolean;
  /** Explicit per-session override (`true`/`false`), or `null` when inheriting default. */
  orchestrationExplicit?: boolean | null;
  recentSessions: CockpitRecentSession[];
}

export type CockpitPendingAutoReturnStatus =
  | "counting_down"
  | "waiting_idle"
  | "manual_held"
  | "manual_mode"
  | "manual_topic_switched"
  | "manual_paused";

export interface CockpitPendingCompletion {
  id: string;
  jobId: string;
  title: string;
  executor: string;
  completedAt: number | null;
  wakeDeferredAt: number | null;
  /** Plan A auto-return state (older payloads omit it → manual confirmation). */
  autoReturnStatus?: CockpitPendingAutoReturnStatus;
  /** Epoch milliseconds when the quiet countdown expires. */
  autoReturnAt?: number | null;
  /** Configured quiet grace window, echoed for accurate copy. */
  graceSec?: number;
  holdManual?: boolean;
  holdReason?:
    | "user_held"
    | "topic_switched"
    | "manual_mode"
    | "orchestration_paused"
    | null;
}

export interface CockpitAttention {
  active: boolean;
  code: string;
  sourceJobId: string;
  resolved: boolean;
  resolvedBy: string;
  resolvedByJobId: string;
  resolvedAt: number | null;
}

export interface CockpitExecutorStatus {
  name: string;
  available: boolean;
  path: string;
  version: string;
  isDefault: boolean;
  readiness?: ExecutorReadiness;
  readinessReason?: ExecutorReadinessReason | null;
  nativeOpenSupported?: boolean;
}

export interface CockpitComparisonMain {
  totalTokens: number;
  cachedTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  cacheHitRate: number | null;
  calls: number;
  hasData: boolean;
}

export interface CockpitComparisonSubagents {
  totalTokens: number;
  cachedTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  cacheHitRate: number | null;
  jobCount: number;
  toolCalls: number;
  hasData: boolean;
}

export interface CockpitSessionComparison {
  main: CockpitComparisonMain;
  subagents: CockpitComparisonSubagents;
}

export interface CockpitSessionScorecardExecutor {
  tasks: number;
  tokens: number;
  tokenShare: number;
}

export interface CockpitSessionScorecard {
  tasksTotal: number;
  tasksCompleted: number;
  tasksRunning: number;
  tasksFailed: number;
  subagentTokensTotal: number;
  subagentCachedTokens: number;
  subagentCacheHitRate: number;
  subagentToolCalls: number;
  subagentWallMs: number;
  byExecutor: {
    dsh: CockpitSessionScorecardExecutor;
    claude: CockpitSessionScorecardExecutor;
    codex: CockpitSessionScorecardExecutor;
    agy?: CockpitSessionScorecardExecutor;
  };
  brainContextTokens: number;
  brainContextLimit: number;
  brainUsedPct: number;
  offloadRatio: number;
  offloadRatioBasis: string;
  estimatedBrainTokensSaved: number;
  estimatedBrainTokensSavedBasis: string;
  pendingCompletionsCount: number;
  /** Equal-scale main-session vs subagent token/cache comparison. */
  comparison: CockpitSessionComparison;
}

/** One round of a resume/retry chain folded into a single topology node. */
export interface CockpitAttempt extends CockpitFailureDiagnostics {
  jobId: string;
  /** 0-based position of this round in the chain (backend `attempt_index`). */
  attemptIndex: number;
  status: string;
  tone: CockpitTone;
  pill: string;
  orbState: OrbState;
  vendor: OrbVendor;
  /** Normalized model vendor, or "" when the real model is unknown. */
  provider: OrbModel | "";
  model: string;
  elapsedSec: number;
  startedAt: number | null;
  finishedAt: number | null;
  activity: string;
  summary: string;
  diffStat: string;
  review: CockpitReview | null;
  files: CockpitFile[];
  logTail: string[];
  tokens: number;
  cacheHit: number | null;
  /** Native executor session id used for resume/open-native. */
  sessionId?: string;
  /** False when native open/copy is unusable for this task (e.g. headless-only dsh). */
  nativeOpenSupported?: boolean;
}

export interface CockpitNode extends CockpitFailureDiagnostics {
  id: string;
  title: string;
  subtitle: string;
  vendor: OrbVendor;
  /** Normalized model vendor, or "" when the real model is unknown. */
  provider: OrbModel | "";
  /** Resolved model id shown in the tooltip and node card. */
  model: string;
  orbState: OrbState;
  tone: CockpitTone;
  pill: string;
  col: 0 | 1 | 2;
  row: number;
  jobId: string;
  status: string;
  diffStat: string;
  elapsedSec: number;
  tokens: number;
  cacheHit: number | null;
  /** Total rounds in this resume/retry chain (1 for a normal job). */
  attemptCount: number;
  /** Chronological rounds; the last entry is the latest attempt. */
  attempts: CockpitAttempt[];
  activity: string;
  note: string;
  review: CockpitReview | null;
  files: CockpitFile[];
  logTail: string[];
  summary: string;
  /** Resolved working directory for native file links. */
  effectiveCwd: string;
  projectRoot: string;
  attention: CockpitAttention;
  /** Direct upstream task ids preserved from the backend lineage. */
  dependsOn: string[];
  /** Epoch seconds (or ISO parsed to seconds); used to order the Git Graph. */
  createdAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** Alias of `finishedAt` matching the backend `ended_at` field. */
  endedAt: number | null;
  batchId: string;
  /** Native executor session id used for resume/open-native. */
  sessionId?: string;
  /** False when native open/copy is unusable for this task (e.g. headless-only dsh). */
  nativeOpenSupported?: boolean;
}

export interface CockpitEdge {
  from: string;
  to: string;
  tone: CockpitTone;
}

export interface CockpitTurn {
  hit: number;
  gapSec: number | null;
  newTokens: number;
  cold: boolean;
  expected: boolean;
  label: string;
}

export type CockpitSegmentKey = "system" | "tools" | "mcp" | "rules" | "history";

export interface CockpitSegment {
  key: CockpitSegmentKey;
  label: string;
  pct: number;
  tokens: number;
}

export interface CockpitContext {
  conversationId: string;
  hasData: boolean;
  tokens: number;
  windowLimit: number;
  usedPct: number;
  warnLine: number;
  reservePct: number;
  cacheHit: number | null;
  cacheDrop: boolean;
  latestColdStart: boolean;
  ttlRisk: boolean;
  ttlLeftSec: number;
  idleSec: number | null;
  segments: CockpitSegment[];
  turns: CockpitTurn[];
  turnSource: "session" | "executors" | "none";
  compactAt: number | null;
  compactionCount: number;
  settings: Record<string, unknown>;
  /** Raw telemetry conserved for the Brain Context Popover. */
  totalUsedTokens: number;
  buckets: CockpitContextBucket[];
  turnSummary: Record<string, unknown>;
  ttlWarningEnabled: boolean;
  ttlWindowSec: number;
  ttlRemainingSec: number;
  warnPct: number;
  criticalPct: number;
  activeProjectRoot: string;
  sessionUsage: CockpitComparisonMain;
  mainSessionUsage: CockpitComparisonMain;
}

export interface CockpitContextBucket {
  key: string;
  label: string;
  tokens: number;
  pct: number;
  kind: string;
}

export interface CockpitEnvOverrides {
  /** Env var name that currently locks the granularity control. */
  delegationGranularity?: string;
  /** Env var name that currently locks the default-executor control. */
  defaultExecutor?: string;
  /** Env var name that currently locks the strict-delegation guard. */
  strictDelegate?: string;
  /** Env var name that currently locks the poll guard. */
  pollGuardEnabled?: string;
  /** Env var name that currently locks the sidebar-title-status control. */
  sidebarTitleStatus?: string;
  /** Env var name that currently locks the sidebar-title-style control. */
  sidebarTitleStyle?: string;
  /** Env var name that currently locks the default `dsh` effort control. */
  dshReasoningEffort?: string;
  /** Env var name that currently locks the explorer `dsh` effort control. */
  dshExplorerReasoningEffort?: string;
  /** Env var name that currently locks the automatic cockpit-panel toggle. */
  autoOpenPanel?: string;
  /** Env var name that currently locks the session activation policy. */
  sessionActivationMode?: string;
  /** Env var name that currently locks automatic GitHub update checks. */
  updateCheckEnabled?: string;
}

export interface CockpitUiSettings {
  delegationGranularity: CockpitGranularity;
  defaultExecutor: string;
  /** Disabled local agents (deduplicated canonical order). */
  disabledExecutors: ExecutorName[];
  /** Hook guard: deny direct AGY code edits while delegating (default true). */
  strictDelegate: boolean;
  /** Hook guard: block raw executor log reads and poll loops (default true). */
  pollGuardEnabled: boolean;
  contextWarnPct: number;
  contextCriticalPct: number;
  ttlWarningEnabled: boolean;
  ttlWarningMinutes: number;
  language: "auto" | "zh" | "en";
  theme: "auto" | "light" | "dark";
  /** Developer Tools gate for Trajectory/Statistics; defaults to false. */
  developerToolsEnabled: boolean;
  /** Live job-status prefix on left-sidebar conversation titles; default true. */
  sidebarTitleStatus: boolean;
  /** Prefix style for sidebar conversation titles (`emoji` or `symbols`). */
  sidebarTitleStyle?: "emoji" | "symbols";
  /** Plan A interjected-completion policy (optional for older payloads). */
  interjectedWakeMode?: "auto_after_grace" | "manual";
  /** Quiet grace window in seconds (0..300). */
  interjectedWakeGraceSec?: number;
  /** `dsh` reasoning effort; `inherit` keeps the model default. */
  dshReasoningEffort: "inherit" | "low" | "high" | "max";
  /** `dsh` explorer effort; `inherit` falls back to the default effort. */
  dshExplorerReasoningEffort: "inherit" | "low" | "high" | "max";
  /**
   * Automatically surface the cockpit once per conversation: a one-click
   * sidecar pill in Antigravity, or one local browser tab in standalone mode.
   */
  autoOpenPanel: boolean;
  /** Session activation policy: `opt_in` (standby default) or `always_on`. */
  sessionActivationMode?: "opt_in" | "always_on";
  /** Automatic GitHub release update checks for manual installs (default true). */
  updateCheckEnabled?: boolean;
  /** Explicit read-only env overrides, so settings controls can lock visibly. */
  envOverrides: CockpitEnvOverrides;
}

/** Result returned by `updateSettings`, consumed without any extra refresh. */
export interface CockpitSettingsSaveResult {
  settings?: Partial<CockpitUiSettings>;
  state?: CockpitState | null;
}

/** Result returned by the Settings "Clean up" action. */
export interface CockpitStorageCleanupResult {
  removedJobs: number;
  removedWorktrees: number;
  reclaimedBytes: number;
  /** Some worktrees were preserved (dirty/unmerged/unreadable). */
  partial?: boolean;
  status?: "complete" | "partial";
  errors?: string[];
  skippedWorktrees?: string[];
  state?: CockpitState | null;
}

export interface CockpitLedger {
  brainTokens: number | null;
  brainTurns: number | null;
  localTokens: number;
  localTurns: number;
  localCost: number | null;
  offloadPct: number | null;
  savedTokens: number | null;
  savedNote: string;
}

export interface CockpitUsageBucket {
  tokens: number;
  cost: number | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheHitRate?: number | null;
  coldStartCount?: number;
  localTokens?: number;
  localCost?: number | null;
  totalJobs?: number;
}

export interface CockpitUsage {
  fiveHour: CockpitUsageBucket;
  sinceReset: CockpitUsageBucket;
}

export interface CockpitHotspot {
  jobId: string;
  danger: boolean;
  text: string;
  title: string;
}

export interface CockpitCapabilities {
  dsh: boolean;
  claude: boolean;
  codex: boolean;
  agy?: boolean;
  agentapi: boolean;
  dshTuiAvailable?: boolean;
}

/** Declarative capabilities reported by the backend host adapter. */
export interface CockpitHostCapabilities {
  supportsSidecar: boolean;
  supportsNativeWake: boolean;
  supportsContextTelemetry: boolean;
  supportsSidebarTitle: boolean;
  supportsHookInjection: boolean;
}

/** Baked-in build identity for the backend and the panel bundle. */
export interface CockpitBuildInfo {
  version: string;
  gitSha: string;
  builtAt: string;
  buildId: string;
}

/** First-run onboarding & legacy `geminiron` notice state. */
export interface CockpitOnboarding {
  needed: boolean;
  completedAt: number | null;
  legacyGeminironDetected: boolean;
}

/** Cached GitHub release update & Marketplace migration state. */
export interface CockpitUpdate {
  currentVersion: string;
  latestVersion: string | null;
  available: boolean;
  urgency: "normal" | "critical";
  summary: string | null;
  releaseUrl: string | null;
  checkedAt: number | null;
  installSource: "marketplace" | "github" | "dev_repo";
  canSelfUpgrade: boolean;
  dismissed: boolean;
  marketplaceId: string | null;
  marketplaceUrl: string | null;
  upgradeCommand: string;
}

export interface CockpitSelfUpgradeResult {
  ok: boolean;
  version?: string;
  requiresReload?: boolean;
  error?: string;
}

export interface CockpitMarketplaceMigrationResult {
  ok: boolean;
  deepLink?: string;
  cliCommand?: string;
  error?: string;
}

export interface CockpitState {
  lifecycle: CockpitLifecycle;
  pulseText: string;
  pulseTip: string;
  granularity: CockpitGranularity;
  projectName: string;
  progress: string;
  capabilities: CockpitCapabilities;
  nodes: CockpitNode[];
  edges: CockpitEdge[];
  hotspot: CockpitHotspot | null;
  context: CockpitContext;
  ledger: CockpitLedger;
  usage: CockpitUsage;
  degraded: boolean;
  session: CockpitSession;
  pendingCompletions: CockpitPendingCompletion[];
  pendingCompletionsCount: number;
  scorecard: CockpitSessionScorecard;
  /** Live brain priority signal (idle/working/warning/error). */
  brain: CockpitBrain;
  /** Unified settings + executor probe + attention summary. */
  settings: CockpitUiSettings;
  /** Backend build identity; null when the payload omitted it. */
  buildInfo: CockpitBuildInfo | null;
  /** Compact environment health snapshot; null when the payload omitted it. */
  doctor: CockpitDoctorWire | null;
  /** First-run onboarding & legacy plugin notice state (optional for synthetic fixtures). */
  onboarding?: CockpitOnboarding;
  /** Cached GitHub update & Marketplace migration state (null when omitted). */
  update?: CockpitUpdate | null;
  /** Declarative host adapter capabilities (defaults to full AGY support when omitted). */
  hostCapabilities?: CockpitHostCapabilities;
  executors: CockpitExecutorStatus[];
  attentionOpenCount: number;
  projectRoot: string;
}

export interface CockpitJobDetails {
  summary?: string;
  stdout_tail?: string;
  stderr_tail?: string;
  changed_files?: string[];
}

export type CockpitNativeOpenMode = "open" | "command";

export interface CockpitNativeOpenResult {
  ok: boolean;
  launched: boolean;
  mode: CockpitNativeOpenMode;
  executor: string;
  session_id: string;
  cwd: string;
  worktree_fallback: boolean;
  command: string;
  launch_target: string;
}

/** Actions the cockpit can perform without spending a brain turn. */
export interface CockpitAdapter {
  fetchState(): Promise<CockpitState | null>;
  setGranularity(g: CockpitGranularity): Promise<void>;
  cancelJob(jobId: string): Promise<void>;
  getJobDetails(jobId: string): Promise<CockpitJobDetails | null>;
  updateMonitorSettings(patch: Record<string, unknown>): Promise<void>;
  /** Remove aged terminal jobs and orphan worktrees from plugin storage. */
  cleanupStorage?(): Promise<CockpitStorageCleanupResult>;
  /** Forward deferred completions to the brain / dismiss them (0-Token actions). */
  reportPending?(ids: readonly string[]): Promise<void>;
  dismissPending?(ids: readonly string[]): Promise<void>;
  /** Pause auto-return; the entries stay in the inbox as manual cards. */
  holdPending?(ids: readonly string[]): Promise<void>;
  openFileDiff?(path: string): Promise<void>;
  /** Open a changed file in the host's native auxiliary pane. */
  openFile?(path: string, cwd?: string | null): Promise<void>;
  /** Persist a partial unified settings patch (`update_settings`). */
  updateSettings?(patch: Record<string, unknown>): Promise<CockpitSettingsSaveResult | void>;
  /** Restore every non-env-locked default (`reset_settings`). */
  resetSettings?(): Promise<CockpitSettingsSaveResult | void>;
  /** Bypass the capability cache and refresh local agent status. */
  probeExecutors?(): Promise<CockpitExecutorStatus[]>;
  /** Dismiss an unresolved attention item (`dismiss_attention`). */
  dismissAttention?(jobId: string): Promise<void>;
  /** Toggle Brawn orchestration for a specific conversation session. */
  setSessionOrchestrationMode?(conversationId: string, enabled: boolean): Promise<void>;
  /** Dismiss the first-run onboarding card or legacy `geminiron` notice. */
  dismissOnboarding?(kind?: "onboarding" | "legacy_geminiron"): Promise<void>;
  /** Check GitHub releases for an update (honors cache unless `force` is true). */
  checkUpdate?(force?: boolean): Promise<CockpitUpdate | null>;
  /** Download, SHA-256 verify, and apply a self-upgrade for manual GitHub installs. */
  selfUpgrade?(): Promise<CockpitSelfUpgradeResult>;
  /** Dismiss a normal update version until a newer release arrives. */
  dismissUpdate?(version: string): Promise<void>;
  /** Remove manual plugin dir (preserving plugin_data) and return Marketplace install details. */
  prepareMarketplaceMigration?(
    marketplaceId?: string | null,
  ): Promise<CockpitMarketplaceMigrationResult>;
  /** Open a subagent session in its native CLI/app, or copy its resume command. */
  openTaskNative?(
    jobId: string,
    mode?: CockpitNativeOpenMode,
  ): Promise<CockpitNativeOpenResult>;
  prefillOrSendPrompt?(text: string): Promise<void>;
  openFullPanel?(target: "agent_flow"): void;
}
