/**
 * Cockpit contract types consumed by the panel.
 *
 * Wire shapes are imported/derived from `shared/contracts/cockpit.ts` via
 * `CamelKeys<T>` so wire and panel contracts stay aligned without duplication.
 */

import type {
  Brain,
  BrainHealthSummary,
  CockpitAttentionWire,
  CockpitBuildInfoWire,
  CockpitCapabilitiesWire,
  CockpitChangedFileStat,
  CockpitDoctorWire,
  CockpitExecutorWire,
  CockpitFailureDiagnostics,
  CockpitHotspotWire,
  CockpitLifecycle,
  CockpitOnboardingWire,
  CockpitRecentSessionWire,
  CockpitSessionMainComparisonWire,
  CockpitSessionScorecardExecutorWire,
  CockpitSessionScorecardWire,
  CockpitSessionSubagentComparisonWire,
  CockpitSessionWire,
  CockpitSettingsWire,
  CockpitUpdateWire,
  ExecutorName,
} from "../../../../shared/contracts/cockpit";
import type { OrbModel } from "../../orbFamily";
import type { OrbState, OrbVendor } from "../../orbs";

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

type StripIndex<T> = { [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K] };
type SnakeToCamel<S extends string> = S extends `${infer H}_${infer T}` ? `${H}${Capitalize<SnakeToCamel<T>>}` : S;
type CamelKeys<T> = { [K in keyof StripIndex<T> as K extends string ? SnakeToCamel<K> : K]: StripIndex<T>[K] };

export type CockpitGranularity = "coarse" | "balanced" | "fine";
export type CockpitTone = "run" | "pass" | "warn" | "fail" | "queued" | "verify";
export type CockpitReviewStatus = "none" | "pending" | "approved" | "rejected";
export type CockpitUsageWindow = "5h" | "reset";
export type CockpitSegmentKey = "system" | "tools" | "mcp" | "rules" | "history";
export type CockpitNativeOpenMode = "open" | "command";
export type CockpitPendingAutoReturnStatus =
  | "counting_down"
  | "waiting_idle"
  | "manual_held"
  | "manual_mode"
  | "manual_topic_switched"
  | "manual_paused";

/** Panel view model: shared wire brain plus camelCase aliases consumed by views. */
export interface CockpitBrain extends Omit<Brain, "source" | "active_subagents"> {
  brainActive: boolean;
  subagent_active: boolean;
  subagentActive: boolean;
  active_subagents: number;
  activeSubagents: number;
  source: string;
  health_summary: BrainHealthSummary;
}

export type CockpitFile = CockpitChangedFileStat & { outside: boolean };
export type CockpitBuildInfo = CamelKeys<CockpitBuildInfoWire>;
export type CockpitOnboarding = CamelKeys<CockpitOnboardingWire>;
export type CockpitUpdate = CamelKeys<CockpitUpdateWire>;
export type CockpitCapabilities = CamelKeys<Omit<CockpitCapabilitiesWire, "executors">>;
export type CockpitSessionScorecardExecutor = CamelKeys<CockpitSessionScorecardExecutorWire>;
export type CockpitComparisonMain = Omit<CamelKeys<CockpitSessionMainComparisonWire>, "inputTotalTokens">;
export type CockpitComparisonSubagents = CamelKeys<CockpitSessionSubagentComparisonWire>;
export type CockpitHotspot = Omit<CamelKeys<CockpitHotspotWire>, "severity" | "message"> & { danger: boolean; text: string };
export type CockpitAttention = Omit<CamelKeys<CockpitAttentionWire>, "code" | "sourceJobId" | "resolvedBy" | "resolvedByJobId"> & {
  code: string;
  sourceJobId: string;
  resolvedBy: string;
  resolvedByJobId: string;
};
export type CockpitExecutorStatus = Omit<CamelKeys<CockpitExecutorWire>, "name" | "path" | "version"> & {
  name: string;
  path: string;
  version: string;
};
export type CockpitRecentSession = Omit<CamelKeys<CockpitRecentSessionWire>, "title" | "projectRoot" | "projectName"> & {
  title: string;
  projectRoot: string;
  projectName: string;
};
export type CockpitSession = Omit<CamelKeys<CockpitSessionWire>, "conversationId" | "title" | "recentSessions"> & {
  conversationId: string;
  title: string;
  recentSessions: CockpitRecentSession[];
};
export interface CockpitSessionComparison {
  main: CockpitComparisonMain;
  subagents: CockpitComparisonSubagents;
}
export type CockpitSessionScorecard = Omit<CamelKeys<CockpitSessionScorecardWire>, "byExecutor" | "comparison" | "inputs"> & {
  byExecutor: {
    dsh: CockpitSessionScorecardExecutor;
    claude: CockpitSessionScorecardExecutor;
    codex: CockpitSessionScorecardExecutor;
    agy?: CockpitSessionScorecardExecutor;
  };
  comparison: CockpitSessionComparison;
};

export interface CockpitReview {
  status: CockpitReviewStatus;
  summary: string;
  implementer: string;
  reviewer: string;
  /** True only when the backend recorded a genuinely cross-engine review. */
  crossReviewed: boolean;
}

