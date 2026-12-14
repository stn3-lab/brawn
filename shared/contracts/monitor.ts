/**
 * Context & Usage monitor wire contracts.
 *
 * These are the DTOs emitted by the backend monitor and consumed by the panel.
 * They are pure TypeScript declarations: this module has no runtime imports and
 * no dependency on `node:*`, `src/`, `ui/`, or the DOM.
 *
 * Keep the field names snake_case — they are the literal JSON wire keys.
 */

export type UsageWindow = "5h" | "since_reset" | "today" | "7d" | "all";
export type AlertSeverity = "info" | "warning" | "critical";
export type ModelTier = "high" | "medium" | "flash" | "other";

export interface MonitorConversationItem {
  id: string;
  title: string;
  project_name: string;
  project_root: string | null;
  model: string;
  total_used_tokens: number;
  window_limit: number;
  used_pct: number;
  latest_cache_hit_rate: number;
  turns_count: number;
  updated_at: string;
}

export interface ContextBucket {
  key: "messages" | "system_prompt" | "system_tools" | "mcp_tools" | "skills" | "memory_files" | string;
  label: string;
  tokens: number;
  pct: number;
  estimated: boolean;
  expandable: boolean;
  count: number;
}

export interface ContextDeferredItem {
  key: string;
  label: string;
  tokens: number;
  count: number;
}

export interface McpToolDetail {
  name: string;
  loaded: boolean;
  tokens: number;
}

export interface McpServerDetail {
  server: string;
  total_tools: number;
  loaded_tools: number;
  loaded_tokens: number;
  deferred_tokens: number;
  tools: McpToolDetail[];
}

export interface SkillDetail {
  name: string;
  source: string;
  loaded: boolean;
  tokens: number;
}

export interface MemoryFileDetail {
  name: string;
  kind: string;
  tokens: number;
}

export interface TurnCacheItem {
  step_index: number;
  turn_number: number;
  kind: "turn" | "checkpoint";
  created_at: string;
  model: string;
  model_tier: ModelTier;
  label: string;
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  total_prompt_tokens: number;
  cache_hit_rate: number;
  is_cold_start: boolean;
  gap_sec: number | null;
  in_active_window: boolean;
}

export interface TurnSummary {
  active_turns: number;
  active_avg_cache_hit_rate: number;
  active_cold_starts: number;
  all_turns: number;
  all_avg_cache_hit_rate: number;
  all_cold_starts: number;
  all_cold_start_tokens: number;
  latest_cache_hit_rate: number;
  latest_is_cold_start: boolean;
}

export interface ContextBreakdownDetails {
  mcp_tools: { total_count: number; loaded_count: number; servers: McpServerDetail[] };
  skills: { total_count: number; loaded_count: number; items: SkillDetail[] };
  memory_files: { total_count: number; items: MemoryFileDetail[] };
}

export interface ContextBreakdown {
  conversation_id: string | null;
  title: string;
  project_name: string;
  model: string;
  model_tier: ModelTier;
  total_used_tokens: number;
  window_limit: number;
  used_pct: number;
  autocompact_buffer_tokens: number;
  autocompact_buffer_pct: number;
  free_space_tokens: number;
  free_space_pct: number;
  compaction_count: number;
  last_compaction_at: string | null;
  last_activity_at: string | null;
  idle_sec: number | null;
  buckets: ContextBucket[];
  deferred: ContextDeferredItem[];
  details: ContextBreakdownDetails;
  turns: TurnCacheItem[];
  turn_summary: TurnSummary;
}

export interface MonitorAlert {
  id: string;
  severity: AlertSeverity;
  title: string;
  detail: string;
  action_hint: string;
}

export interface UsageModelRow {
  model: string;
  tier: ModelTier;
  calls: number;
  uncached_input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cache_hit_rate: number;
}

export interface UsageConversationRow {
  conversation_id: string;
  title: string;
  project_name: string;
  calls: number;
  uncached_input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cache_hit_rate: number;
  cold_start_count: number;
  last_active_at: string;
}

export interface UsageTimelineBucket {
  bucket_key: string;
  label: string;
  uncached_input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cold_start_tokens: number;
  calls: number;
}

export interface DailyCalendarCell {
  date_key: string;
  label: string;
  weekday: number;
  uncached_input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cold_start_tokens: number;
  cold_start_count: number;
  calls: number;
  executor_tokens: number;
  executor_uncached_tokens: number;
}

export interface ExecutorUsageRow {
  executor: string;
  jobs: number;
  input_tokens: number;
  uncached_input_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cache_hit_rate: number;
  cost_usd: number;
}

