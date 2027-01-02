/**
 * Cockpit bridge wire contracts.
 *
 * The backend scheduler emits this snake_case payload and the cockpit panel
 * normalizes it into its own camelCase view models. This module owns the wire
 * half only: pure TypeScript declarations, zero `node:*`, `src/`, `ui/`, or DOM
 * imports. Keep every field name exactly as it appears in JSON.
 *
 * Wire types are suffixed with `Wire`; the backend and panel names are exported
 * as aliases at the bottom so existing imports keep working without redefining
 * the shapes.
 */

import type { SessionTokenUsage } from "./monitor";

export type Dict = Record<string, any>;

/** Canonical executor identity shared by the runtime, settings and wire DTOs. */
export type ExecutorName = "dsh" | "claude" | "codex" | "agy";

/** Sidebar status prefix style on managed Antigravity conversation titles. */
export type SidebarTitleStyle = "emoji" | "symbols";

export type CockpitLifecycle = "tripped" | "warn" | "running" | "done" | "idle";
export type CockpitNodeKind = "brain" | "worker" | "reviewer";
export type CockpitBrainState = "idle" | "working" | "warning" | "error";
export type BrainActivitySource = "ls_rpc" | "hook" | "transcript" | "none";

export interface BrainHealthSummary {
  /** Main-brain prompt occupancy percentage (never a subagent signal). */
  context_used_pct: number;
  context_warn_pct: number;
  context_critical_pct: number;
  /** Cache TTL is a separate badge; it must not drive `brain.state`. */
  cache_ttl_alert: boolean;
  cache_ttl_warning_enabled: boolean;
  active_subagents: number;
  attention_open_count: number;
  pending_completions_count: number;
}

/** The live main-brain signal emitted on the wire. */
export interface Brain {
  state: CockpitBrainState;
  brain_active: boolean;
  /** Main-brain idle while delegated jobs are running (never "working"). */
  subagent_active: boolean;
  active_subagents: number;
  source: BrainActivitySource | "subagents";
  reason: string | null;
  /** Host / brain provider identifier (e.g. `"agy"`, `"codex"`, `"claude"`, `"generic"`). */
  provider?: string;
  /** Independent cache-TTL hint; deliberately separate from `state`. */
  cache_ttl_alert: boolean;
  health_summary: BrainHealthSummary;
}

export interface CockpitHotspotWire {
  job_id: string;
  title: string;
  severity: "critical" | "warning";
  message: string;
}

export interface CockpitPulseWire {
  tone: CockpitLifecycle;
  label: string;
  active_count: number;
  completed_count: number;
  total_count: number;
  hotspot: CockpitHotspotWire | null;
}

export type FailureCode =
  | "timed_out"
  | "idle_timeout"
  | "loop_guard"
  | "auth_required"
  | "network_error"
  | "failed"
  | "cancelled"
  | null;

/** Structured, frontend-translatable terminal-failure diagnostics. */
export interface FailureDiagnostics {
  failure_code: FailureCode;
  failure_duration_sec: number | null;
  failure_touched_files: boolean;
  failure_detail: string | null;
}

/**
 * Objective diff evidence for a job: how much changed and whether any path fell
 * outside the caller's `allowed_paths`. Purely informational — it never gates a
 * job or forces a verification state.
 */
export interface CockpitDiffScope {
  files_changed: number;
  insertions: number;
  deletions: number;
  outside_allowed_paths: string[];
}

export interface CockpitChangedFileStat {
  path: string;
  additions: number;
  deletions: number;
}

export interface CockpitTopologyAttemptWire extends FailureDiagnostics {
  job_id: string;
  attempt_index: number;
  status: string;
  executor: string;
  model_provider: string;
  model: string;
  orb_state: string;
  activity: string;
  /** Objective diff facts; never a pass/fail verdict. */
  diff_scope: CockpitDiffScope;
  diff_stat: string;
  summary_excerpt: string;
  elapsed_sec: number;
  created_at: number | null;
  finished_at: number | null;
  session_id?: string | null;
  changed_files: string[];
  changed_file_stats: CockpitChangedFileStat[];
}

export type CockpitAttentionCode = "failed" | "changes_requested" | null;
export type CockpitAttentionResolvedBy =
  | "retry"
  | "resumed"
  | "downstream"
  | "superseded"
  | "dismissed"
  | "batch_progressed"
  | "brain"
  | null;