export interface CockpitPendingCompletion {
  id: string;
  jobId: string;
  title: string;
  executor: string;
  completedAt: number | null;
  wakeDeferredAt: number | null;
  autoReturnStatus?: CockpitPendingAutoReturnStatus;
  autoReturnAt?: number | null;
  graceSec?: number;
  holdManual?: boolean;
  holdReason?: "user_held" | "topic_switched" | "manual_mode" | "orchestration_paused" | null;
}

export interface CockpitTaskFields extends CockpitFailureDiagnostics {
  jobId: string;
  status: string;
  tone: CockpitTone;
  pill: string;
  orbState: OrbState;
  vendor: OrbVendor;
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
  sessionId?: string;
  nativeOpenSupported?: boolean;
}

export interface CockpitAttempt extends CockpitTaskFields {
  attemptIndex: number;
}

export interface CockpitNode extends CockpitTaskFields {
  id: string;
  title: string;
  subtitle: string;
  col: 0 | 1 | 2;
  row: number;
  attemptCount: number;
  attempts: CockpitAttempt[];
  note: string;
  effectiveCwd: string;
  projectRoot: string;
  attention: CockpitAttention;
  dependsOn: string[];
  createdAt: number | null;
  endedAt: number | null;
  batchId: string;
}

export interface CockpitEdge { from: string; to: string; tone: CockpitTone }
export interface CockpitTurn { hit: number; gapSec: number | null; newTokens: number; cold: boolean; expected: boolean; label: string }
export interface CockpitSegment { key: CockpitSegmentKey; label: string; pct: number; tokens: number }
export interface CockpitContextBucket { key: string; label: string; tokens: number; pct: number; kind: string }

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

type EnvOverrideKey =
  | "defaultExecutor"
  | "sidebarTitleStatus"
  | "sessionActivationMode"
  | "delegationGranularity"
  | "strictDelegate"
  | "pollGuardEnabled"
  | "sidebarTitleStyle"
  | "dshReasoningEffort"
  | "dshExplorerReasoningEffort"
  | "autoOpenPanel"
  | "updateCheckEnabled";

export type CockpitEnvOverrides = Partial<Record<EnvOverrideKey, string>>;

export type CockpitUiSettings = Omit<CamelKeys<CockpitSettingsWire>, "defaultExecutor" | "disabledExecutors" | "envOverrides"> & {
  defaultExecutor: string;
  disabledExecutors: ExecutorName[];
  envOverrides: CockpitEnvOverrides;
  theme?: "auto" | "light" | "dark";
};

export interface CockpitSettingsSaveResult { settings?: Partial<CockpitUiSettings>; state?: CockpitState | null }
export interface CockpitStorageCleanupResult {
  removedJobs: number;
  removedWorktrees: number;
  reclaimedBytes: number;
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

export interface CockpitUsage { fiveHour: CockpitUsageBucket; sinceReset: CockpitUsageBucket }

export interface CockpitHostCapabilities {
  supportsSidecar: boolean;
  supportsNativeWake: boolean;
  supportsContextTelemetry: boolean;
  supportsSidebarTitle: boolean;
  supportsHookInjection: boolean;
}

export interface CockpitSelfUpgradeResult { ok: boolean; version?: string; requiresReload?: boolean; error?: string }
export interface CockpitMarketplaceMigrationResult { ok: boolean; deepLink?: string; cliCommand?: string; error?: string }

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
  brain: CockpitBrain;
  settings: CockpitUiSettings;
  buildInfo: CockpitBuildInfo | null;
  doctor: CockpitDoctorWire | null;
  onboarding?: CockpitOnboarding;
  update?: CockpitUpdate | null;
  hostCapabilities?: CockpitHostCapabilities;
  executors: CockpitExecutorStatus[];
  attentionOpenCount: number;
  projectRoot: string;
}

export interface CockpitJobDetails { summary?: string; stdout_tail?: string; stderr_tail?: string; changed_files?: string[] }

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
  cleanupStorage?(): Promise<CockpitStorageCleanupResult>;
  fetchDiagnostics?(): Promise<string | null>;
  openLogs?(): Promise<{ ok: boolean; opened?: boolean; logDir?: string }>;
  reportPending?(ids: readonly string[]): Promise<void>;
  dismissPending?(ids: readonly string[]): Promise<void>;
  holdPending?(ids: readonly string[]): Promise<void>;
  openFileDiff?(path: string): Promise<void>;
  openFile?(path: string, cwd?: string | null): Promise<void>;
  updateSettings?(patch: Record<string, unknown>): Promise<CockpitSettingsSaveResult | void>;
  resetSettings?(): Promise<CockpitSettingsSaveResult | void>;
  probeExecutors?(): Promise<CockpitExecutorStatus[]>;
  dismissAttention?(jobId: string): Promise<void>;
  setSessionOrchestrationMode?(conversationId: string, enabled: boolean): Promise<void>;
  dismissOnboarding?(kind?: "onboarding"): Promise<void>;
  checkUpdate?(force?: boolean): Promise<CockpitUpdate | null>;
  selfUpgrade?(): Promise<CockpitSelfUpgradeResult>;
  dismissUpdate?(version: string): Promise<void>;
  prepareMarketplaceMigration?(marketplaceId?: string | null): Promise<CockpitMarketplaceMigrationResult>;
  openTaskNative?(jobId: string, mode?: CockpitNativeOpenMode): Promise<CockpitNativeOpenResult>;
  prefillOrSendPrompt?(text: string): Promise<void>;
  openFullPanel?(target: "agent_flow"): void;
}
