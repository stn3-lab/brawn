/**
 * Panel-active conversation tracking.
 *
 * `active_conversation.json` is the wake-routing binding: it is written only by
 * GeminIron MCP tool calls and is intentionally left untouched by lifecycle
 * hooks. The side panel needs a different signal — "which conversation is the
 * user actually talking in right now" — so PreInvocation/Stop hooks write this
 * separate file. Keeping the two files apart guarantees that merely sending a
 * message in a new conversation can never re-route a pending job completion.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { withFileLock } from "./utils";

type Dict = Record<string, any>;

export type PanelSessionSource = "hook" | "mcp" | "host";

/**
 * Why a tracker entry exists.
 *
 * `panel_active_session.json` is a human-activity signal for the side panel: a
 * background wake-up, a Stop hook, or a model tool call is NOT a user prompt and
 * must never steal a manually opened (`+`) panel from its owner. Entries without
 * this marker are non-prompt writes and are ignored by every selector.
 */
export type PanelSessionCause = "user_prompt";

export interface PanelActiveSession {
  conversation_id: string;
  project_root: string | null;
  updated_at: number;
  source: PanelSessionSource;
  cause?: PanelSessionCause;
  /** Exact LS scope that wrote this human-prompt entry. */
  scope_key?: string | null;
  /** Parent window pid, used only when a scope key is absent. */
  owner_ppid?: number | null;
  /**
   * Monotonic write order within this tracker file. `updated_at` is the
   * wall-clock recency; `seq` breaks ties when a prompt, anchor, and focus
   * happen within the same millisecond (or when tests pass equal `now`).
   */
  seq?: number;
}

export interface PanelActiveSessionState {
  latest: PanelActiveSession | null;
  by_project: Record<string, PanelActiveSession>;
  /** Last sequence number persisted by any tracker write. */
  seq: number;
  /**
   * Exact per-window (LS) tracker entries. A window with a known LS scope must
   * only ever auto-follow its own entry; `latest`/`by_project` are retained for
   * old readers and for genuinely scopeless (legacy) environments.
   */
  by_scope: Record<string, PanelActiveSession>;
  /**
   * Scoped interactive open anchors, kept separate from `by_scope` so a
   * non-human anchor can never evict the window's genuine human prompt.
   */
  by_scope_anchor: Record<string, PanelActiveSession>;
}

const EMPTY_STATE: PanelActiveSessionState = {
  latest: null,
  by_project: {},
  seq: 0,
  by_scope: {},
  by_scope_anchor: {},
};

/** How long a scoped tracker entry is retained before pruning on write. */
export const PANEL_SCOPE_ENTRY_TTL_SEC = 7 * 24 * 3600;

/**
 * A scope key that identifies a concrete window/LS instance.
 *
 * `ls:<pid>:<port>` is the verified live Language Server identity and `pid:<pid>`
 * is its deterministic parent-process fallback. `ls:unknown`, `project:<root>`
 * and empty keys carry no window identity and therefore use the legacy global
 * fallback instead of strict per-window matching.
 */
export function isKnownWindowScopeKey(scopeKey: unknown): boolean {
  if (typeof scopeKey !== "string") return false;
  const key = scopeKey.trim();
  if (!key || key === "ls:unknown" || key.startsWith("project:")) return false;
  return /^ls:(\d+|unknown):\d+$/.test(key) || /^pid:\d+$/.test(key);
}

/**
 * A verified Language Server scope (`ls:<pid>:<port>`).
 *
 * This is the only scope with a positive hub identity. `pid:<n>` remains a
 * useful per-window fallback key, but without a live LS it keeps the legacy
 * monitor fallback instead of enforcing transcript-ownership checks.
 */
export function isVerifiedLsScopeKey(scopeKey: unknown): boolean {
  return (
    typeof scopeKey === "string" &&
    /^ls:\d+:\d+$/.test(scopeKey.trim())
  );
}

/** Numeric LS/window pid encoded in a scope key, when present. */
export function scopeKeyPid(scopeKey: unknown): number | null {
  if (!isKnownWindowScopeKey(scopeKey)) return null;
  const match = String(scopeKey)
    .trim()
    .match(/^(?:ls|pid):(\d+)(?::\d+)?$/);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** How long a just-captured `open_side_panel` intent stays authoritative. */
export const PANEL_OPEN_INTENT_TTL_SEC = 15;

export function panelActiveSessionPath(stateDir: string): string {
  return path.join(stateDir, "panel_active_session.json");
}

export function panelOpenIntentPath(stateDir: string): string {
  return path.join(stateDir, "panel_open_intent.json");
}

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRoot(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "__all__") return null;
  return path.resolve(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
}

function readEntry(
  value: unknown,
  fallbackScopeKey?: string | null,
): PanelActiveSession | null {
  if (!isDict(value)) return null;
  const conversationId =
    typeof value.conversation_id === "string" ? value.conversation_id.trim() : "";
  if (!conversationId) return null;
  const updatedAt = Number(value.updated_at);
  const source =
    value.source === "hook" || value.source === "mcp" || value.source === "host"
      ? value.source
      : "hook";
  // Deliberately do NOT default a missing cause to "user_prompt": writes without
  // a human-prompt cause must stay ineligible for manual-panel auto-binding.
  const cause = value.cause === "user_prompt" ? "user_prompt" : undefined;
  const seqValue = Number(value.seq);
  const explicitScope =
    typeof value.scope_key === "string" && value.scope_key.trim()
      ? value.scope_key.trim()
      : null;
  const scopeKey =
    explicitScope ??
    (isKnownWindowScopeKey(fallbackScopeKey)
      ? String(fallbackScopeKey).trim()
      : null);
  return {
    conversation_id: conversationId,
    project_root: normalizeRoot(value.project_root),
    updated_at: Number.isFinite(updatedAt) ? updatedAt : 0,
    source,
    ...(Number.isFinite(seqValue) && seqValue > 0 ? { seq: seqValue } : {}),
    ...(cause ? { cause } : {}),
    ...(scopeKey ? { scope_key: scopeKey } : {}),
    ...(Number.isInteger(value.owner_ppid)
      ? { owner_ppid: Number(value.owner_ppid) }
      : {}),
  };
}

/** True only for a genuine human-prompt tracker entry. */
export function isUserPromptPanelSession(
  entry: PanelActiveSession | null | undefined,
): entry is PanelActiveSession & { cause: "user_prompt" } {
  return entry?.cause === "user_prompt";
}

/**
 * Newest-first comparator for tracker entries.
 *
 * Wall-clock recency wins when explicit timestamps differ (tests deliberately
 * backdate entries). When the clock is equal — either a real same-millisecond
 * prompt/anchor pair or two writes in one test instant — the strictly higher
 * tracker `seq` wins.
 */
export function comparePanelSessionRecency(
  left: PanelActiveSession,
  right: PanelActiveSession,
): number {
  const clock = right.updated_at - left.updated_at;
  if (Number.isFinite(clock) && clock !== 0) return clock;
  return (right.seq ?? 0) - (left.seq ?? 0);
}

/** Read the tracker, tolerating a missing/corrupt file. */
export function readPanelActiveSessions(stateDir: string): PanelActiveSessionState {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(panelActiveSessionPath(stateDir), "utf8"));
  } catch {
    return { ...EMPTY_STATE, by_project: {}, by_scope: {}, by_scope_anchor: {} };
  }
  if (!isDict(raw)) {
    return { ...EMPTY_STATE, by_project: {}, by_scope: {}, by_scope_anchor: {} };
  }
  const latest = readEntry(raw.latest) ?? readEntry(raw);
  const byProject: Record<string, PanelActiveSession> = {};
  if (isDict(raw.by_project)) {
    for (const [root, value] of Object.entries(raw.by_project)) {
      const entry = readEntry(value);
      const key = normalizeRoot(root);
      if (entry && key) byProject[key] = entry;
    }
  }
  const byScope: Record<string, PanelActiveSession> = {};
  const byScopeAnchor: Record<string, PanelActiveSession> = {};
  if (isDict(raw.by_scope)) {
    for (const [scope, value] of Object.entries(raw.by_scope)) {
      if (!scope) continue;
      const entry = readEntry(value, scope);
      if (!entry) continue;
      // Legacy files briefly stored non-human open anchors in `by_scope`;
      // upgrade them into the dedicated anchor map so they can never evict a
      // human prompt written later.
      if (isUserPromptPanelSession(entry)) byScope[scope] = entry;
      else byScopeAnchor[scope] = entry;
    }
  }
  if (isDict(raw.by_scope_anchor)) {
    for (const [scope, value] of Object.entries(raw.by_scope_anchor)) {
      if (!scope) continue;
      const entry = readEntry(value, scope);
      if (entry) byScopeAnchor[scope] = entry;
    }
  }
  const entries = [
    latest,
    ...Object.values(byProject),
    ...Object.values(byScope),
    ...Object.values(byScopeAnchor),
  ].filter((entry): entry is PanelActiveSession => entry !== null);
  const maxEntrySeq = entries.reduce(
    (best, entry) => Math.max(best, entry.seq ?? 0),
    0,
  );
  const persistedSeq = Number(raw.seq);
  return {
    latest,
    by_project: byProject,
    seq:
      Number.isFinite(persistedSeq) && persistedSeq > 0
        ? Math.max(persistedSeq, maxEntrySeq)
        : maxEntrySeq,
    by_scope: byScope,
    by_scope_anchor: byScopeAnchor,
  };
}