export interface CockpitAttentionWire {
  active: boolean;
  code: CockpitAttentionCode;
  source_job_id: string | null;
  resolved: boolean;
  resolved_by: CockpitAttentionResolvedBy;
  resolved_by_job_id: string | null;
  resolved_at: number | null;
}

export interface CockpitTopologyNodeWire extends FailureDiagnostics {
  id: string;
  kind: CockpitNodeKind;
  title: string;
  /** Latest round's job id; `id` is the folded chain root. */
  job_id: string;
  parent_job_id: string | null;
  root_job_id: string;
  attempt_index: number;
  attempt_count: number;
  attempts: CockpitTopologyAttemptWire[];
  /** Folded root ids / job ids this node waits on (Star Map dependencies). */
  depends_on: string[];
  created_at: number | null;
  started_at: number | null;
  ended_at: number | null;
  batch_id: string | null;
  executor: string;
  model_provider: string;
  model: string;
  status: string;
  orb_state: string;
  activity: string;
  /** Objective diff facts; never a pass/fail verdict. */
  diff_scope: CockpitDiffScope;
  review: Dict | null;
  changed_files: string[];
  changed_file_stats: CockpitChangedFileStat[];
  diff_stat: string;
  summary_excerpt: string;
  elapsed_sec: number;
  session_id?: string | null;
  native_open_supported?: boolean;
  effective_cwd: string | null;
  project_root: string | null;
  attention: CockpitAttentionWire;
}

export interface CockpitTopologyEdgeWire {
  from: string;
  to: string;
  state: string;
}

export interface CockpitTopologyWire {
  batch_id: string | null;
  nodes: CockpitTopologyNodeWire[];
  edges: CockpitTopologyEdgeWire[];
}

export interface CockpitUsageSummaryWire {
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_hit_rate: number;
  cold_start_count: number;
  local_tokens: number;
  local_cost_usd: number;
  total_jobs: number;
}

export interface CockpitContextWire {
  conversation_id: string | null;
  total_tokens: number;
  window_limit: number;
  used_pct: number;
  warn_tokens: number;
  cache_hit_rate: number;
  is_latest_cold_start: boolean;
  idle_sec: number;
  ttl_risk: boolean;
  ttl_remaining_sec: number;
  ttl_warning_enabled: boolean;
  ttl_window_sec: number;
  warn_pct: number;
  critical_pct: number;
  active_project_root: string | null;
  session_usage: SessionTokenUsage;
  main_session_usage: SessionTokenUsage;
  buckets: Dict[];
  recent_turns: Dict[];
  turns: Dict[];
  turn_summary: Dict;
  deferred: Dict[];
  details: Dict;
  conversations: Dict[];
  alerts: Dict[];
  usage_5h: CockpitUsageSummaryWire;
  usage_since_reset: CockpitUsageSummaryWire;
  usage_windows: Record<string, CockpitUsageSummaryWire>;
  usage_window: string;
  usage_window_label: string;
  usage_window_start_iso: string;
  brain_tokens: number;
  brain_turns: number;
  local_tokens: number;
  local_turns: number;
  local_cost_usd: number;
  offload_pct: number;
  saved_tokens_estimate: number;
  settings: Dict;
}

export type CockpitSessionSource =
  | "explicit"
  | "host"
  | "hook_active"
  | "monitor"
  | "bound"
  | "unbound"
  | "none";

export interface CockpitRecentSessionWire {
  conversation_id: string;
  title: string | null;
  updated_at: number;
  job_count: number;
  active: boolean;
  /** Project that owns this conversation, so the switcher can tag it. */
  project_root: string | null;
  project_name: string | null;
  /** Host adapter id that owns this conversation (e.g. `"agy"`, `"codex"`). */
  host_id?: string;
  running_count?: number;
  attention_count?: number;
}

export interface CockpitSessionWire {
  conversation_id: string | null;
  title: string | null;
  scoped: boolean;
  source: CockpitSessionSource;
  pinned: boolean;
  /**
   * True while a manually opened (`+` menu) panel has no owning conversation
   * yet. The panel must then paint a "waiting to bind" card instead of another
   * session's scorecard/Star Map/Git Graph.
   */
  unbound: boolean;
  /** Epoch seconds when the manual open happened (drives `unbound_since`). */
  opened_at: number | null;
  /** True when Brawn session orchestration is currently active for this conversation. */
  orchestration_enabled?: boolean;
  /** Explicit per-session toggle (`true`/`false`), or `null` when inheriting global mode. */
  orchestration_explicit?: boolean | null;
  recent_sessions: CockpitRecentSessionWire[];
}

