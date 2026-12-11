// Shared payload builders and panel-conversation binding helpers.
// These functions are transport-agnostic: tools, app endpoints, and the
// JSON-RPC layer all shape their responses through them.

import { ALL_PROJECTS_ROOT, JobManager } from "../jobs/jobs";
import { ContextMonitor } from "../cockpit/context_monitor";
import {
  conversationJobCounts,
  recentSessionsFor,
} from "../cockpit/bridge/session_view";
import { normalizeConversationId } from "../shared/conversation_id";
import {
  freshPanelOpenIntent,
  readPanelActiveSessions,
  UNBOUND_CONVERSATION_SENTINEL,
} from "../shared/panel_session";
import {
  listPendingCompletions,
  pendingCompletionSummary,
  pruneStalePendingCompletions,
} from "../wake/pending_completions";
import { syncAllSidebarTitles } from "../cockpit/sidebar_title";
import { SIDE_PANEL_URI } from "./resources";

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

/** Wire-shape this process's in-memory panel-open record. */
export function panelOpenWire(
  open: {
    conversationId: string;
    projectRoot: string | null;
    seq: number;
  } | null,
): { conversation_id: string; project_root: string | null; seq: number } | null {
  return open
    ? {
        conversation_id: open.conversationId,
        project_root: open.projectRoot,
        seq: open.seq,
      }
    : null;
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
 * Resolve the conversation that owns a model-initiated `open_side_panel`.
 *
 * Precedence: explicit argument → host `_meta` → fresh PreToolUse
 * `panel_open_intent`. The intent exists because Antigravity does not attach
 * `_meta.cascadeId` to aux-pane MCP calls: without it, Conversation A's own
 * panel stayed in global auto-follow and showed Conversation B.
 *
 * A bare `+`-menu open (`{}`) deliberately resolves nothing: it becomes an
 * honest `unbound` panel instead of inheriting another session.
 */
export function resolveOpenPanelOwner(
  manager: JobManager,
  args: Dict,
  explicit: string | null,
  host: string | null,
): {
  conversationId: string | null;
  source: "explicit" | "host" | "bound" | "none";
} {
  // Consume this conversation's hook intent immediately. Otherwise a bare `{}`
  // open within the 15s TTL could still claim the prior intent and bind a panel
  // the user just opened manually. Both explicit and host `_meta` opens count.
  const consumeIntentFor = (conversationId: string): void => {
    freshPanelOpenIntent(manager.stateDir, {
      now: manager.now(),
      conversationId,
      consume: true,
    });
  };
  if (explicit) {
    consumeIntentFor(explicit);
    return { conversationId: explicit, source: "explicit" };
  }
  // Host `_meta` is trusted only when its presence lock (when available) proves
  // this window owns the conversation.
  if (host && manager.conversationOwnedByThisWindow(host)) {
    consumeIntentFor(host);
    return { conversationId: host, source: "host" };
  }
  const windowScope = manager.windowScope();
  // A fresh PreToolUse intent is the only reliable owner for an aux-pane call
  // that carries no explicit/meta id. The hook saw the exact conversation and
  // the intent carries the emitting window's scope, so Window A's intent can
  // never be consumed by Window B.
  const intent = freshPanelOpenIntent(manager.stateDir, {
    now: manager.now(),
    projectRoot: args.project_root ?? args.projectRoot ?? args.cwd ?? null,
    batchId: args.batch_id ?? args.batchId ?? null,
    // A genuinely scopeless server must not use the `ls:unknown` sentinel as
    // an authoritative filter: its own hook intent carries the real scope and
    // the parent-pid alias still proves it belongs to this window.
    scopeKey: windowScope.known ? windowScope.scopeKey : null,
    ownerPpid: process.ppid,
    consume: true,
  });
  if (intent) {
    return { conversationId: intent.conversation_id, source: "host" };
  }
  // An omitted `conversation_id` stays cleanly unbound: project/batch hints
  // must never latch this panel onto whatever conversation the window last
  // bound, let alone another window's session.
  return { conversationId: null, source: "none" };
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

/**
 * Resolve the calling panel's conversation.
 *
 * This deliberately does NOT write `panel_active_session.json`: that file is
 * the *human prompt* signal used to auto-bind a manually opened (`+`) panel.
 * A tool call (even one carrying an explicit `conversation_id`) is not a human
 * prompt, and recording it here let one session's `open_side_panel` hijack
 * another panel. An explicit id is a process-memory `panel_open` binding;
 * `panel_open_intent.json` covers opens that carry no `_meta.cascadeId`.
 */
export function resolvePanelSession(
  args: Dict,
  meta: Dict,
): { explicit: string | null; host: string | null } {
  return resolvePanelConversation(args, meta);
}

export function dashboardPayload(
  manager: JobManager,
  options: {
    projectRoot?: string | null;
    cwd?: string | null;
    batchId?: string | null;
    jobId?: string | null;
    scope?: "session" | "project" | null;
    conversationId?: string | null;
    /** How `conversationId` was chosen; echoed so the UI knows the source. */
    conversationSource?: "explicit" | "host" | "bound" | "none";
    /** Context monitor used to resolve the real title/recent sessions. */
    monitor?: ContextMonitor | null;
    /** A manual `+` open with no owner yet: paint "waiting to bind". */
    unbound?: boolean;
    /** This window's in-memory panel open record, echoed to the side panel. */
    panelOpen?: {
      conversationId: string;
      projectRoot: string | null;
      seq: number;
    } | null;
    /** True when this open happened while delivering a completion wake. */
    wakeTurn?: boolean;
    /** False when this open did not advance the in-memory panel sequence. */
    panelOpenUpdated?: boolean;
    limit?: number;
  } = {},
): Dict {
  const surface = "side_panel";
  const projectArg = options.projectRoot || options.cwd || null;
  const conversationSource = options.conversationSource;
  const unbound = options.unbound === true;
  // A host/explicit conversation is authoritative: scope the dashboard to that
  // session so another conversation's jobs can never leak into the panel.
  const pinnedScope =
    options.scope === null || options.scope === undefined
      ? conversationSource === "explicit" ||
        conversationSource === "host" ||
        conversationSource === "bound"
        ? "session"
        : null
      : options.scope;
  const state = manager.getDashboardState({
    limit: options.limit ?? 40,
    selectedJobId: options.jobId ?? null,
    batchId: options.batchId ?? null,
    // An unbound manual panel must not inherit the global active project's
    // header either.
    projectRoot: unbound ? ALL_PROJECTS_ROOT : projectArg,
    scope: pinnedScope,
    // The sentinel matches no real `origin_conversation_id`, so an unbound
    // panel's job list is genuinely empty rather than another session's work.
    conversationId: unbound
      ? UNBOUND_CONVERSATION_SENTINEL
      : options.conversationId ?? null,
  });
  const activeProject = state.active_project ?? {};
  const activeRoot = activeProject.project_root;
  if (projectArg && activeRoot && activeRoot !== ALL_PROJECTS_ROOT) {
    manager.saveActiveContext(activeRoot, activeProject.project_name, state.focus_batch_id);
  }
  state.surface = surface;
  const conversationId = unbound
    ? ""
    : state.session?.conversation_id ?? manager.currentConversationId();
  let conversationTitle =
    !unbound && state.session && typeof state.session.title === "string"
      ? state.session.title
      : null;
  if (!unbound && conversationId && options.monitor) {
    try {
      const snapshot = options.monitor.snapshotWithWindows(conversationId, null, null);
      const primary = snapshot.primary as Dict;
      const conversations = Array.isArray(primary.conversations)
        ? (primary.conversations as Dict[])
        : [];
      const match = conversations.find(
        (entry) => entry.conversation_id === conversationId,
      );
      const context = isRecord(primary.context) ? primary.context : {};
      conversationTitle =
        (match && typeof match.title === "string" && match.title.trim()
          ? match.title.trim()
          : typeof context.title === "string" && context.title.trim()
            ? context.title.trim()
            : conversationTitle) ?? null;
      if (state.session && typeof state.session === "object") {
        const recent = recentSessionsFor(
          conversations,
          conversationId,
          projectArg,
          conversationJobCounts(manager),
          {
            allProjects: !projectArg || projectArg === ALL_PROJECTS_ROOT,
            panelState: readPanelActiveSessions(manager.stateDir),
            jobManager: manager,
          },
        );
        state.session.recent_sessions = recent;
        if (!conversationTitle) {
          const own = recent.find(
            (entry) => entry.conversation_id === conversationId,
          );
          conversationTitle = own?.title ?? null;
        }
      }
    } catch {
      // Title/recent enrichment is best effort and must never break an open.
    }
  }
  if (unbound && options.monitor) {
    // Frame 1 of a manual `+` open: show the clickable "waiting to bind"
    // picker immediately instead of waiting for the first 2.5s poll. Keep the
    // session unbound and its conversation id null.
    try {
      const snapshot = options.monitor.snapshotWithWindows(null, null, null);
      const conversations = Array.isArray(snapshot.primary.conversations)
        ? (snapshot.primary.conversations as Dict[])
        : [];
      if (state.session && typeof state.session === "object") {
        state.session.recent_sessions = recentSessionsFor(
          conversations,
          null,
          null,
          conversationJobCounts(manager),
          {
            allProjects: true,
            panelState: readPanelActiveSessions(manager.stateDir),
            jobManager: manager,
          },
        );
      }
    } catch {
      // Best effort: an unbound open must never fail because of list enrichment.
    }
  }
  if (state.session && typeof state.session === "object") {
    state.session.title = unbound ? null : conversationTitle;
    if (!Array.isArray(state.session.recent_sessions)) {
      state.session.recent_sessions = [];
    }
  }
  const resolvedSource = unbound
    ? "unbound"
    : conversationSource ??
      (options.conversationId ? "explicit" : conversationId ? "bound" : "none");
  if (state.session && typeof state.session === "object") {
    state.session.source = resolvedSource;
    // Backend `pinned` is provenance only; the side panel owns the user's
    // explicit Pin toggle locally.
    state.session.pinned = false;
    state.session.unbound = unbound;
    state.session.opened_at = null;
    if (unbound) {
      state.session.conversation_id = null;
      state.session.title = null;
    }
    if (!Array.isArray(state.session.recent_sessions)) {
      state.session.recent_sessions = [];
    }
  }
  state.panel_open = panelOpenWire(options.panelOpen ?? null);
  state.wake_turn = options.wakeTurn === true;
  state.panel_open_updated = options.panelOpenUpdated === true;
  // Lazy stale-batch pruning removes zombie inbox entries on the next cockpit
  // refresh.
  pruneStalePendingCompletions(manager.stateDir, conversationId);
  const pending = pendingCompletionSummary(
    listPendingCompletions(manager.stateDir, conversationId),
  );
  state.pending_completions = pending;
  state.pending_completions_count = pending.length;
  const summary = {
    dashboard: SIDE_PANEL_URI,
    surface,
    active_project: activeProject,
    focus_batch_id: state.focus_batch_id,
    focus_job_id: state.focus_job_id,
    session: state.session ?? null,
    jobs: state.summary.total,
    running: state.summary.running,
    pending_completions: pending,
  };
  return { _content: summary, _structured: state };
}

export function contextMonitorPayload(
  monitor: ContextMonitor,
  options: {
    conversationId?: string | null;
    window?: string | null;
    projectRoot?: string | null;
    unbound?: boolean;
    panelOpen?: {
      conversationId: string;
      projectRoot: string | null;
      seq: number;
    } | null;
  } = {},
): Dict {
  const payload = monitor.snapshot(
    options.conversationId ?? null,
    options.window ?? null,
    options.projectRoot ?? null,
  ) as Dict;
  const context = payload.context;
  payload.unbound = options.unbound === true;
  payload.panel_open = panelOpenWire(options.panelOpen ?? null);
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
    panel_open: payload.panel_open,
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
    panelOpen?: {
      conversationId: string;
      projectRoot: string | null;
      seq: number;
    } | null;
  } = {},
): Dict {
  const payload = monitor.trajectorySnapshot({
    conversationId: options.conversationId ?? null,
    projectRoot: options.projectRoot ?? null,
    limit: options.limit,
    beforeStep: options.beforeStep ?? null,
  }) as Dict;
  payload.unbound = options.unbound === true;
  payload.panel_open = panelOpenWire(options.panelOpen ?? null);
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
      panel_open: payload.panel_open,
    },
    _structured: payload,
  };
}