/**
 * Pick the tracker entry for a target project.
 *
 * A project-scoped entry wins. When the caller has no project (or asks for the
 * cross-project view), only the latest global entry is relevant; a global entry
 * that belongs to an entirely different project is not allowed to steal focus.
 */
export function selectPanelActiveSession(
  state: PanelActiveSessionState,
  projectRoot: string | null,
  options: {
    scopeKey?: string | null;
    positiveOwnership?: (conversationId: string) => boolean;
  } = {},
): PanelActiveSession | null {
  const target = normalizeRoot(projectRoot);
  // Migration guard: a known window may read an unscoped/unknown entry, but it
  // must never inherit a foreign `scope_key` from the flat v1 record.
  const scopeKey = options.scopeKey ?? null;
  const targetKnown = isKnownWindowScopeKey(scopeKey);
  const scopeOk = (entry: PanelActiveSession): boolean => {
    if (!isKnownWindowScopeKey(entry.scope_key)) {
      // An unscoped record could belong to any window. Only positive
      // ownership proof may inherit it; a missing identity is not a match.
      return options.positiveOwnership?.(entry.conversation_id) === true;
    }
    return targetKnown && entry.scope_key === scopeKey;
  };
  if (target) {
    const scoped = state.by_project[target];
    if (isUserPromptPanelSession(scoped) && scopeOk(scoped)) return scoped;
    // Match nested roots (the panel may point at a subdirectory of the repo).
    for (const [root, entry] of Object.entries(state.by_project)) {
      if (!isUserPromptPanelSession(entry)) continue;
      if (!scopeOk(entry)) continue;
      if (root.startsWith(`${target}/`) || target.startsWith(`${root}/`)) return entry;
    }
  }
  const latest = state.latest;
  if (!isUserPromptPanelSession(latest)) return null;
  if (!scopeOk(latest)) return null;
  // An identity-less selector must not inherit another window's latest entry.
  if (!target) return targetKnown ? latest : null;
  // Strict isolation: an unprojected (or different-project) latest entry must
  // never hijack a project-scoped side panel. Only entries that demonstrably
  // belong to the target project are eligible.
  if (!latest.project_root) return null;
  const latestRoot = latest.project_root;
  return latestRoot === target ||
    latestRoot.startsWith(`${target}/`) ||
    target.startsWith(`${latestRoot}/`)
    ? latest
    : null;
}

export interface PanelScopeQueryOptions {
  /** Parent (window) pid, used as an alias when an entry has no scope key. */
  ownerPpid?: number | null;
  /** Epoch seconds; enables TTL pruning of very old scoped entries. */
  now?: number;
  /**
   * Live-PID probe. Only passed by callers that can prove liveness in a real
   * runtime; unit fixtures with synthetic `ls:111:6111` keys stay untouched.
   */
  isPidAlive?: (pid: number) => boolean;
  /** Allow the pre-scope global entry when no scoped map exists (default true). */
  allowLegacyFallback?: boolean;
  /**
   * Positive presence-lock proof for a conversation. Required before a known
   * window scope may inherit an unscoped v1 panel entry.
   */
  positiveOwnership?: (conversationId: string) => boolean;
}

function scopeEntryUsable(
  entry: PanelActiveSession,
  options: PanelScopeQueryOptions,
): boolean {
  if (typeof options.now === "number" && Number.isFinite(options.now)) {
    const updatedAt = entry.updated_at;
    if (
      updatedAt > 0 &&
      options.now - updatedAt > PANEL_SCOPE_ENTRY_TTL_SEC
    ) {
      return false;
    }
  }
  if (options.isPidAlive) {
    const pid = scopeKeyPid(entry.scope_key);
    if (pid !== null && !options.isPidAlive(pid)) return false;
  }
  return true;
}

function unscopedLegacyEntryAllowed(
  entry: PanelActiveSession,
  scopeKey: string | null | undefined,
  options: PanelScopeQueryOptions,
): boolean {
  if (!isKnownWindowScopeKey(scopeKey)) return true;
  if (isKnownWindowScopeKey(entry.scope_key)) return true;
  return options.positiveOwnership?.(entry.conversation_id) === true;
}

/**
 * Every tracker entry that belongs to this window/LS scope.
 *
 * The exact `scope_key` is authoritative. A legacy/migrating entry without a
 * scope key is accepted only when its `owner_ppid` matches. A differing scope
 * never matches, even when the parent pid happens to be shared.
 */