export interface CockpitSessionScorecardExecutorWire {
  tasks: number;
  tokens: number;
  token_share: number;
}

export interface CockpitSessionMainComparisonWire {
  uncached_input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  input_total_tokens: number;
  total_tokens: number;
  cache_hit_rate: number | null;
  calls: number;
  has_data: boolean;
}

export interface CockpitSessionSubagentComparisonWire {
  uncached_input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_rate: number | null;
  job_count: number;
  tool_calls: number;
  has_data: boolean;
}

export interface CockpitSessionComparisonWire {
  main: CockpitSessionMainComparisonWire;
  subagents: CockpitSessionSubagentComparisonWire;
}

export interface CockpitSessionScorecardInputsWire {
  brain_tokens_in_window: number;
  subagent_net_new_input_tokens: number;
  measured_at: number;
}

export interface CockpitSessionScorecardWire {
  tasks_total: number;
  tasks_completed: number;
  tasks_running: number;
  tasks_failed: number;
  subagent_tokens_total: number;
  subagent_cached_tokens: number;
  subagent_cache_hit_rate: number;
  subagent_tool_calls: number;
  subagent_wall_ms: number;
  by_executor: {
    dsh: CockpitSessionScorecardExecutorWire;
    claude: CockpitSessionScorecardExecutorWire;
    codex: CockpitSessionScorecardExecutorWire;
    agy?: CockpitSessionScorecardExecutorWire;
  };
  brain_context_tokens: number;
  brain_context_limit: number;
  brain_used_pct: number;
  offload_ratio: number;
  offload_ratio_basis: string;
  estimated_brain_tokens_saved: number;
  estimated_brain_tokens_saved_basis: string;
  pending_completions_count: number;
  /** Equal-scale main-session vs subagent token/cache comparison. */
  comparison: CockpitSessionComparisonWire;
  /** Real inputs used for the estimates, so the numbers stay traceable. */
  inputs: CockpitSessionScorecardInputsWire;
}

/**
 * One dashboard job record. The backend carries a few more optional fields, so
 * the contract stays open while documenting the keys the UI actually reads.
 */
export interface CockpitJobWire {
  job_id?: string;
  parent_job_id?: string | null;
  root_job_id?: string | null;
  batch_id?: string | null;
  title?: string;
  status?: string;
  executor?: string;
  model?: string;
  model_provider?: string;
  created_at?: string | number | null;
  started_at?: string | number | null;
  finished_at?: string | number | null;
  summary?: string;
  changed_files?: string[];
  changed_file_stats?: CockpitChangedFileStat[];
  diff_stat?: string;
  session_id?: string | null;
  failure_code?: FailureCode;
  failure_duration_sec?: number | null;
  failure_touched_files?: boolean;
  failure_detail?: string | null;
  [key: string]: any;
}

export type ExecutorReadiness = "ready" | "needs_setup";
export type ExecutorReadinessReason =
  | "desktop_account_only"
  | "missing_api_key"
  | "auth_expired";

export interface CockpitCapabilitiesWire {
  dsh: boolean;
  claude: boolean;
  codex: boolean;
  agy?: boolean;
  agentapi: boolean;
  dsh_tui_available?: boolean;
  executors?: CockpitExecutorWire[];
}

export interface CockpitExecutorWire {
  name: ExecutorName;
  available: boolean;
  path: string | null;
  version: string | null;
  is_default: boolean;
  readiness?: ExecutorReadiness;
  readiness_reason?: ExecutorReadinessReason | null;
  native_open_supported?: boolean;
}

/** Compile-time build metadata exposed by the backend to the panel. */
export interface CockpitBuildInfoWire {
  version: string;
  git_sha: string;
  built_at: string;
  build_id: string;
}

/** First-run onboarding state on the wire. */
export interface CockpitOnboardingWire {
  needed: boolean;
  completed_at: number | null;
}

export type UpdateInstallSource = "marketplace" | "github" | "dev_repo";
export type UpdateUrgency = "normal" | "critical";