export interface ExecutorModelUsageRow {
  model: string;
  executor: string;
  jobs: number;
  input_tokens: number;
  uncached_input_tokens: number;
  cache_creation_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_rate: number;
  cost_usd: number;
}

/**
 * Effective settings echoed in the Context & Usage payload. `<stateDir>/
 * config.json` is the single source of truth. Fields outside the unified shape
 * (`compact_warn_tokens`, `reset_mode`, `weekly_reset_*`, `custom_reset_iso`,
 * `context_window_override`, `theme`) are not surfaced.
 */
export interface MonitorSettings {
  delegation_granularity: "coarse" | "balanced" | "fine";
  default_executor: "dsh" | "claude" | "codex" | "agy";
  /** Explicitly disabled local agents. */
  disabled_executors?: ("dsh" | "claude" | "codex" | "agy")[];
  strict_delegate: boolean;
  poll_guard_enabled: boolean;
  context_warn_pct: number;
  context_critical_pct: number;
  ttl_warning_enabled: boolean;
  ttl_warning_minutes: number;
  language: "auto" | "zh" | "en";
  developer_tools_enabled: boolean;
  sidebar_title_status: boolean;
  /** Prefix style for sidebar status indicators: `emoji` (⚡/🔴/🔔) or `symbols` (◉/✕/◎). */
  sidebar_title_style?: "emoji" | "symbols";
  /** Plan A: `auto_after_grace` (default) or strict `manual`. */
  interjected_wake_mode: "auto_after_grace" | "manual";
  /** Quiet grace window, integer seconds 0..300. */
  interjected_wake_grace_sec: number;
  /** Terminal jobs kept on disk before retention pruning. */
  retention_max_jobs?: number;
  /** Terminal job age (days) after which retention prunes. */
  retention_max_days?: number;
  /** `dsh` reasoning effort for all roles; `inherit` keeps the model default. */
  dsh_reasoning_effort?: "inherit" | "low" | "high" | "max";
  /** `dsh` explorer effort; `inherit` falls back to `dsh_reasoning_effort`. */
  dsh_explorer_reasoning_effort?: "inherit" | "low" | "high" | "max";
  /**
   * Surface the cockpit automatically once per conversation: a sidecar pill in
   * Antigravity or a single local browser tab in standalone mode.
   */
  auto_open_panel?: boolean;
  /** Session activation policy: `opt_in` (standby default) or `always_on`. */
  session_activation_mode?: "opt_in" | "always_on";
  /** Automatic GitHub release update checks for manual installs (default true). */
  update_check_enabled?: boolean;
}

export interface GeminiUsageWindow {
  calls: number;
  uncached_input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  total_prompt_tokens: number;
  total_tokens: number;
  cache_hit_rate: number;
  cold_start_count: number;
  cold_start_tokens: number;
  cold_start_share: number;
  by_model: UsageModelRow[];
  by_conversation: UsageConversationRow[];
  timeline: UsageTimelineBucket[];
  daily: DailyCalendarCell[];
}

export interface ExecutorUsageWindow {
  total_jobs: number;
  offloaded_total_tokens: number;
  input_tokens: number;
  uncached_input_tokens: number;
  cache_creation_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cache_hit_rate: number;
  cost_usd: number;
  by_executor: ExecutorUsageRow[];
  by_model: ExecutorModelUsageRow[];
}

export interface UsageWindowSnapshot {
  gemini: GeminiUsageWindow;
  executors: ExecutorUsageWindow;
}

export interface ContextMonitorPayload {
  surface: "context_monitor";
  generated_at: string;
  window: UsageWindow;
  window_label: string;
  window_start_iso: string;
  active_conversation_id: string | null;
  conversations: MonitorConversationItem[];
  context: ContextBreakdown;
  alerts: MonitorAlert[];
  usage: UsageWindowSnapshot;
  settings: MonitorSettings;
}

/** Alias used by consumers that name the payload after its surface. */
export type ContextMonitorSnapshot = ContextMonitorPayload;
/** Alias for the context card portion of the monitor payload. */
export type ComponentBreakdown = ContextBreakdown;

/**
 * Per-conversation token accounting shared by the monitor and the cockpit
 * context card. `input_tokens` is uncached input only.
 */
export interface SessionTokenUsage {
  uncached_input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  input_total_tokens: number;
  total_tokens: number;
  cache_hit_rate: number | null;
  calls: number;
  has_data: boolean;
}
