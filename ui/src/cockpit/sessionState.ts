/**
 * Side-panel session selection rules.
 *
 * Keeping these pure makes the binding behaviour testable: an explicit user
 * selection owns the active conversation, and a backend response may show a
 * conversation without ever becoming the id future polls send back.
 */

export interface SessionFollowState {
  activeConversationId: string;
  displayedConversationId: string;
}

export interface SessionResponse {
  conversationId: string;
}

export interface SessionFollowResult extends SessionFollowState {
  /** True when the visible conversation changed and transient UI must reset. */
  changed: boolean;
}

/** Apply a backend session response without ever changing the active id. */
export function applySessionResponse(
  current: SessionFollowState,
  response: SessionResponse,
): SessionFollowResult {
  const nextId = response.conversationId.trim();
  const displayedConversationId = nextId || current.displayedConversationId;
  return {
    activeConversationId: current.activeConversationId,
    displayedConversationId,
    changed:
      displayedConversationId !== current.displayedConversationId &&
      current.displayedConversationId !== "",
  };
}

/** Only an active conversation may be sent back to the backend. */
export function conversationRequestId(activeConversationId: string): string | null {
  const id = activeConversationId.trim();
  return id || null;
}

/**
 * A cached cockpit snapshot is only safe to paint when it belongs to the exact
 * conversation this panel is already bound to.
 */
export function shouldHydrateCachedSession(
  activeConversationId: string,
  cachedConversationId: string | null | undefined,
): boolean {
  const active = activeConversationId.trim();
  return Boolean(active && cachedConversationId && cachedConversationId === active);
}

/** Session switcher: `null` clears to the unbound picker, any id binds it. */
export function selectedConversationId(selected: string | null): string {
  return selected?.trim() ?? "";
}

export type SessionSelectionMode = "unbound" | "bound";

/**
 * The user's current session selection.
 *
 * `generation` is monotonic and advances on every binding change. A request
 * captures it (plus the expected id) and must be discarded when the live
 * generation has moved on: a slow response for a prior selected
 * conversation must never revert the switcher.
 */
export interface SessionSelection {
  generation: number;
  /** Empty means unbound. */
  activeConversationId: string;
  /**
   * Project root that scopes this selection. Empty means unscoped. A project
   * change is part of the selection identity: re-selecting the same
   * conversation in another project must invalidate in-flight responses.
   */
  projectRoot: string;
}

export interface SessionRequestToken extends SessionSelection {
  mode: SessionSelectionMode;
}

function normalizeProjectRoot(projectRoot: string | null | undefined): string {
  return typeof projectRoot === "string" ? projectRoot.trim() : "";
}

export function createSessionSelection(
  activeConversationId = "",
  projectRoot = "",
): SessionSelection {
  return {
    generation: 0,
    activeConversationId: activeConversationId.trim(),
    projectRoot: normalizeProjectRoot(projectRoot),
  };
}

/** Select a conversation (or clear with `null`), bumping the generation. */
export function advanceSessionSelection(
  current: SessionSelection,
  selected: string | null,
  projectRoot?: string | null,
): SessionSelection {
  const next = selectedConversationId(selected);
  const root =
    projectRoot === undefined
      ? next === current.activeConversationId
        ? current.projectRoot
        : ""
      : normalizeProjectRoot(projectRoot);
  if (next === current.activeConversationId && root === current.projectRoot) {
    return current;
  }
  return {
    generation: current.generation + 1,
    activeConversationId: next,
    projectRoot: root,
  };
}

export function captureSessionRequest(selection: SessionSelection): SessionRequestToken {
  const active = selection.activeConversationId.trim();
  return {
    generation: selection.generation,
    activeConversationId: active,
    projectRoot: normalizeProjectRoot(selection.projectRoot),
    mode: active ? "bound" : "unbound",
  };
}

export function isSessionRequestCurrent(
  token: SessionRequestToken,
  selection: SessionSelection,
): boolean {
  return (
    token.generation === selection.generation &&
    token.activeConversationId === selection.activeConversationId.trim() &&
    normalizeProjectRoot(token.projectRoot) === normalizeProjectRoot(selection.projectRoot)
  );
}

/**
 * Transient panel selections that belong to the *displayed* conversation and
 * must be cleared when a switch lands.
 */
export interface TransientUiSelection {
  sideDetailOpen: boolean;
  selectedJobId: string;
  drawerOpen: boolean;
  sideTab: string;
  /** Expanded Git Graph rows. */
  expandedGraphRows?: readonly string[] | Set<string>;
  /** Hover popover id on the Star Map / Git Graph. */
  hoverPopoverId?: string | null;
  /** Transient Star Map selection. */
  starSelectionId?: string | null;
}

/** Clear every transient selection without touching the committed snapshot. */
export function resetTransientUiSelection<T extends TransientUiSelection>(state: T): T {
  const next = {
    ...state,
    sideDetailOpen: false,
    selectedJobId: "",
    drawerOpen: false,
    sideTab: "overview",
  } as T;
  if ("expandedGraphRows" in state) {
    (next as TransientUiSelection).expandedGraphRows = [];
  }
  if ("hoverPopoverId" in state) {
    (next as TransientUiSelection).hoverPopoverId = null;
  }
  if ("starSelectionId" in state) {
    (next as TransientUiSelection).starSelectionId = null;
  }
  return next;
}

export interface SessionTransitionResult extends SessionFollowResult {
  /** True when a session change reset the transient selections. */
  resetTransient: boolean;
}

/**
 * Apply a session response and clear transient UI selections when the visible
 * conversation changed (e.g. a new panel-open trigger bound another chat).
 */
export function applySessionResponseWithTransient<
  T extends SessionFollowState & TransientUiSelection,
>(current: T, response: SessionResponse): { state: T; result: SessionTransitionResult } {
  const result = applySessionResponse(current, response);
  const next = result.changed
    ? { ...resetTransientUiSelection(current), ...result }
    : { ...current, ...result };
  return {
    state: next as T,
    result: { ...result, resetTransient: result.changed },
  };
}

const HOST_CONVERSATION_ID_KEYS = [
  "conversationId",
  "conversation_id",
  "sessionId",
  "session_id",
  "threadId",
  "thread_id",
] as const;

const LEGACY_CONVERSATION_KEY_RE = /^(?:conversation|session|thread|cascade)_?id$/i;

/** Host metadata may use any of these keys across MCP host versions. */
export function hostConversationIdFromContext(
  context: unknown,
  depth = 0,
  extraKeys: readonly string[] = [],
): string | null {
  if (context === null || typeof context !== "object" || depth > 4) return null;
  const record = context as Record<string, unknown>;
  for (const key of [...HOST_CONVERSATION_ID_KEYS, ...extraKeys]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const [key, value] of Object.entries(record)) {
    if (LEGACY_CONVERSATION_KEY_RE.test(key) && typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  for (const value of Object.values(record)) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const nested = hostConversationIdFromContext(value, depth + 1, extraKeys);
      if (nested) return nested;
    }
  }
  return null;
}