export function panelEntriesForScope(
  state: PanelActiveSessionState,
  scopeKey: string | null | undefined,
  options: PanelScopeQueryOptions = {},
): PanelActiveSession[] {
  if (!isKnownWindowScopeKey(scopeKey)) return [];
  const target = String(scopeKey).trim();
  const ownerPpid = Number.isInteger(options.ownerPpid)
    ? Number(options.ownerPpid)
    : null;
  const entries: PanelActiveSession[] = [];
  for (const [key, entry] of Object.entries(state.by_scope ?? {})) {
    const entryScope = entry.scope_key ?? key;
    if (entryScope === target || key === target) {
      if (scopeEntryUsable(entry, options)) entries.push(entry);
      continue;
    }
    if (
      ownerPpid !== null &&
      !isKnownWindowScopeKey(entry.scope_key ?? key) &&
      entry.owner_ppid === ownerPpid &&
      unscopedLegacyEntryAllowed(entry, scopeKey, options)
    ) {
      if (scopeEntryUsable(entry, options)) entries.push(entry);
    }
  }
  return entries;
}

/**
 * Pre-upgrade (v1) entries that are safe for this scope.
 *
 * A flat `latest`/`by_project` entry without a scope key is accepted, and an
 * entry that explicitly names THIS scope is accepted. A foreign known scope is
 * never inherited, even while `by_scope` is still empty.
 */
function migrationPanelEntriesForScope(
  state: PanelActiveSessionState,
  scopeKey: string | null | undefined,
  options: PanelScopeQueryOptions = {},
): PanelActiveSession[] {
  const target =
    typeof scopeKey === "string" && isKnownWindowScopeKey(scopeKey)
      ? scopeKey.trim()
      : null;
  return userPromptPanelSessions(state).filter((entry) => {
    if (!isKnownWindowScopeKey(entry.scope_key)) {
      // Known windows require positive ownership proof for flat v1 records;
      // an unscoped record may belong to any other window.
      return unscopedLegacyEntryAllowed(entry, scopeKey, options);
    }
    return target !== null && entry.scope_key === target;
  });
}

export function anchorEntriesForScope(
  state: PanelActiveSessionState,
  scopeKey: string | null | undefined,
  options: PanelScopeQueryOptions = {},
): PanelActiveSession[] {
  if (!isKnownWindowScopeKey(scopeKey)) return [];
  const target = String(scopeKey).trim();
  const ownerPpid = Number.isInteger(options.ownerPpid)
    ? Number(options.ownerPpid)
    : null;
  const entries: PanelActiveSession[] = [];
  for (const [key, entry] of Object.entries(state.by_scope_anchor ?? {})) {
    const entryScope = entry.scope_key ?? key;
    if (entryScope === target || key === target) {
      if (scopeEntryUsable(entry, options)) entries.push(entry);
      continue;
    }
    if (
      ownerPpid !== null &&
      !isKnownWindowScopeKey(entry.scope_key ?? key) &&
      entry.owner_ppid === ownerPpid
    ) {
      if (scopeEntryUsable(entry, options)) entries.push(entry);
    }
  }
  return entries;
}

export function freshestPanelForScope(
  state: PanelActiveSessionState,
  scopeKey: string | null | undefined,
  lsPidOrOptions: number | null | PanelScopeQueryOptions = {},
): PanelActiveSession | null {
  const options: PanelScopeQueryOptions =
    typeof lsPidOrOptions === "number" || lsPidOrOptions === null
      ? {}
      : lsPidOrOptions;
  if (!isKnownWindowScopeKey(scopeKey)) {
    // An identity-less process must never inherit another window's global
    // `latest`/`by_project` pointer. Scopeless opens stay unbound.
    return null;
  }
  // Human prompts and interactive open anchors both participate, compared by
  // recency. They are stored in separate maps so writing an anchor cannot evict
  // the human entry.
  const scoped = [
    ...panelEntriesForScope(state, scopeKey, options),
    ...anchorEntriesForScope(state, scopeKey, options),
  ].sort(comparePanelSessionRecency);
  if (scoped.length > 0) return scoped[0];
  // Migration only: before any window wrote a scoped entry, the old global
  // tracker is the sole source of truth. Once a scoped map exists, a window
  // with no own entry must stay unbound rather than inherit another window.
  if (options.allowLegacyFallback === false) return null;
  if (Object.keys(state.by_scope ?? {}).length > 0) return null;
  return migrationPanelEntriesForScope(state, scopeKey, options)[0] ?? null;
}

/** Freshest genuine human-prompt entry for this window (never an open anchor). */
export function freshestHumanPanelForScope(
  state: PanelActiveSessionState,
  scopeKey: string | null | undefined,
  options: PanelScopeQueryOptions = {},
): PanelActiveSession | null {
  if (isKnownWindowScopeKey(scopeKey)) {
    const human = panelEntriesForScope(state, scopeKey, options)
      .filter(isUserPromptPanelSession)
      .sort(comparePanelSessionRecency);
    if (human.length > 0) return human[0];
    if (
      options.allowLegacyFallback !== false &&
      Object.keys(state.by_scope ?? {}).length === 0
    ) {
      return migrationPanelEntriesForScope(state, scopeKey, options)[0] ?? null;
    }
    return null;
  }
  const candidate = freshestPanelForScope(state, scopeKey, options);
  return isUserPromptPanelSession(candidate) ? candidate : null;
}

/** Drop expired/dead scoped entries without touching global compatibility maps. */
export function prunePanelScopes(
  byScope: Record<string, PanelActiveSession>,
  options: PanelScopeQueryOptions = {},
): Record<string, PanelActiveSession> {
  const next: Record<string, PanelActiveSession> = {};
  for (const [key, entry] of Object.entries(byScope)) {
    if (!scopeEntryUsable(entry, options)) continue;
    next[key] = entry;
  }
  return next;
}

/**
 * Persist a panel-active conversation. Best-effort: a failed write only means
 * the next poll may briefly keep the previous focus.
 */
