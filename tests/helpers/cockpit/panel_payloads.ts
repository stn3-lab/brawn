// Shared payload builders and panel-conversation binding helpers.
// These functions are transport-agnostic: tools, app endpoints, and the
// JSON-RPC layer all shape their responses through them.

import { ALL_PROJECTS_ROOT, JobManager } from "../../../src/jobs/jobs";
import { ContextMonitor } from "../../../src/cockpit/context_monitor";
import {
  conversationJobCounts,
  recentSessionsFor,
} from "../../../src/cockpit/bridge/session_view";
import { normalizeConversationId } from "../../../src/shared/conversation_id";
import { UNBOUND_CONVERSATION_SENTINEL } from "../../../src/shared/panel_session";
import {
  listPendingCompletions,
  pendingCompletionSummary,
  pruneStalePendingCompletions,
} from "../../../src/wake/pending_completions";

export type Dict = Record<string, any>;

/** The manager/monitor pair every tool handler operates against. */
export interface ToolHost {
  readonly manager: JobManager;
  readonly monitor: ContextMonitor;
}

/** Conversation binding resolved once per tool call from args + host metadata. */
export interface ToolCallContext {
  explicitConversationId: string | null;
  hostConversationId: string | null;
  requestedConversationId: string | null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const HOST_CONVERSATION_KEYS = [
  "conversation_id",
  "conversationId",
  "cascade_id",
  "cascadeId",
  "session_id",
  "sessionId",
] as const;

export function isRecord(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extract a host-supplied conversation id from MCP tool-call metadata.
 *
 * Hosts differ: Antigravity may send `cascadeId`, other clients `session_id`,
 * and MCP Apps may nest the value under `_meta.ui`. Search a few levels while
 * still only trusting the known conversation keys.
 */
export function metaConversationId(meta: unknown, depth = 0): string | null {
  if (!isRecord(meta) || depth > 4) return null;
  for (const key of HOST_CONVERSATION_KEYS) {
    const value = meta[key];
    const id = normalizeConversationId(value);
    if (id) return id;
  }
  for (const value of Object.values(meta)) {
    if (isRecord(value)) {
      const nested = metaConversationId(value, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

export function toolCallMeta(req: Dict, params: Dict): Dict {
  const merged: Dict = {};
  for (const source of [req._meta, req.extra, params._meta, params.meta, params.extra]) {
    if (isRecord(source)) Object.assign(merged, source);
  }
  return merged;
}

export function conversationFromArgs(args: Dict): string | null {
  for (const key of HOST_CONVERSATION_KEYS) {
    const id = normalizeConversationId(args[key]);
    if (id) return id;
  }
  return null;
}

export function resolvePanelConversation(
  args: Dict,
  meta: Dict,
): { explicit: string | null; host: string | null } {
  const explicit = conversationFromArgs(args);
  const host = explicit ? null : metaConversationId(meta);
  return { explicit, host };
}

/**
 * Requested conversation that this window may trust.
 *
 * Explicit tool arguments are authoritative (a user may deliberately pin any
 * conversation). A host `_meta` id is dropped when its presence lock proves a
 * different live LS owns it, so another window's metadata cannot retarget this
 * window's polls.
 */
export function trustedRequestedConversationId(
  manager: JobManager,
  context: ToolCallContext,
): string | null {
  if (context.explicitConversationId) return context.explicitConversationId;
  if (
    context.hostConversationId &&
    !manager.conversationOwnedByThisWindow(context.hostConversationId)
  ) {
    return null;
  }
  return context.requestedConversationId;
}

/** Resolve the calling panel's conversation from args or host metadata. */
export function resolvePanelSession(
  args: Dict,
  meta: Dict,
): { explicit: string | null; host: string | null } {
  return resolvePanelConversation(args, meta);
}

export function contextMonitorPayload(
  monitor: ContextMonitor,
  options: {
    conversationId?: string | null;
    window?: string | null;
    projectRoot?: string | null;
    unbound?: boolean;
  } = {},
): Dict {
  const payload = monitor.snapshot(
    options.conversationId ?? null,
    options.window ?? null,
    options.projectRoot ?? null,
  ) as Dict;
  const context = payload.context;
  payload.unbound = options.unbound === true;
  const summary = {
    surface: payload.surface,
    conversation_id: payload.active_conversation_id,
    title: context.title,
    total_used_tokens: context.total_used_tokens,
    window_limit: context.window_limit,
    used_pct: context.used_pct,
    free_space_tokens: context.free_space_tokens,
    alerts: payload.alerts.length,
    window: payload.window,
    unbound: payload.unbound,
  };
  return { _content: summary, _structured: payload };
}

export function trajectoryPayload(
  monitor: ContextMonitor,
  options: {
    conversationId?: string | null;
    projectRoot?: string | null;
    limit?: number;
    beforeStep?: number | null;
    unbound?: boolean;
  } = {},
): Dict {
  const payload = monitor.trajectorySnapshot({
    conversationId: options.conversationId ?? null,
    projectRoot: options.projectRoot ?? null,
    limit: options.limit,
    beforeStep: options.beforeStep ?? null,
  }) as Dict;
  payload.unbound = options.unbound === true;
  return {
    _content: {
      surface: payload.surface,
      conversation_id: payload.conversation_id,
      title: payload.title,
      total_steps: payload.total_steps,
      returned_steps: payload.returned_steps,
      truncated: payload.truncated,
      turns: payload.stats.turns,
      steps: payload.stats.steps,
      llm_ms: payload.stats.llm_ms,
      tool_ms: payload.stats.tool_ms,
      estimated: payload.stats.estimated,
      executors: payload.executors.length,
      unbound: payload.unbound,
      },
    _structured: payload,
  };
}

/** Re-sync every tracked sidebar title after a settings toggle is persisted. */

/** Build the effective settings summary echoed by update_settings. */
export function settingsSummary(settings: Dict): Dict {
  return {
    delegation_granularity: settings.delegation_granularity,
    default_executor: settings.default_executor,
    disabled_executors: settings.disabled_executors ?? [],
    strict_delegate: settings.strict_delegate,
    poll_guard_enabled: settings.poll_guard_enabled,
    context_warn_pct: settings.context_warn_pct,
    context_critical_pct: settings.context_critical_pct,
    ttl_warning_enabled: settings.ttl_warning_enabled,
    ttl_warning_minutes: settings.ttl_warning_minutes,
    language: settings.language,
    developer_tools_enabled: settings.developer_tools_enabled,
    sidebar_title_status: settings.sidebar_title_status,
    sidebar_title_style: settings.sidebar_title_style,
    interjected_wake_mode: settings.interjected_wake_mode,
    interjected_wake_grace_sec: settings.interjected_wake_grace_sec,
    env_overrides: settings.env_overrides ?? {},
  };
}
