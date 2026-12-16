// Sidecar cockpit pill & per-conversation panel presence detection.
//
// Antigravity's `PreInvocationHookResult` can inject a zero-token clickable
// markdown pill (`[Brawn](sidecar://brawn/cockpit/)`). Instead of a one-shot
// lockout that stops working as soon as the user closes the panel, the Daemon
// persists live connected UI clients into `<stateDir>/panel_presence.json`.
// On `PreInvocation` in Sidecar mode, the hook checks local disk only (<5ms,
// fail-open) and injects the pill whenever the current conversation has at
// least one active Brawn job and is NOT currently open in any live panel.

import * as fs from "node:fs";
import * as path from "node:path";

import { ACTIVE_TASK_STATUSES, statusText } from "../jobs/status";
import { normalizeConversationId } from "./conversation_id";
import {
  readConversationState,
  updateConversationState,
} from "./conversation_state";
import { atomicWriteJson, isPidAlive } from "./utils";

/** Exact markdown pill the sidecar understands. */
export const PANEL_PILL_MARKDOWN = "[Brawn](sidecar://brawn/cockpit/)";

/** Atomic presence snapshot persisted by the local Daemon. */
export const PANEL_PRESENCE_FILENAME = "panel_presence.json";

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

/** Path to `<stateDir>/panel_presence.json`. */
export function panelPresencePath(stateDir: string): string {
  return path.join(stateDir, PANEL_PRESENCE_FILENAME);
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
 * Atomically persist `<stateDir>/panel_presence.json`.
 *
 * Fail-open: disk errors return false without disrupting Daemon traffic.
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
    atomicWriteJson(panelPresencePath(stateDir), doc);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read `<stateDir>/panel_presence.json` locally from disk, ignoring missing,
 * corrupt, or stale records whose `daemon_pid` is no longer alive.
 */
export function readPanelPresence(
  stateDir: string,
  options: PanelPresenceReadOptions = {},
): PanelPresenceDocument | null {
  if (!stateDir) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(panelPresencePath(stateDir), "utf8"));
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
 * True when `<stateDir>/jobs` contains at least one active Brawn job belonging
 * to `conversationId`. Local disk read only; fails closed on unreadable files.
 */
export function hasActiveJobForConversation(
  conversationId: string,
  stateDir: string,
): boolean {
  const id = normalizeConversationId(conversationId);
  if (id === null || !stateDir) return false;
  const jobsDir = path.join(stateDir, "jobs");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(jobsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const raw: unknown = JSON.parse(
        fs.readFileSync(path.join(jobsDir, entry.name, "meta.json"), "utf8"),
      );
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const meta = raw as Record<string, unknown>;
      if (!ACTIVE_TASK_STATUSES.has(statusText(meta.status))) continue;
      const origin =
        typeof meta.origin_conversation_id === "string"
          ? meta.origin_conversation_id.trim()
          : "";
      const fallback =
        typeof meta.conversation_id === "string" ? meta.conversation_id.trim() : "";
      if (origin === id || fallback === id) {
        return true;
      }
    } catch {
      // Ignore unreadable or partially written job metadata.
    }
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
export function buildPanelPillInjection(): PanelPillInjection {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: { user_markdown: PANEL_PILL_MARKDOWN },
        },
      },
    ],
  };
}