/** Cached update & Marketplace migration snapshot on the cockpit wire. */
export interface CockpitUpdateWire {
  current_version: string;
  latest_version: string | null;
  available: boolean;
  urgency: UpdateUrgency;
  summary: string | null;
  release_url: string | null;
  checked_at: number | null;
  install_source: UpdateInstallSource;
  can_self_upgrade: boolean;
  dismissed: boolean;
  marketplace_id: string | null;
  marketplace_url: string | null;
  upgrade_command: string;
}

/** Dashboard payload embedded in the cockpit snapshot. */
export interface CockpitDashboardWire {
  generated_at?: number;
  jobs: CockpitJobWire[];
  all_jobs: CockpitJobWire[];
  active_project?: Dict | null;
  session?: Dict | null;
  capabilities?: CockpitCapabilitiesWire;
  settings?: Dict;
  focus_batch_id?: string | null;
  [key: string]: any;
}

/** Persisted unified settings as echoed on the cockpit wire. */
export interface CockpitSettingsWire {
  session_activation_mode?: "opt_in" | "always_on";
  default_executor: ExecutorName;
  /** Explicitly disabled local agents (hard-enforced across dispatch/resume/orchestration). */
  disabled_executors?: ExecutorName[];
  language: "auto" | "zh" | "en";
  sidebar_title_status: boolean;
  env_overrides?: Record<string, any>;
  /** @deprecated Legacy optional fields kept for UI compatibility until Wave 2 cleanup. */
  delegation_granularity?: "coarse" | "balanced" | "fine";
  strict_delegate?: boolean;
  poll_guard_enabled?: boolean;
  context_warn_pct?: number;
  context_critical_pct?: number;
  ttl_warning_enabled?: boolean;
  ttl_warning_minutes?: number;
  sidebar_title_style?: SidebarTitleStyle;
  interjected_wake_mode?: "auto_after_grace" | "manual";
  interjected_wake_grace_sec?: number;
  dsh_reasoning_effort?: "inherit" | "low" | "high" | "max";
  dsh_explorer_reasoning_effort?: "inherit" | "low" | "high" | "max";
  auto_open_panel?: boolean;
  update_check_enabled?: boolean;
  /** Unknown persisted keys are preserved by the backend. */
  [key: string]: any;
}

export interface CockpitHostCapabilitiesWire {
  readonly supportsSidecar: boolean;
  readonly supportsNativeWake: boolean;
  readonly supportsContextTelemetry: boolean;
  readonly supportsSidebarTitle: boolean;
  readonly supportsHookInjection: boolean;
}

export interface CockpitStateWire {
  generated_at: number;
  /** Effective host id for the active conversation/session (e.g. `"agy"`, `"codex"`, `"generic"`). */
  host_id?: string;
  /** Active host adapter id (e.g. `"agy"`, `"codex"`, `"generic"`). */
  host_adapter?: string;
  /** Declarative host feature capabilities for the active host. */
  host_capabilities?: CockpitHostCapabilitiesWire;
  project_root: string | null;
  project_name: string | null;
  /** Present on bundled backends; older/dev payloads may omit it. */
  build_info?: CockpitBuildInfoWire;
  /** Compact environment health snapshot for the Settings card. */
  doctor?: CockpitDoctorWire | null;
  /** First-run onboarding state. */
  onboarding?: CockpitOnboardingWire;
  /** Cached GitHub release update & Marketplace migration state. */
  update?: CockpitUpdateWire | null;
  capabilities: CockpitCapabilitiesWire;
  executors: CockpitExecutorWire[];
  settings: CockpitSettingsWire;
  default_executor: string;
  delegation_granularity: string;
  lifecycle: CockpitLifecycle;
  attention_open_count: number;
  priority_state: CockpitLifecycle;
  brain: Brain;
  pulse: CockpitPulseWire;
  topology: CockpitTopologyWire;
  context: CockpitContextWire;
  dashboard: Dict;
  session: CockpitSessionWire;
  pending_completions: Array<Record<string, any>>;
  pending_completions_count: number;
  session_scorecard: CockpitSessionScorecardWire;
}

/* ------------------------------------------------------------------ *
 * Backend aliases. They keep `src/cockpit/bridge/types.ts` re-export-only while
 * the Wire-suffixed names above remain the source of truth.
 * ------------------------------------------------------------------ */