export function recordPanelActiveSession(
  stateDir: string,
  options: {
    conversationId?: string | null;
    conversation_id?: string | null;
    projectRoot?: string | null;
    project_root?: string | null;
    source?: PanelSessionSource;
    /**
     * Defaults to `user_prompt`: direct callers are explicit human writes.
     * Pass `null` for a non-human write (e.g. a scoped open anchor), which is
     * ineligible for manual-panel auto-binding.
     */
    cause?: PanelSessionCause | null;
    scopeKey?: string | null;
    scope_key?: string | null;
    ownerPpid?: number | null;
    owner_ppid?: number | null;
    now?: number;
    /** Real-runtime liveness probe used to prune dead scoped entries. */
    isPidAlive?: (pid: number) => boolean;
  },
): PanelActiveSession | null {
  const conversationId = (
    options.conversationId ??
    options.conversation_id ??
    ""
  ).trim();
  if (!conversationId) return null;
  const projectRoot = normalizeRoot(options.projectRoot ?? options.project_root ?? null);
  const entry: PanelActiveSession = {
    conversation_id: conversationId,
    project_root: projectRoot,
    // Real hooks and focus clicks share the same sub-second clock. Flooring
    // one side to whole seconds made a prompt at 1000.9 appear older than an
    // `opened_at` of 1000.7 and left manual panels stuck unbound.
    updated_at:
      typeof options.now === "number" && Number.isFinite(options.now)
        ? options.now
        : Date.now() / 1000,
    source: options.source ?? "hook",
    // Direct callers (hooks that already gated on a real user prompt) default
    // to the eligible cause. Background/anchor writers pass `cause: null`.
    ...(options.cause === null
      ? {}
      : { cause: options.cause ?? "user_prompt" }),
    ...(typeof (options.scopeKey ?? options.scope_key) === "string" &&
    String(options.scopeKey ?? options.scope_key).trim()
      ? { scope_key: String(options.scopeKey ?? options.scope_key).trim() }
      : {}),
    ...(Number.isInteger(options.ownerPpid ?? options.owner_ppid)
      ? { owner_ppid: Number(options.ownerPpid ?? options.owner_ppid) }
      : {}),
  };

  const target = panelActiveSessionPath(stateDir);
  const humanWrite = options.cause !== null;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Two windows write this file concurrently (main app + every VS Code
    // window). The whole read-modify-rename sequence must run under the shared
    // lock or one window's `by_scope` entry silently overwrites another's.
    return withFileLock(target, () => {
      const current = readPanelActiveSessions(stateDir);
      const nextByProject = { ...current.by_project };
      // Non-human open anchors never move the global tracker (that would let
      // an open hijack a manual `+` panel).
      if (humanWrite && projectRoot) nextByProject[projectRoot] = entry;
      const nextByScope = { ...current.by_scope };
      const nextByScopeAnchor = { ...current.by_scope_anchor };
      const scopeKey =
        typeof (options.scopeKey ?? options.scope_key) === "string"
          ? String(options.scopeKey ?? options.scope_key).trim()
          : "";
      // Every accepted tracker write gets a monotonic, cross-map sequence.
      // Wall-clock still decides recency; this is the exact tie-breaker.
      const seq = Math.max(0, current.seq) + 1;
      entry.seq = seq;
      if (
        isKnownWindowScopeKey(scopeKey) ||
        (!humanWrite && scopeKey === LEGACY_FOCUS_SCOPE_KEY)
      ) {
        const targetMap = humanWrite ? nextByScope : nextByScopeAnchor;
        const existing = targetMap[scopeKey];
        // Chronological merge: a stale write (a delayed hook from a background
        // turn) must not replace a fresher entry in its own map. Equal clocks
        // are ordered by the monotonic sequence so an explicit focus click can
        // beat a prompt written in the same millisecond.
        if (!existing || comparePanelSessionRecency(entry, existing) < 0) {
          targetMap[scopeKey] = entry;
        }
      }
      const prunedByScope = prunePanelScopes(nextByScope, {
        now:
          typeof options.now === "number" && Number.isFinite(options.now)
            ? options.now
            : entry.updated_at,
        ...(options.isPidAlive ? { isPidAlive: options.isPidAlive } : {}),
      });
      const prunedAnchors = prunePanelScopes(nextByScopeAnchor, {
        now:
          typeof options.now === "number" && Number.isFinite(options.now)
            ? options.now
            : entry.updated_at,
        ...(options.isPidAlive ? { isPidAlive: options.isPidAlive } : {}),
      });
      const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random()
        .toString(16)
        .slice(2)}.tmp`;
      try {
        fs.writeFileSync(
          tmp,
          `${JSON.stringify({
            version: 2,
            seq,
            latest: humanWrite ? entry : current.latest,
            by_project: nextByProject,
            by_scope: prunedByScope,
            by_scope_anchor: prunedAnchors,
          })}\n`,
          { mode: 0o600 },
        );
        fs.renameSync(tmp, target);
        return entry;
      } finally {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // best effort
        }
      }
    });
  } catch {
    return null;
  }
}

/**
 * Record an interactive focus anchor for a manual session pick.
 *
 * The anchor lives in `by_scope_anchor[scopeKey]` (never `by_scope`, which is
 * reserved for genuine human prompts) so a user click focuses the panel
 * without hard-pinning it. `updated_at` stays truthful (`nowSec`); a strictly
 * higher tracker `seq` breaks same-millisecond ties. This means a prompt at
 * `nowSec + 0.2` supersedes the click naturally instead of being blocked by a
 * future-dated `nowSec + 0.001`.
 *
 * A genuinely scopeless/headless process writes the same non-human anchor into
 * the dedicated legacy focus slot, never into the human-prompt tracker.
 */
export function recordPanelFocusSession(
  stateDir: string,
  options: {
    conversationId?: string | null;
    conversation_id?: string | null;
    projectRoot?: string | null;
    project_root?: string | null;
    scopeKey?: string | null;
    scope_key?: string | null;
    ownerPpid?: number | null;
    owner_ppid?: number | null;
    source?: PanelSessionSource;
    now?: number;
  } = {},
): PanelActiveSession | null {
  const conversationId = (
    options.conversationId ??
    options.conversation_id ??
    ""
  ).trim();
  if (!conversationId) return null;
  const projectRoot = normalizeRoot(options.projectRoot ?? options.project_root ?? null);
  const nowSec =
    typeof options.now === "number" && Number.isFinite(options.now)
      ? options.now
      : Date.now() / 1000;
  const rawScope = options.scopeKey ?? options.scope_key ?? null;
  const scopeKey =
    typeof rawScope === "string" && rawScope.trim() ? rawScope.trim() : null;
  const knownScope = isKnownWindowScopeKey(scopeKey);
  const ownerPpid = Number.isInteger(options.ownerPpid ?? options.owner_ppid)
    ? Number(options.ownerPpid ?? options.owner_ppid)
    : process.ppid;
  return recordPanelActiveSession(stateDir, {
    conversationId,
    projectRoot,
    source: options.source ?? "host",
    // Both paths are non-human anchors. Known windows use their scoped anchor
    // map; headless processes use the dedicated legacy focus slot.
    cause: null,
    scopeKey: knownScope ? scopeKey : LEGACY_FOCUS_SCOPE_KEY,
    ownerPpid,
    now: nowSec,
  });
}

export interface PanelOpenIntent {
  conversation_id: string;
  project_root: string | null;
  /** Best-effort batch hint captured from the open-call arguments. */
  batch_id: string | null;
  updated_at: number;
  /** Exact LS identity of the window that emitted this open intent. */
  scope_key?: string | null;
  /** Parent (Antigravity window) pid, an additional safe identity. */
  owner_ppid?: number | null;
}

/** Bound on retained intents; older entries are pruned oldest-first. */
export const PANEL_OPEN_INTENT_MAX_ENTRIES = 8;

function readOpenIntent(value: unknown): PanelOpenIntent | null {
  if (!isDict(value)) return null;
  const conversationId =
    typeof value.conversation_id === "string" ? value.conversation_id.trim() : "";
  if (!conversationId) return null;
  const updatedAt = Number(value.updated_at);
  const batchId =
    typeof value.batch_id === "string" && value.batch_id.trim()
      ? value.batch_id.trim()
      : null;
  const scopeKey =
    typeof value.scope_key === "string" && value.scope_key.trim()
      ? value.scope_key.trim()
      : null;
  return {
    conversation_id: conversationId,
    project_root: normalizeRoot(value.project_root),
    batch_id: batchId,
    updated_at: Number.isFinite(updatedAt) ? updatedAt : 0,
    ...(scopeKey ? { scope_key: scopeKey } : {}),
    ...(Number.isInteger(value.owner_ppid)
      ? { owner_ppid: Number(value.owner_ppid) }
      : {}),
  };
}

/**
 * Read every retained intent, tolerating a missing, corrupt, or older-format file.
 *
 * The file holds either one intent object or an array of them; accepting both
 * shapes lets an in-flight upgrade keep binding its pending open.
 */
function readOpenIntentEntries(stateDir: string): PanelOpenIntent[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(panelOpenIntentPath(stateDir), "utf8"));
  } catch {
    return [];
  }
  if (Array.isArray(raw)) {
    return raw
      .map(readOpenIntent)
      .filter((entry): entry is PanelOpenIntent => entry !== null);
  }
  if (isDict(raw) && Array.isArray(raw.intents)) {
    return raw.intents
      .map(readOpenIntent)
      .filter((entry): entry is PanelOpenIntent => entry !== null);
  }
  const legacy = readOpenIntent(raw);
  return legacy ? [legacy] : [];
}

function writeOpenIntentEntries(
  stateDir: string,
  entries: readonly PanelOpenIntent[],
): void {
  const target = panelOpenIntentPath(stateDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  fs.writeFileSync(
    tmp,
    `${JSON.stringify({
      version: 2,
      intents: entries.map((entry) => ({
        conversation_id: entry.conversation_id,
        project_root: entry.project_root,
        batch_id: entry.batch_id,
        updated_at: entry.updated_at,
        ...(entry.scope_key ? { scope_key: entry.scope_key } : {}),
        ...(Number.isInteger(entry.owner_ppid)
          ? { owner_ppid: entry.owner_ppid }
          : {}),
      })),
    })}\n`,
    { mode: 0o600 },
  );
  fs.renameSync(tmp, target);
}

/** Drop expired intents and cap the queue at the most recent N entries. */
function pruneOpenIntentEntries(
  entries: readonly PanelOpenIntent[],
  now: number,
  ttlSec: number,
): PanelOpenIntent[] {
  const ttl = Math.max(0, ttlSec);
  const fresh = entries.filter(
    (entry) => entry.updated_at > 0 && now - entry.updated_at <= ttl,
  );
  fresh.sort((left, right) => right.updated_at - left.updated_at);
  return fresh.slice(0, PANEL_OPEN_INTENT_MAX_ENTRIES);
}

/** Same-project match, tolerating nested roots in either direction. */
function projectMatches(intentRoot: string | null, targetRoot: string | null): boolean {
  if (!targetRoot || !intentRoot) return true;
  return (
    intentRoot === targetRoot ||
    intentRoot.startsWith(`${targetRoot}/`) ||
    targetRoot.startsWith(`${intentRoot}/`)
  );
}

/**
 * Record the conversation that is about to call `open_side_panel`.
 *
 * Antigravity does not attach `_meta.cascadeId` to MCP calls originating from
 * aux panes, and passive tab clicks emit no event at all. The PreToolUse hook
 * *does* see the exact conversation milliseconds before the tool runs, so this
 * short-lived intent is the only reliable way to bind a model-initiated open to
 * its owning conversation. It is intentionally separate from the wake-routing
 * binding and is never written by read-only `app_*` polls.
 *
 * Intents are a small bounded queue, not one global last-writer-wins slot:
 * two projects opening panels within the TTL must both be bindable.
 */
export function recordPanelOpenIntent(
  stateDir: string,
  options: {
    conversationId?: string | null;
    conversation_id?: string | null;
    projectRoot?: string | null;
    project_root?: string | null;
    batchId?: string | null;
    batch_id?: string | null;
    now?: number;
    scopeKey?: string | null;
    scope_key?: string | null;
    ownerPpid?: number | null;
    owner_ppid?: number | null;
    /** Skip the read-modify-write lock (tests only). */
    lock?: boolean;
  },
): PanelOpenIntent | null {
  const conversationId = (
    options.conversationId ??
    options.conversation_id ??
    ""
  ).trim();
  if (!conversationId) return null;
  const now =
    typeof options.now === "number" && Number.isFinite(options.now)
      ? options.now
      : Date.now() / 1000;
  const batchIdRaw = options.batchId ?? options.batch_id ?? null;
  const entry: PanelOpenIntent = {
    conversation_id: conversationId,
    project_root: normalizeRoot(options.projectRoot ?? options.project_root ?? null),
    batch_id:
      typeof batchIdRaw === "string" && batchIdRaw.trim()
        ? batchIdRaw.trim()
        : null,
    updated_at: now,
    ...(typeof (options.scopeKey ?? options.scope_key) === "string" &&
    String(options.scopeKey ?? options.scope_key).trim()
      ? { scope_key: String(options.scopeKey ?? options.scope_key).trim() }
      : {}),
    ...(Number.isInteger(options.ownerPpid ?? options.owner_ppid)
      ? { owner_ppid: Number(options.ownerPpid ?? options.owner_ppid) }
      : {}),
  };
  try {
    const target = panelOpenIntentPath(stateDir);
    const write = (): void => {
      const fresh = pruneOpenIntentEntries(
        readOpenIntentEntries(stateDir),
        now,
        PANEL_OPEN_INTENT_TTL_SEC,
      );
      // One slot per owning conversation: a repeated open refreshes it rather
      // than stacking duplicates that would each need to be claimed.
      const next = fresh.filter(
        (existing) => existing.conversation_id !== entry.conversation_id,
      );
      next.unshift(entry);
      writeOpenIntentEntries(stateDir, next.slice(0, PANEL_OPEN_INTENT_MAX_ENTRIES));
    };
    if (options.lock === false) {
      write();
    } else {
      withFileLock(target, write);
    }
    return entry;
  } catch {
    return null;
  }
}

/** Read the freshest raw intent, tolerating a missing/corrupt file. */
export function readPanelOpenIntent(stateDir: string): PanelOpenIntent | null {
  return readOpenIntentEntries(stateDir).reduce<PanelOpenIntent | null>(
    (best, entry) => (!best || entry.updated_at > best.updated_at ? entry : best),
    null,
  );
}

export interface FreshPanelOpenIntentOptions {
  now?: number;
  ttlSec?: number;
  projectRoot?: string | null;
  batchId?: string | null;
  scopeKey?: string | null;
  ownerPpid?: number | null;
  /** Restrict matching to one exact conversation (used to consume an intent). */
  conversationId?: string | null;
  /**
   * Consume the matched intent atomically (default true when a selector is
   * supplied). A claimed intent can never bind a second, unrelated open.
   */
  consume?: boolean;
}

/**
 * Read a *fresh* open intent, optionally requiring it to belong to a project
 * and/or batch.
 *
 * An intent older than `ttlSec` is stale: a later `+`-menu open must never be
 * bound to a conversation that happened to call the tool minutes ago. Matching
 * prefers an exact project+batch hit, then a project hit; an unprojected global
 * intent is the last resort. When a selector is supplied the matched intent is
 * consumed under the file lock so concurrent opens cannot steal each other's
 * binding.
 */
export function freshPanelOpenIntent(
  stateDir: string,
  options: FreshPanelOpenIntentOptions = {},
): PanelOpenIntent | null {
  const now =
    typeof options.now === "number" && Number.isFinite(options.now)
      ? options.now
      : Date.now() / 1000;
  const ttl = Math.max(
    0,
    typeof options.ttlSec === "number" && Number.isFinite(options.ttlSec)
      ? options.ttlSec
      : PANEL_OPEN_INTENT_TTL_SEC,
  );
  const targetRoot = normalizeRoot(options.projectRoot ?? null);
  const targetBatch =
    typeof options.batchId === "string" && options.batchId.trim()
      ? options.batchId.trim()
      : null;
  const targetScope =
    typeof options.scopeKey === "string" && options.scopeKey.trim()
      ? options.scopeKey.trim()
      : null;
  const targetPpid = Number.isInteger(options.ownerPpid)
    ? Number(options.ownerPpid)
    : null;
  const targetConversation =
    typeof options.conversationId === "string" && options.conversationId.trim()
      ? options.conversationId.trim()
      : null;
  // Consuming without any selector would let an unrelated bare poll eat a
  // real open; only selector-driven claims mutate the queue. A window scope
  // counts as a selector so a bare `open_side_panel({})` can claim exactly its
  // own PreToolUse intent.
  const consume =
    options.consume ??
    Boolean(targetRoot || targetBatch || targetScope || targetPpid !== null);
  const identityMatches = (
    entry: PanelOpenIntent,
    entries: readonly PanelOpenIntent[],
  ): boolean => {
    if (!targetScope && targetPpid === null) return true;
    // Scope is authoritative whenever both sides have it: a shared ppid must
    // never let a differing scope match.
    if (targetScope && entry.scope_key) {
      return entry.scope_key === targetScope;
    }
    if (targetPpid !== null && Number.isInteger(entry.owner_ppid)) {
      return entry.owner_ppid === targetPpid;
    }
    // Intents without identity stay eligible only when the queue has
    // no identity at all; otherwise they could cross-bind two windows.
    if (!entry.scope_key && !entry.owner_ppid) {
      return !entries.some((candidate) => candidate.scope_key || candidate.owner_ppid);
    }
    return false;
  };

  const select = (entries: readonly PanelOpenIntent[]): PanelOpenIntent | null => {
    const eligible = entries.filter(
      (entry) =>
        entry.updated_at > 0 &&
        now - entry.updated_at <= ttl &&
        (targetConversation === null ||
          entry.conversation_id === targetConversation) &&
        identityMatches(entry, entries) &&
        projectMatches(entry.project_root, targetRoot),
    );
    if (eligible.length === 0) return null;
    const score = (entry: PanelOpenIntent): number => {
      if (targetBatch && entry.batch_id === targetBatch) return 2;
      if (targetBatch && entry.batch_id !== null) return -1; // wrong batch
      if (targetRoot && entry.project_root) return 1;
      return 0;
    };
    return eligible.reduce<PanelOpenIntent | null>((best, entry) => {
      const entryScore = score(entry);
      if (entryScore < 0) return best;
      if (!best) return entry;
      const bestScore = score(best);
      if (entryScore !== bestScore) return entryScore > bestScore ? entry : best;
      return entry.updated_at > best.updated_at ? entry : best;
    }, null);
  };

  try {
    if (!consume) return select(readOpenIntentEntries(stateDir));
    const target = panelOpenIntentPath(stateDir);
    let claimed: PanelOpenIntent | null = null;
    withFileLock(target, () => {
      const entries = readOpenIntentEntries(stateDir);
      claimed = select(entries);
      // Always rewrite once claimed (consume) but also drop expired entries so
      // a busy queue cannot accumulate dead weight between opens.
      const remaining = pruneOpenIntentEntries(
        entries.filter(
          (entry) =>
            !(
              claimed !== null &&
              entry.conversation_id === claimed.conversation_id &&
              entry.updated_at === claimed.updated_at &&
              entry.project_root === claimed.project_root
            ),
        ),
        now,
        ttl,
      );
      writeOpenIntentEntries(stateDir, remaining);
    });
    return claimed;
  } catch {
    return null;
  }
}

/**
 * Sentinel conversation id used to scope a manually opened panel that has no
 * owner yet. It can never collide with a real id (`normalizeConversationId`
 * rejects a leading underscore) and it matches no job, so an unbound panel
 * returns zero jobs instead of another session's work.
 */
export const UNBOUND_CONVERSATION_SENTINEL = "__unbound__";

/**
 * Every genuinely human-prompt tracker entry (deduplicated by conversation id,
 * freshest first). Background writes are dropped so no selector can ever
 * see them.
 */
export function userPromptPanelSessions(
  state: PanelActiveSessionState,
): PanelActiveSession[] {
  const byConversation = new Map<string, PanelActiveSession>();
  const candidates = [
    ...(state.latest ? [state.latest] : []),
    ...Object.values(state.by_project ?? {}),
    ...Object.values(state.by_scope ?? {}),
  ];
  for (const entry of candidates) {
    if (!isUserPromptPanelSession(entry)) continue;
    const existing = byConversation.get(entry.conversation_id);
    if (!existing || comparePanelSessionRecency(entry, existing) < 0) {
      byConversation.set(entry.conversation_id, entry);
    }
  }
  return [...byConversation.values()].sort(comparePanelSessionRecency);
}

/**
 * Human-prompt entries without a concrete window identity.
 *
 * A process that cannot resolve its own LS scope must not chase a known
 * window's scoped entry; only truly global/legacy entries are safe there.
 */
export function legacyUserPromptPanelSessions(
  state: PanelActiveSessionState,
): PanelActiveSession[] {
  return userPromptPanelSessions(state).filter(
    (entry) => !isKnownWindowScopeKey(entry.scope_key),
  );
}

/** Dedicated non-human slot for a scopeless/headless explicit focus pick. */
export const LEGACY_FOCUS_SCOPE_KEY = "focus:legacy";

/** Non-human focus anchors that a scopeless process may follow. */
export function legacyFocusPanelSessions(
  state: PanelActiveSessionState,
): PanelActiveSession[] {
  return Object.entries(state.by_scope_anchor ?? {})
    .filter(([key, entry]) =>
      key === LEGACY_FOCUS_SCOPE_KEY ||
      entry.scope_key === LEGACY_FOCUS_SCOPE_KEY,
    )
    .map(([, entry]) => entry)
    .sort(comparePanelSessionRecency);
}

/**
 * Freshest legacy/headless candidate: human prompts plus explicit focus
 * anchors. Focus entries never enter `by_scope` or `latest`, so no reader can
 * mistake a click for a human prompt.
 */
export function freshestLegacyPanelSession(
  state: PanelActiveSessionState,
): PanelActiveSession | null {
  const candidates = [
    legacyUserPromptPanelSessions(state)[0] ?? null,
    legacyFocusPanelSessions(state)[0] ?? null,
  ].filter((entry): entry is PanelActiveSession => entry !== null);
  return candidates.sort(comparePanelSessionRecency)[0] ?? null;
}

/** Freshest genuine human-prompt tracker entry, ignoring non-prompt writes. */
export function panelActivity(stateDir: string): PanelActiveSession | null {
  const entries = userPromptPanelSessions(readPanelActiveSessions(stateDir));
  return entries[0] ?? null;
}

/**
 * Return the live panel session only when it became active strictly after
 * `since` (epoch seconds). This is what upgrades a manual `+` open from the
 * "waiting to bind" card to a real, pinned conversation.
 */
export function panelActivitySince(
  stateDir: string,
  since: number | null | undefined,
  options: {
    scopeKey?: string | null;
    ownerPpid?: number | null;
    positiveOwnership?: (conversationId: string) => boolean;
  } = {},
): PanelActiveSession | null {
  if (typeof since !== "number" || !Number.isFinite(since)) return null;
  const state = readPanelActiveSessions(stateDir);
  // A manual `+` panel may only be upgraded by activity that happened
  // strictly after the open and belongs to its own window scope. Genuine
  // human prompts and interactive tool/open anchors both count; pre-open
  // entries (including a previous chat's `by_scope`/`by_scope_anchor`) never
  // do. Another window's prompt or anchor can never bind it.
  const candidate = freshestPanelForScope(state, options.scopeKey, {
    ownerPpid: options.ownerPpid ?? null,
    ...(options.positiveOwnership
      ? { positiveOwnership: options.positiveOwnership }
      : {}),
  });
  if (!candidate) return null;
  return candidate.updated_at > since ? candidate : null;
}

/* ------------------------------------------------------------------ *
 * Wake-in-flight marker
 *
 * A completion wake-up injected by `sendWake` eventually fires a
 * `PreInvocation` hook in the TARGET conversation. That hook looks exactly like
 * a human typing a prompt, so before the fix it moved the panel tracker and
 * hijacked a manually opened (`+`) panel that belonged to another session.
 *
 * The notifier therefore records a short-lived token *before* delivery. The
 * PreInvocation hook consumes that token atomically and skips the tracker write
 * for this wake-up only. A failed delivery removes the token so the guard state
 * never leaks into a later genuine prompt.
 * ------------------------------------------------------------------ */

/** A pending wake token expires quickly; a real PreInvocation follows within seconds. */
export const WAKE_INFLIGHT_TTL_SEC = 30;
/** Per-conversation FIFO bound so a crash/retry loop cannot grow the file forever. */
export const WAKE_INFLIGHT_MAX_ENTRIES = 16;
/** Global bound across conversations. */
export const WAKE_INFLIGHT_MAX_TOTAL = 64;

/* ------------------------------------------------------------------ *
 * Recent wake-turn marker
 *
 * PreInvocation consumes the pre-delivery wake token, so by the time the model
 * calls `open_side_panel` inside that wake turn there is no in-flight token
 * left. A short-lived per-conversation marker closes that gap: an open that
 * happens during a wake turn must never create an interactive anchor and must
 * never move the side panel away from the user's human session.
 * ------------------------------------------------------------------ */

export const WAKE_ACTIVITY_TTL_SEC = 300;
const WAKE_ACTIVITY_MAX_ENTRIES = 64;

export function wakeActivityPath(stateDir: string): string {
  return path.join(stateDir, "wake_activity.json");
}

interface WakeActivityEntry {
  conversation_id: string;
  at: number;
}

function readWakeActivityEntries(stateDir: string): WakeActivityEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(wakeActivityPath(stateDir), "utf8"));
    if (!isDict(raw) || !Array.isArray(raw.entries)) return [];
    const entries: WakeActivityEntry[] = [];
    for (const value of raw.entries) {
      if (!isDict(value)) continue;
      const conversationId =
        typeof value.conversation_id === "string" ? value.conversation_id.trim() : "";
      const at = Number(value.at);
      if (!conversationId || !Number.isFinite(at) || at <= 0) continue;
      entries.push({ conversation_id: conversationId, at });
    }
    return entries;
  } catch {
    return [];
  }
}

function writeWakeActivityEntries(
  stateDir: string,
  entries: readonly WakeActivityEntry[],
): void {
  const target = wakeActivityPath(stateDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({ version: 1, entries })}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(tmp, target);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
  }
}

/** Mark that a completion wake-up is being handled in this conversation. */
export function recordWakeActivity(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): void {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return;
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  try {
    withFileLock(wakeActivityPath(stateDir), () => {
      const fresh = readWakeActivityEntries(stateDir)
        .filter((entry) => now - entry.at <= WAKE_ACTIVITY_TTL_SEC)
        .filter((entry) => entry.conversation_id !== id);
      fresh.push({ conversation_id: id, at: now });
      writeWakeActivityEntries(
        stateDir,
        fresh.slice(Math.max(0, fresh.length - WAKE_ACTIVITY_MAX_ENTRIES)),
      );
    });
  } catch {
    // Best effort: the guard still refuses to move the tracker during wakes.
  }
}

/**
 * Clear a conversation's wake-turn markers.
 *
 * A genuine human prompt in the same conversation supersedes an earlier
 * completion wake. Without this, the 5-minute wake marker would make a normal
 * `open_side_panel` look like a wake turn and suppress the panel binding.
 */
export function clearWakeActivity(
  stateDir: string,
  conversationId: string | null | undefined,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return false;
  let cleared = false;
  try {
    withFileLock(wakeActivityPath(stateDir), () => {
      const entries = readWakeActivityEntries(stateDir);
      const remaining = entries.filter((entry) => entry.conversation_id !== id);
      if (remaining.length !== entries.length) {
        // writeWakeActivityEntries uses a unique temp file + atomic rename.
        writeWakeActivityEntries(stateDir, remaining);
        cleared = true;
      }
    });
  } catch {
    // Best effort: the guard still treats later prompts as human turns.
  }
  try {
    // Any still-pending wake token for this chat is stale once a human prompt
    // runs; clear it so it cannot consume the human PreInvocation.
    withFileLock(wakeInflightPath(stateDir), () => {
      const entries = readWakeInflightEntries(stateDir);
      const remaining = entries.filter((entry) => entry.conversation_id !== id);
      if (remaining.length !== entries.length) {
        writeWakeInflightEntries(stateDir, remaining);
        cleared = true;
      }
    });
  } catch {
    // Best effort.
  }
  return cleared;
}

/** True while this conversation is handling a completion wake-up. */
export function hasRecentWakeActivity(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return false;
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  return readWakeActivityEntries(stateDir).some(
    (entry) => entry.conversation_id === id && now - entry.at <= WAKE_ACTIVITY_TTL_SEC,
  );
}

export interface WakeInflightToken {
  conversation_id: string;
  token: string;
  /** Recording timestamp (epoch seconds). */
  ts: number;
  /** Absolute expiry timestamp (epoch seconds). */
  expires_at: number;
}

export function wakeInflightPath(stateDir: string): string {
  return path.join(stateDir, "wake_inflight.json");
}

function readWakeInflightEntries(stateDir: string): WakeInflightToken[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(wakeInflightPath(stateDir), "utf8"));
  } catch {
    return [];
  }
  if (!isDict(raw)) return [];
  const list = Array.isArray(raw.entries) ? raw.entries : [];
  const entries: WakeInflightToken[] = [];
  for (const value of list) {
    if (!isDict(value)) continue;
    const conversationId =
      typeof value.conversation_id === "string" ? value.conversation_id.trim() : "";
    if (!conversationId) continue;
    // `ts`/`expires_at` are the current shape; `recorded_at` is the fallback
    // single-slot field and is upgraded on the next write.
    const legacy = Number(value.recorded_at);
    const tsRaw = Number(value.ts);
    const ts = Number.isFinite(tsRaw)
      ? tsRaw
      : Number.isFinite(legacy)
        ? legacy
        : 0;
    const expiresRaw = Number(value.expires_at);
    const expiresAt = Number.isFinite(expiresRaw) ? expiresRaw : ts + WAKE_INFLIGHT_TTL_SEC;
    entries.push({
      conversation_id: conversationId,
      token: typeof value.token === "string" ? value.token : "",
      ts: Number.isFinite(ts) ? ts : 0,
      expires_at: Number.isFinite(expiresAt) ? expiresAt : 0,
    });
  }
  return entries;
}

function writeWakeInflightEntries(
  stateDir: string,
  entries: readonly WakeInflightToken[],
): void {
  const target = wakeInflightPath(stateDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  fs.writeFileSync(
    tmp,
    `${JSON.stringify({
      version: 2,
      entries: entries.map((entry) => ({
        conversation_id: entry.conversation_id,
        token: entry.token,
        ts: entry.ts,
        expires_at: entry.expires_at,
      })),
    })}\n`,
    { mode: 0o600 },
  );
  fs.renameSync(tmp, target);
}

/** Drop expired tokens, preserving FIFO order within each conversation. */
function pruneWakeInflightEntries(
  entries: readonly WakeInflightToken[],
  now: number,
): WakeInflightToken[] {
  return entries.filter(
    (entry) => entry.ts > 0 && entry.expires_at > now,
  );
}

/**
 * Bound the queue without breaking FIFO semantics: keep the newest
 * `WAKE_INFLIGHT_MAX_ENTRIES` per conversation and at most
 * `WAKE_INFLIGHT_MAX_TOTAL` overall (oldest entries are dropped first).
 */
function capWakeInflightEntries(
  entries: readonly WakeInflightToken[],
): WakeInflightToken[] {
  const perConversation = new Map<string, number>();
  const keep = new Set<WakeInflightToken>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry) continue;
    const count = perConversation.get(entry.conversation_id) ?? 0;
    if (count >= WAKE_INFLIGHT_MAX_ENTRIES) continue;
    perConversation.set(entry.conversation_id, count + 1);
    keep.add(entry);
  }
  const capped = entries.filter((entry) => keep.has(entry));
  return capped.length <= WAKE_INFLIGHT_MAX_TOTAL
    ? capped
    : capped.slice(capped.length - WAKE_INFLIGHT_MAX_TOTAL);
}

/**
 * Append a pending wake for `conversationId` and return its token.
 *
 * Call this BEFORE the delivery attempt. Tokens form a bounded FIFO queue per
 * conversation: overlapping wakes are preserved so each later PreInvocation can
 * consume exactly its own token. Returns `null` when the marker cannot be
 * written; the delivery must still proceed (the hook then simply behaves as
 * before).
 */
export function beginWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): string | null {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return null;
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  const token = `${process.pid}-${Math.random().toString(36).slice(2, 10)}-${Math.floor(now * 1000)}`;
  try {
    withFileLock(wakeInflightPath(stateDir), () => {
      const entries = capWakeInflightEntries(
        pruneWakeInflightEntries(readWakeInflightEntries(stateDir), now),
      );
      // Append (do NOT clobber earlier pending wakes for this conversation).
      entries.push({
        conversation_id: id,
        token,
        ts: now,
        expires_at: now + WAKE_INFLIGHT_TTL_SEC,
      });
      writeWakeInflightEntries(stateDir, capWakeInflightEntries(entries));
    });
    return token;
  } catch {
    return null;
  }
}

export interface WakeClaim {
  /** True only for the single caller that now owns this conversation's wake. */
  claimed: boolean;
  token: string | null;
  reason: "claimed" | "busy" | "invalid";
}

/**
 * Atomically claim the per-conversation wake lease.
 *
 * Check-and-insert happens under the same file lock, so a manual
 * `report_pending` and an auto-return tick can never both inject a wake into
 * the same conversation. The loser aborts without sending anything.
 */
export function claimWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): WakeClaim {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return { claimed: false, token: null, reason: "invalid" };
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  const token = `${process.pid}-${Math.random().toString(36).slice(2, 10)}-${Math.floor(now * 1000)}`;
  try {
    return withFileLock(wakeInflightPath(stateDir), () => {
      const fresh = pruneWakeInflightEntries(readWakeInflightEntries(stateDir), now);
      if (fresh.some((entry) => entry.conversation_id === id)) {
        // Persist the pruned view so expired tokens do not accumulate.
        writeWakeInflightEntries(stateDir, capWakeInflightEntries(fresh));
        return { claimed: false, token: null, reason: "busy" as const };
      }
      fresh.push({
        conversation_id: id,
        token,
        ts: now,
        expires_at: now + WAKE_INFLIGHT_TTL_SEC,
      });
      writeWakeInflightEntries(stateDir, capWakeInflightEntries(fresh));
      return { claimed: true, token, reason: "claimed" as const };
    });
  } catch {
    return { claimed: false, token: null, reason: "invalid" };
  }
}

/**
 * Remove one pending wake token after a failed delivery.
 *
 * A null/empty token is a strict no-op: it must never act as a wildcard delete
 * for other, still-pending wakes. When a token is supplied, only that exact
 * token is removed.
 */
export function cancelWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  token?: string | null,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  const exact = typeof token === "string" ? token.trim() : "";
  if (!id || !exact) return false;
  try {
    let removed = false;
    withFileLock(wakeInflightPath(stateDir), () => {
      const entries = readWakeInflightEntries(stateDir);
      const remaining = entries.filter((entry) => {
        if (entry.conversation_id !== id || entry.token !== exact) return true;
        removed = true;
        return false;
      });
      if (removed) writeWakeInflightEntries(stateDir, remaining);
    });
    return removed;
  } catch {
    return false;
  }
}

/** True when this conversation already has an unexpired in-flight wake. */
export function hasWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return false;
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  return pruneWakeInflightEntries(readWakeInflightEntries(stateDir), now).some(
    (entry) => entry.conversation_id === id,
  );
}

/**
 * Atomically consume exactly ONE fresh pending wake token for `conversationId`.
 *
 * The oldest non-expired token is popped; any later overlapping wake tokens are
 * preserved so back-to-back completions still consume one token each. Expired
 * tokens are pruned on every call. Returns true only when a token was popped.
 */
export function consumeWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return false;
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  try {
    let consumed = false;
    withFileLock(wakeInflightPath(stateDir), () => {
      const entries = readWakeInflightEntries(stateDir);
      const fresh = pruneWakeInflightEntries(entries, now);
      const index = fresh.findIndex((entry) => entry.conversation_id === id);
      if (index >= 0) {
        consumed = true;
        fresh.splice(index, 1);
      }
      // Rewrite whenever the file existed so expired tokens are physically
      // pruned; a missing file stays missing.
      if (entries.length > 0) writeWakeInflightEntries(stateDir, fresh);
    });
    return consumed;
  } catch {
    return false;
  }
}
