/**
 * Trajectory surface wire contracts.
 *
 * Pure declarations shared by the backend trajectory projector and the panel.
 * Field names are the literal snake_case JSON keys. No runtime imports.
 */

export type TrajectoryStepKind =
  | "user"
  | "assistant"
  | "tool"
  | "subtool"
  | "system"
  | "compaction"
  | "error";

export type TrajectoryTurnKind = "turn" | "between";

export interface TrajectoryUsage {
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  total_prompt_tokens: number;
  cache_hit_rate: number;
}

export interface TrajectoryToolCall {
  name: string;
  label: string;
  server: string | null;
  tool: string | null;
  args_preview: string;
  has_detail: boolean;
  /** Stable call id when the transcript records one. */
  call_id: string | null;
  /** Zero-based call position inside the source transcript row. */
  call_index: number | null;
  /** Root call id for nested dispatches; null for a root call. */
  parent_call_id: string | null;
  /** Nesting depth below the assistant step, starting at 0. */
  depth: number;
  status: string;
  /** The generic transcript row that carries this call's result. */
  result_step_index: number | null;
  result_preview: string;
  duration_ms: number | null;
  duration_estimated: boolean;
  subtools: TrajectoryToolCall[];
}

export interface TrajectoryToolCallDetail {
  name: string;
  server: string | null;
  tool: string | null;
  args: Record<string, unknown>;
  args_text: string;
  args_truncated: boolean;
  result_text: string;
  result_truncated: boolean;
  error: string | null;
  duration_ms: number | null;
  duration_estimated: boolean;
  subtools: TrajectoryToolCallDetail[];
}

export interface TrajectoryStep {
  step_index: number;
  kind: TrajectoryStepKind;
  type: string;
  source: string;
  label: string;
  preview: string;
  created_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  duration_estimated: boolean;
  /** Time from step start to the first output token, when AGY recorded it. */
  ttft_ms: number | null;
  /** Model generation window used for TPS. Null when no native timing exists. */
  model_ms: number | null;
  /** Decode window after the first token; null when the step dispatched tools. */
  decode_ms: number | null;
  /** Output tokens covered by `decode_ms` (reasoning + answer for AGY). */
  decode_tokens: number;
  /** True when the values above came from AGY's conversation database. */
  timing_native: boolean;
  model: string;
  status: string;
  usage: TrajectoryUsage | null;
  tool_calls: TrajectoryToolCall[];
  text_len: number;
  thinking_len: number;
  has_detail: boolean;
  /** Raw AGY transcript row this projected row came from. */
  source_step_index: number | null;
  /** Assistant step that dispatched this tool/subtool row, when known. */
  parent_step_index: number | null;
  /** Nesting depth: user/assistant/system/compaction 0, tool 1, subtool 2+. */
  depth: number;
  /** Stable call id for a tool/subtool row; null for message and ledger rows. */
  call_id: string | null;
  /** Zero-based tool call position inside the source step. */
  call_index: number | null;
}

export interface TrajectoryTurn {
  id: string;
  turn_number: number;
  kind: TrajectoryTurnKind;
  label: string;
  started_at: string;
  ended_at: string;
  steps: TrajectoryStep[];
  usage: TrajectoryUsage;
  llm_ms: number;
  tool_ms: number;
  step_count: number;
  wall_ms: number | null;
}

export interface TrajectoryToolCallCount {
  name: string;
  count: number;
}

export interface TrajectoryTurnStat {
  turn_number: number;
  kind: TrajectoryTurnKind;
  label: string;
  started_at: string;
  ended_at: string;
  wall_ms: number | null;
  steps: number;
  /** Last measured prompt size in the turn (the DSH "latest" context basis). */
  context_tokens: number;
  /** Sum of every measured prompt in the turn (the DSH "cumulative" basis). */
  context_cumulative_tokens: number;
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  total_prompt_tokens: number;
  cache_hit_rate: number;
  llm_ms: number;
  tool_ms: number;
  /** Sum of native TTFT values; divide by `ttft_steps` for the average. */
  ttft_ms: number | null;
  /** Number of assistant steps that contributed to `ttft_ms`. */
  ttft_steps: number;
  /** Generation window used for the TPS ratio. */
  decode_ms: number | null;
  decode_tokens: number;
  /** Output tokens over the generation window. */
  tps: number | null;
  tool_calls: TrajectoryToolCallCount[];
  tool_errors: number;
  /** Non-step rows (compaction/system/error) shown inside this turn. */
  events: TrajectoryStepStat[];
  step_details: TrajectoryStepStat[];
}

export interface TrajectoryStepStat {
  step_index: number;
  kind: TrajectoryStepKind;
  label: string;
  detail: string;
  status: string;
  /** Model that produced this step, when the transcript recorded one. */
  model: string;
  started_at: string;
  context_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_hit_rate: number;
  ttft_ms: number | null;
  model_ms: number | null;
  decode_ms: number | null;
  decode_tokens: number;
  tps: number | null;
  timing_native: boolean;
  tool_ms: number | null;
  wall_ms: number | null;
  tool_calls: TrajectoryToolCallCount[];
  tool_errors: number;
  tool_pending: number;
}

/** One local executor job attached to the current project. */
export interface TrajectoryExecutor {
  job_id: string;
  title: string;
  executor: string;
  model: string;
  status: string;
  project_name: string;
  project_root: string | null;
  created_at: string;
  finished_at: string;
  duration_ms: number | null;
  exit_code: number | null;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  total_tokens: number;
  stdout_preview: string;
  stderr_preview: string;
  stdout_lines: number;
  stderr_lines: number;
  event_count: number;
}

export interface TrajectoryExecutorDetail {
  surface: "trajectory_executor";
  job_id: string;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface TrajectoryStats {
  turns: number;
  steps: number;
  llm_ms: number;
  tool_ms: number;
  ttft_ms: number | null;
  ttft_steps: number;
  decode_ms: number | null;
  decode_tokens: number;
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  total_prompt_tokens: number;
  cache_hit_rate: number;
  estimated: boolean;
  by_kind: Record<string, number>;
  by_turn: TrajectoryTurnStat[];
}

export interface TrajectoryConversationRef {
  id: string;
  title: string;
  project_name: string;
  updated_at: string;
  turns_count: number;
}

export interface TrajectoryPayload {
  surface: "trajectory";
  generated_at: string;
  conversation_id: string | null;
  title: string;
  project_name: string;
  project_root: string | null;
  model: string;
  total_steps: number;
  returned_steps: number;
  truncated: boolean;
  turns: TrajectoryTurn[];
  stats: TrajectoryStats;
  conversations: TrajectoryConversationRef[];
  executors: TrajectoryExecutor[];
}

export interface TrajectoryStepDetail {
  surface: "trajectory_step";
  conversation_id: string;
  step_index: number;
  kind: TrajectoryStepKind;
  type: string;
  label: string;
  created_at: string;
  duration_ms: number | null;
  duration_estimated: boolean;
  model: string;
  status: string;
  usage: TrajectoryUsage | null;
  text: string;
  text_truncated: boolean;
  thinking: string;
  thinking_truncated: boolean;
  tool_calls: TrajectoryToolCallDetail[];
  has_more: boolean;
  source_step_index: number | null;
  parent_step_index: number | null;
  depth: number;
  call_id: string | null;
}

export interface TrajectoryRequestOptions {
  conversationId?: string | null;
  projectRoot?: string | null;
  limit?: number;
  beforeStep?: number | null;
  maxChars?: number;
}

/** Alias used by consumers that name the payload after its surface. */
export type TrajectorySnapshot = TrajectoryPayload;