export type CockpitPriorityState = CockpitLifecycle;
export type CockpitBrainHealthSummary = BrainHealthSummary;
export type CockpitBrain = Brain;
export type CockpitHotspot = CockpitHotspotWire;
export type CockpitPulse = CockpitPulseWire;
export type CockpitFailureCode = FailureCode;
export type CockpitFailureDiagnostics = FailureDiagnostics;
export type CockpitTopologyAttempt = CockpitTopologyAttemptWire;
export type CockpitAttention = CockpitAttentionWire;
export type CockpitTopologyNode = CockpitTopologyNodeWire;
export type CockpitTopologyEdge = CockpitTopologyEdgeWire;
export type CockpitTopology = CockpitTopologyWire;
export type CockpitUsageSummary = CockpitUsageSummaryWire;
export type CockpitContext = CockpitContextWire;
export type CockpitRecentSession = CockpitRecentSessionWire;
export type CockpitSession = CockpitSessionWire;
export type CockpitSessionScorecardExecutor = CockpitSessionScorecardExecutorWire;
export type CockpitSessionMainComparison = CockpitSessionMainComparisonWire;
export type CockpitSessionSubagentComparison = CockpitSessionSubagentComparisonWire;
export type CockpitSessionComparison = CockpitSessionComparisonWire;
export type CockpitSessionScorecard = CockpitSessionScorecardWire;
export type CockpitOnboarding = CockpitOnboardingWire;
export type CockpitUpdate = CockpitUpdateWire;
export type CockpitState = CockpitStateWire;

/* ------------------------------------------------------------------ *
 * Environment doctor wire contract + sanitized diagnostics
 * ------------------------------------------------------------------ */

export type CockpitDoctorWakeStatus = "ready" | "degraded" | "unavailable";
export type CockpitDoctorSqliteMode = "node:sqlite" | "sqlite3-cli" | "degraded";

export interface CockpitDoctorExecutorWire {
  name: ExecutorName;
  available: boolean;
  version: string | null;
  /** Absolute path with the user's home directory collapsed to `~`. */
  path_redacted: string | null;
}

export interface CockpitDoctorStorageWire {
  total_bytes: number;
  jobs_count: number;
  orphan_worktrees_count: number;
}

/** Compact environment snapshot rendered by the Settings health card. */
export interface CockpitDoctorSqliteHealthWire {
  status: "ok" | "recovered" | "unopened" | "corrupt";
  wal_bytes: number;
  last_recovery?: {
    quarantined_at: string;
    reason: string;
    backup_name: string;
  } | null;
  last_checkpoint_at?: string | null;
}

export interface CockpitDoctorWire {
  platform: string;
  arch: string;
  node_version: string;
  git_available: boolean;
  git_version: string | null;
  sqlite_mode: CockpitDoctorSqliteMode;
  sqlite_health?: CockpitDoctorSqliteHealthWire;
  data_dir_writable: boolean;
  wake_status: CockpitDoctorWakeStatus;
  wake_detail: string;
  default_executor: ExecutorName | null;
  executors: CockpitDoctorExecutorWire[];
  storage: CockpitDoctorStorageWire;
  checked_at: string;
}

const SECRET_KEYS =
  "(?:csrf[_-]?token|api[_-]?key|access[_-]?token|auth[_-]?token|set[_-]?cookie|cookie|token|secret|password|authorization)";
const JSON_SECRET_DOUBLE_RE = new RegExp(
  `("(?:${SECRET_KEYS})"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`,
  "gi",
);
const JSON_SECRET_SINGLE_RE = new RegExp(
  `('(?:${SECRET_KEYS})'\\s*:\\s*)'(?:[^'\\\\]|\\\\.)*'`,
  "gi",
);
const JSON_AUTH_DOUBLE_RE =
  /("(?:proxy-)?authorization"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
const JSON_AUTH_SINGLE_RE =
  /('(?:proxy-)?authorization'\s*:\s*)'(?:[^'\\]|\\.)*'/gi;
