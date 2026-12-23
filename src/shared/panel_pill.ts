// Sidecar cockpit pill & per-conversation panel presence detection.
//
// In sidecar mode, a host's pre-invocation hook can inject a zero-token
// clickable cockpit link pill. Instead of a one-shot lockout that stops
// working as soon as the user closes the panel, the Daemon persists live
// connected UI clients in `<stateDir>/brawn.db` (`kv_store`). On
// pre-invocation in Sidecar mode, the hook checks local SQLite only (<5ms,
// fail-open) and injects the pill whenever the current conversation has at
// least one active Brawn job and is NOT currently open in any live panel.

import { AGY_PANEL_PILL_MARKDOWN } from "../adapters/agy/hook_protocol";
import { ACTIVE_TASK_STATUSES } from "../jobs/status";
import { normalizeConversationId } from "./conversation_id";
import {
  readConversationState,
  updateConversationState,
} from "./conversation_state";
import { getKv, listActiveJobMetas, setKv } from "./state_db";
import { isPidAlive } from "./utils";

/** Exact markdown pill the sidecar understands. */
export const PANEL_PILL_MARKDOWN = AGY_PANEL_PILL_MARKDOWN;

const PANEL_PRESENCE_KEY = "panel_presence";

export interface PanelPresenceSnapshot {
  clients: Record<string, number>;
  total_clients: number;
}

export interface PanelPresenceDocument extends PanelPresenceSnapshot {
  version: 1;
  daemon_pid: number;
  updated_at: number;
}

export interface PanelPillInjection {
  injectSteps: Array<{
    systemMessage: {
      systemMessage: string;
      metadata: { user_markdown: string };
    };
  }>;
}

export interface PanelPresenceReadOptions {
  /** Test seam for PID liveness verification. */
  isPidAlive?: (pid: number) => boolean;
}

export interface ClaimSidecarPanelPillOptions extends PanelPresenceReadOptions {
  /** Latest explicit `USER_INPUT` `step_index` observed in the transcript, if any. */
  userStepIndex?: number | null;
  /**
   * Require at least one active Brawn job for this conversation (default `true`).
   * Set `false` for bare `/brawn` onboarding / 0-agent guidance where the pill
   * may be attached before any job exists.
   */
  requireActiveJob?: boolean;
}

export interface PanelPresenceWriteOptions {
  daemonPid?: number;
  nowSec?: number;
}

function sanitizeClientsMap(
  raw: Record<string, unknown>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    const id = normalizeConversationId(key);
    if (id === null) continue;
    const count = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
    if (count > 0) out[id] = count;
  }
  return out;
}

/**
 * Atomically persist panel presence in `<stateDir>/brawn.db`.
 *
 * Fail-open: DB errors return false without disrupting Daemon traffic.
 */
