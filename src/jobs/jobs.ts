// Asynchronous job orchestration for DeepSeek Harness, Claude Code, and Codex.
//
// This file is the stable, thin facade. It re-exports the complete public
// surface (constants, helpers, option types, `JobManager`) so existing imports
// keep working unchanged, while the implementation is split into focused
// modules:
//
//   types.ts       wire-contract types and constants
//   helpers.ts     cwd/project/settings/text primitives
//   text.ts        log tails, truncation, titles, failure details
//   store.ts       meta.json IO, index scan, field backfill, diff evidence
//   runner.ts      spawn, monitor loop, timeouts, finalize
//   dispatch.ts    dispatchTask / resumeTask orchestration
//   dashboard.ts   dashboard aggregation and session auto-follow
//   actions.ts     app actions, task details, merge, manage, wait/poll
//   executors/     ExecutorAdapter implementations + registry
//   manager.ts     `JobManager` assembly
//
// Wire-visible field names stay snake_case so the existing dashboard, waiters,
// and MCP tool schemas keep working unchanged. Isolated worktrees are created
// on branch `brawn/${jobId}` by dispatchTask.

export {
  ALL_BATCHES,
  ALL_PROJECTS_NAME,
  ALL_PROJECTS_ROOT,
  BLOCKED_ROOTS,
  IDLE_POLL_INTERVAL_SEC,
  IDLE_STATE_STALL_SEC,
  IDLE_STATE_WARN_SEC,
  LOOP_CHECK_INTERVAL_SEC,
  ORPHAN_LOG_SETTLE_SEC,
  OUTPUT_HEARTBEAT_INTERVAL_SEC,
  ROLE_PREAMBLES,
  ROLE_TITLES,
  VALID_DELEGATION_GRANULARITIES,
  VALID_EXECUTORS,
  VALID_MODES,
  VALID_PHASES,
  VALID_ROLES,
} from "./types";

export type {
  AppJobActionOptions,
  DashboardOptions,
  Dict,
  DispatchTaskOptions,
  JobManagerOptions,
  ResumeTaskOptions,
  TaskDetailsOptions,
  WorkspaceBaseline,
} from "./types";

export {
  _orb_state,
  _orb_status_text,
  ensureStateDir,
  getDelegationGranularity,
  inferMode,
  modelProvider,
  normalizeDelegationGranularity,
  normalizeIdleTimeout,
  normalizeTimeout,
  parseTimestamp,
  resolveDefaultExecutor,
  resolveDefaultExecutorSafe,
  resolveProjectIdentity,
  resolveStateDir,
  setDefaultExecutor,
  setDelegationGranularity,
  shellQuote,
  validateCwd,
  vendor,
} from "./helpers";

export { filterBenignStderr, isBenignStderrLine } from "./text";
export { buildCliCommand, missingExecutorMessage } from "./executors/registry";
export {
  createAcpAdapter,
  parseAcpTranscript,
  type AcpAdapterOptions,
  type AcpTranscriptResult,
} from "./executors/acp";
export { extractClaudeResult } from "./executors/claude";
export { scanCodexJsonl } from "./executors/codex";
export {
  loadAgentProfiles,
  resolveAgentProfile,
  type AgentProfile,
} from "./profiles";
export {
  DEFAULT_EXECUTOR_PRICING,
  analyzeDelegationBenchmark,
  classifyParetoFrontier,
  estimateJobCostUsd,
  percentile,
  type DelegationBenchmarkOptions,
  type DelegationBenchmarkReport,
  type DelegationBenchmarkTotals,
  type DelegationStrategySummary,
  type GranularityCurvePoint,
  type ParetoClassification,
  type ParetoPoint,
  type ParetoStatus,
  type TokenPricingRates,
} from "./delegation_benchmark";
export { JobManager } from "./manager";

import * as dsh from "./dsh";
import {
  getDelegationGranularity,
  modelProvider,
  normalizeIdleTimeout,
  normalizeTimeout,
  parseTimestamp,
  resolveProjectIdentity,
  validateCwd,
  vendor,
} from "./helpers";
import { extractClaudeResult } from "./executors/claude";
import { scanCodexJsonl } from "./executors/codex";

// Snake_case aliases exposed as part of the public API.
export const _extract_claude_result = extractClaudeResult;
export const _extract_dsh_result = dsh.extractDshResult;
export const _scan_codex_jsonl = scanCodexJsonl;
export const _normalize_timeout = normalizeTimeout;
export const _normalize_idle_timeout = normalizeIdleTimeout;
export const _parse_timestamp = parseTimestamp;
export const _validate_cwd = validateCwd;
export const _resolve_project_identity = resolveProjectIdentity;
export const _vendor = vendor;
export const _model_provider = modelProvider;
export const _get_delegation_granularity = getDelegationGranularity;