const JSON_EMBEDDED_AUTH_RE =
  /(:\s*")((?:[^"\\]|\\.)*?)((?:proxy-)?authorization\s*[:=]\s*)(?![ \t]*(?:[A-Za-z][A-Za-z0-9_-]*\s+<redacted>|<redacted>|"<redacted>"|'<redacted>'))((?:\\.|[^"\\])*)(")/gi;
const AUTH_HEADER_RE =
  /((?:proxy-)?authorization\s*[:=]\s*)(?![ \t]*(?:[A-Za-z][A-Za-z0-9_-]*\s+<redacted>|<redacted>|"<redacted>"|'<redacted>'))([^\r\n]+)/gi;
const SECRET_ASSIGNMENT_RE = new RegExp(
  `(["']?${SECRET_KEYS}["']?\\s*[:=]\\s*)(?![A-Za-z][A-Za-z0-9_-]*\\s+<redacted>|<redacted>|"<redacted>"|'<redacted>')(?:"([^"]*)"|'([^']*)'|([^\\s,;}"']+))`,
  "gi",
);
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const SECRET_QUERY_RE = /([?&](?:csrf|token|api_key|key|secret)=)[^&\s]+/gi;

/**
 * Collapse `/Users/<name>`, `/home/<name>`, `/root`, `X:\Users\<name>`,
 * `X:/Users/<name>`, and `\\host\share\Users\<name>`.
 */
export function redactHomePath(
  value: string,
  homeDir: string | null | undefined = null,
  platform: string = "",
): string {
  let text = String(value ?? "");
  const home = typeof homeDir === "string" ? homeDir.trim().replace(/[\\/]+$/, "") : "";
  if (home) {
    const windows = platform === "win32" || /[\\/]/.test(home);
    const normalize = (entry: string): string => (windows ? entry.replace(/\\/g, "/") : entry);
    const haystack = windows ? normalize(text).toLowerCase() : text;
    const needle = windows ? normalize(home).toLowerCase() : home;
    const after = haystack.startsWith(needle) ? normalize(text).charAt(home.length) : "";
    if (haystack === needle) {
      text = "~";
    } else if (after === "/" || after === "\\") {
      // Preserve the separator style: `/Users/a/p` -> `~/p` and
      // `C:\Users\a\p` -> `~\p` instead of `C:~/p`.
      text = `~${text.slice(home.length)}`;
    }
  }
  return text
    .replace(/\/Users\/[^/\\\s]+/g, "~")
    .replace(/\/home\/[^/\\\s]+/g, "~")
    .replace(/\/root(?=[/\\\s]|$)/g, "~")
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s]+/g, "~")
    .replace(/\\\\[^\\/\s]+[\\/][^\\/\s]+[\\/]Users[\\/][^\\/\s]+/g, "~");
}

/** Redact credentials and home paths from free-form diagnostic text. */
export function sanitizeDiagnosticText(
  value: string,
  homeDir: string | null | undefined = null,
  platform: string = "",
): string {
  return redactHomePath(String(value ?? ""), homeDir, platform)
    // Authorization headers are line-delimited values: redact the entire
    // credential material (Digest commas/quotes included), keeping the scheme.
    .replace(JSON_AUTH_DOUBLE_RE, '$1"<redacted>"')
    .replace(JSON_AUTH_SINGLE_RE, "$1'<redacted>'")
    // Authorization headers embedded inside a JSON string value stop at the
    // closing quote so JSONL / abnormal-exit payloads stay valid JSON.
    .replace(JSON_EMBEDDED_AUTH_RE, (_match, anchor: string, head: string, prefix: string, rest: string, quote: string) => {
      const scheme = /^([A-Za-z][A-Za-z0-9_-]*)\s+/.exec(rest.trimStart());
      return `${anchor}${head}${prefix}${scheme ? `${scheme[1]} ` : ""}<redacted>${quote}`;
    })
    .replace(AUTH_HEADER_RE, (_match, prefix: string, rest: string) => {
      const scheme = /^([A-Za-z][A-Za-z0-9_-]*)\s+/.exec(rest.trim());
      return `${prefix}${scheme ? `${scheme[1]} ` : ""}<redacted>`;
    })
    // Single/double-quoted pseudo-JSON secret fields.
    .replace(JSON_SECRET_DOUBLE_RE, '$1"<redacted>"')
    .replace(JSON_SECRET_SINGLE_RE, "$1'<redacted>'")
    // Bare Authorization schemes (outside a full header), then generic keys.
    .replace(BEARER_RE, "Bearer <redacted>")
    .replace(SECRET_ASSIGNMENT_RE, (_match, prefix: string, dq?: string, sq?: string) => {
      if (dq !== undefined) return `${prefix}"<redacted>"`;
      if (sq !== undefined) return `${prefix}'<redacted>'`;
      return `${prefix}<redacted>`;
    })
    .replace(SECRET_QUERY_RE, "$1<redacted>");
}