export function writePanelPresence(
  stateDir: string,
  snapshot: PanelPresenceSnapshot,
  options: PanelPresenceWriteOptions = {},
): boolean {
  if (!stateDir) return false;
  const clients = sanitizeClientsMap(snapshot.clients);
  const boundSum = Object.values(clients).reduce((sum, count) => sum + count, 0);
  const rawTotal =
    typeof snapshot.total_clients === "number" && Number.isFinite(snapshot.total_clients)
      ? Math.trunc(snapshot.total_clients)
      : boundSum;
  const doc: PanelPresenceDocument = {
    version: 1,
    daemon_pid: options.daemonPid ?? process.pid,
    updated_at: Math.floor(options.nowSec ?? Date.now() / 1000),
    clients,
    total_clients: Math.max(boundSum, Math.max(0, rawTotal)),
  };
  try {
    setKv(stateDir, PANEL_PRESENCE_KEY, doc);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read panel presence locally from `<stateDir>/brawn.db`, ignoring missing,
 * corrupt, or stale records whose `daemon_pid` is no longer alive.
 */
export function readPanelPresence(
  stateDir: string,
  options: PanelPresenceReadOptions = {},
): PanelPresenceDocument | null {
  if (!stateDir) return null;
  let parsed: unknown;
  try {
    parsed = getKv(stateDir, PANEL_PRESENCE_KEY);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) return null;
  const daemonPid =
    typeof record.daemon_pid === "number" && Number.isInteger(record.daemon_pid)
      ? record.daemon_pid
      : 0;
  if (daemonPid <= 0) return null;
  const pidAlive = options.isPidAlive ?? isPidAlive;
  if (!pidAlive(daemonPid)) return null;

  const rawClients =
    typeof record.clients === "object" &&
    record.clients !== null &&
    !Array.isArray(record.clients)
      ? (record.clients as Record<string, unknown>)
      : {};
  const clients = sanitizeClientsMap(rawClients);
  const boundSum = Object.values(clients).reduce((sum, count) => sum + count, 0);
  const rawTotal =
    typeof record.total_clients === "number" && Number.isFinite(record.total_clients)
      ? Math.trunc(record.total_clients)
      : boundSum;
  const updatedAt =
    typeof record.updated_at === "number" && Number.isFinite(record.updated_at)
      ? Math.trunc(record.updated_at)
      : 0;
  return {
    version: 1,
    daemon_pid: daemonPid,
    updated_at: updatedAt,
    clients,
    total_clients: Math.max(boundSum, Math.max(0, rawTotal)),
  };
}

/** True when a live Daemon reports at least one UI client viewing `conversationId`. */
export function isConversationPanelOpen(
  conversationId: string,
  stateDir: string,
  options: PanelPresenceReadOptions = {},
): boolean {
  const id = normalizeConversationId(conversationId);
  if (id === null) return false;
  const presence = readPanelPresence(stateDir, options);
  if (presence === null) return false;
  return (presence.clients[id] ?? 0) > 0;
}

/** Number of live connected cockpit clients across all conversations (0 when stale/absent). */
export function connectedPanelClientCount(
  stateDir: string,
  options: PanelPresenceReadOptions = {},
): number {
  const presence = readPanelPresence(stateDir, options);
  return presence === null ? 0 : presence.total_clients;
}

/**
 * True when `<stateDir>/brawn.db` contains at least one active Brawn job
 * belonging to `conversationId`. Local read only; fails closed on errors.
 */
export function hasActiveJobForConversation(
  conversationId: string,
  stateDir: string,
): boolean {
  const id = normalizeConversationId(conversationId);
  if (id === null || !stateDir) return false;
  try {
    for (const meta of listActiveJobMetas(stateDir, ACTIVE_TASK_STATUSES)) {
      const origin =
        typeof meta.origin_conversation_id === "string"
          ? meta.origin_conversation_id.trim()
          : "";
      const fallback =
        typeof meta.conversation_id === "string" ? meta.conversation_id.trim() : "";
      if (origin === id || fallback === id) return true;
    }
  } catch {
    // Ignore unreadable state; fail closed.
  }
  return false;
}

/**
 * True when Sidecar `PreInvocation` should inject the zero-token cockpit pill:
 * the conversation has at least one active Brawn job AND is NOT currently open
 * in a live Cockpit panel.
 */
export function shouldInjectSidecarPanelPill(
  conversationId: string,
  stateDir: string,
  options: PanelPresenceReadOptions = {},
): boolean {
  const id = normalizeConversationId(conversationId);
  if (id === null) return false;
  if (!hasActiveJobForConversation(id, stateDir)) return false;
  return !isConversationPanelOpen(id, stateDir, options);
}

function normalizeStepIndex(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.trunc(value)
    : null;
}

function isNewerUserStep(
  state: Record<string, unknown>,
  userStepIndex: number | null,
): boolean {
  if (userStepIndex === null) return false;
  const recorded = normalizeStepIndex(state.panel_pill_user_step_idx);
  return recorded !== null && userStepIndex > recorded;
}

/**
 * Claim the sidecar cockpit pill at most once per assistant turn.
 *
 * Performs a lockless preflight read so repeated `PreInvocation` calls within
 * the same turn (e.g., subagent wakeups before `Stop(fullyIdle: true)`) exit
 * immediately without contention. Resets when `Stop(fullyIdle: true)` clears
 * `panel_pill_turn_emitted`, or when a strictly newer `USER_INPUT` `step_index`
 * is observed after a missed `Stop`.
 */
export function claimSidecarPanelPillForTurn(
  conversationId: string,
  stateDir: string,
  options: ClaimSidecarPanelPillOptions = {},
): boolean {
  const id = normalizeConversationId(conversationId);
  if (id === null || !stateDir) return false;
  const userStepIndex = normalizeStepIndex(options.userStepIndex);
  const eligible =
    options.requireActiveJob === false
      ? !isConversationPanelOpen(id, stateDir, options)
      : shouldInjectSidecarPanelPill(id, stateDir, options);
  if (!eligible) {
    if (userStepIndex !== null) {
      const preflight = readConversationState(id, stateDir);
      const preflightRecorded = normalizeStepIndex(preflight.panel_pill_user_step_idx);
      if (preflightRecorded === null || userStepIndex > preflightRecorded) {
        updateConversationState(id, stateDir, (state) => {
          const recorded = normalizeStepIndex(state.panel_pill_user_step_idx);
          if (recorded !== null && userStepIndex <= recorded) {
            return null;
          }
          return {
            conversation_id: id,
            ...(recorded !== null && userStepIndex > recorded
              ? { panel_pill_turn_emitted: false }
              : {}),
            panel_pill_user_step_idx: userStepIndex,
          };
        });
      }
    }
    return false;
  }

  const preflight = readConversationState(id, stateDir);
  if (
    preflight.panel_pill_turn_emitted === true &&
    !isNewerUserStep(preflight, userStepIndex)
  ) {
    return false;
  }

  let claimed = false;
  const persisted = updateConversationState(id, stateDir, (state) => {
    if (
      state.panel_pill_turn_emitted === true &&
      !isNewerUserStep(state, userStepIndex)
    ) {
      return null;
    }
    claimed = true;
    return {
      conversation_id: id,
      panel_pill_turn_emitted: true,
      ...(userStepIndex !== null ? { panel_pill_user_step_idx: userStepIndex } : {}),
    };
  });
  return persisted && claimed;
}

/**
 * Build the strictly-shaped `PreInvocationHookResult`.
 *
 * Only `injectSteps` is emitted; the empty `systemMessage` text keeps the pill
 * out of the model's token budget. AGY's protojson contract rejects extra
 * fields, so callers must forward this object verbatim.
 */
export function buildPanelPillInjection(
  pillMarkdown: string = PANEL_PILL_MARKDOWN,
): PanelPillInjection {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: { user_markdown: pillMarkdown },
        },
      },
    ],
  };
}