/** Re-sync every tracked sidebar title after a settings toggle is persisted. */
export function syncSidebarTitlesIfPatched(manager: JobManager, patch: unknown): void {
  if (!isRecord(patch)) return;
  if (!("sidebar_title_status" in patch) && patch.reset !== true) return;
  void syncAllSidebarTitles(manager.stateDir, {
    env: manager.environment(),
  }).catch(() => undefined);
}

/** Build the effective settings summary echoed by update_settings. */
export function settingsSummary(settings: Dict): Dict {
  return {
    delegation_granularity: settings.delegation_granularity,
    default_executor: settings.default_executor,
    strict_delegate: settings.strict_delegate,
    poll_guard_enabled: settings.poll_guard_enabled,
    context_warn_pct: settings.context_warn_pct,
    context_critical_pct: settings.context_critical_pct,
    ttl_warning_enabled: settings.ttl_warning_enabled,
    ttl_warning_minutes: settings.ttl_warning_minutes,
    language: settings.language,
    developer_tools_enabled: settings.developer_tools_enabled,
    sidebar_title_status: settings.sidebar_title_status,
    interjected_wake_mode: settings.interjected_wake_mode,
    interjected_wake_grace_sec: settings.interjected_wake_grace_sec,
    env_overrides: settings.env_overrides ?? {},
  };
}