function diagnosticBytes(value: unknown): string {
  const bytes = Math.max(0, Math.trunc(Number(value) || 0));
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/**
 * Build a copy-pasteable GitHub issue diagnostic block.
 *
 * Only the fields on `CockpitDoctorWire` and compile-time build metadata are
 * emitted: there is no prompt, transcript, CSRF token, or API key in the input
 * shape. Free-form fields are additionally scrubbed and home paths collapse to
 * `~` so a pasted report never leaks the user's account name.
 */
export function formatSanitizedDiagnostics(
  doctor: CockpitDoctorWire | null | undefined,
  buildInfo: CockpitBuildInfoWire | null | undefined = null,
  options: { homeDir?: string | null; platform?: string } = {},
): string {
  const platform = options.platform ?? doctor?.platform ?? "";
  const clean = (value: unknown): string =>
    sanitizeDiagnosticText(String(value ?? ""), options.homeDir, platform);
  const lines: string[] = ["## Brawn Environment Diagnostics", ""];
  if (buildInfo) {
    lines.push(
      `- **Build:** ${clean(buildInfo.version || "unknown")} · ${clean(buildInfo.git_sha || "unknown")}` +
        (buildInfo.build_id ? ` · ${clean(buildInfo.build_id)}` : ""),
    );
    if (buildInfo.built_at) {
      lines.push(`- **Built at:** ${clean(buildInfo.built_at)}`);
    }
  }
  if (!doctor) {
    lines.push("- **Environment snapshot:** unavailable");
    return `${lines.join("\n")}\n`;
  }
  const executors = Array.isArray(doctor.executors) ? doctor.executors : [];
  const storage = doctor.storage ?? { total_bytes: 0, jobs_count: 0, orphan_worktrees_count: 0 };
  lines.push(
    `- **Platform:** ${clean(doctor.platform)} ${clean(doctor.arch)}`,
    `- **Node:** ${clean(doctor.node_version)}`,
    `- **Git:** ${
      doctor.git_available
        ? clean(doctor.git_version || "available")
        : "unavailable"
    }`,
    `- **SQLite:** ${clean(doctor.sqlite_mode)}${
      doctor.sqlite_health
        ? ` (${clean(doctor.sqlite_health.status)}, WAL ${diagnosticBytes(doctor.sqlite_health.wal_bytes)})`
        : ""
    }`,
    ...(doctor.sqlite_health?.last_recovery
      ? [
          `- **SQLite recovery warning:** quarantined \`${clean(doctor.sqlite_health.last_recovery.backup_name)}\` at ${clean(doctor.sqlite_health.last_recovery.quarantined_at)} (${clean(doctor.sqlite_health.last_recovery.reason)})`,
        ]
      : []),
    `- **Data directory:** ${doctor.data_dir_writable ? "writable" : "not writable"}`,
    `- **Wake channel:** ${clean(doctor.wake_status)} — ${clean(doctor.wake_detail || "no detail")}`,
    `- **Default executor:** ${clean(doctor.default_executor || "none")}`,
    "",
    "### Executors",
    "",
  );
  if (executors.length === 0) {
    lines.push("- none detected");
  } else {
    for (const executor of executors) {
      const status = executor.available ? "available" : "unavailable";
      const version = executor.version ? ` · ${clean(executor.version)}` : "";
      const pathText = executor.path_redacted ? ` · \`${clean(executor.path_redacted)}\`` : "";
      lines.push(`- **${clean(executor.name)}:** ${status}${version}${pathText}`);
    }
  }
  lines.push(
    "",
    "### Storage",
    "",
    `- **Total:** ${diagnosticBytes(storage.total_bytes)} (${Math.max(0, Math.trunc(Number(storage.total_bytes) || 0))} bytes)`,
    `- **Jobs:** ${Math.max(0, Math.trunc(Number(storage.jobs_count) || 0))}`,
    `- **Orphan worktrees:** ${Math.max(0, Math.trunc(Number(storage.orphan_worktrees_count) || 0))}`,
    `- **Checked at:** ${clean(doctor.checked_at)}`,
  );
  return `${lines.join("\n")}\n`;
}
