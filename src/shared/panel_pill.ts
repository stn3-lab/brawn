// Sidecar cockpit pill state.
//
// Antigravity's `PreInvocationHookResult` can inject a model-visible system
// message before the brain handles a turn. The pill is a one-click markdown
// link to the cockpit, so it must be claimed at most once per conversation and
// merged into `conversation_state/<id>.json` without dropping the `Stop` and
// native-board fields written by the same guard.

import { normalizeConversationId } from "./conversation_id";
import {
  readConversationState,
  updateConversationState,
} from "./conversation_state";

/** Exact markdown pill the sidecar understands. */
export const PANEL_PILL_MARKDOWN = "[GeminIron](sidecar://geminiron/cockpit/)";

export interface PanelPillState {
  pending: boolean;
  shown: boolean;
}

export interface PanelPillInjection {
  injectSteps: Array<{
    systemMessage: {
      systemMessage: string;
      metadata: { user_markdown: string };
    };
  }>;
}

/** Read the pill flags without touching the record or acquiring a lock. */
export function readPanelPillState(
  conversationId: string,
  stateDir: string,
): PanelPillState {
  if (normalizeConversationId(conversationId) === null) {
    return { pending: false, shown: false };
  }
  const state = readConversationState(conversationId, stateDir);
  return {
    pending: state.panel_pill_pending === true,
    shown: state.panel_pill_shown === true,
  };
}

/**
 * Arm the pill for the next PreInvocation of this exact conversation.
 *
 * Returns false when the pill was already shown or the record cannot be
 * written; a shown pill is never re-armed.
 */
export function markPanelPillPending(
  conversationId: string,
  stateDir: string,
): boolean {
  if (normalizeConversationId(conversationId) === null) return false;
  // Fast path: an already-shown pill has nothing to arm.
  if (readPanelPillState(conversationId, stateDir).shown) return false;
  return updateConversationState(conversationId, stateDir, (state) =>
    state.panel_pill_shown === true ? null : { panel_pill_pending: true },
  );
}

/**
 * Atomically claim the pending pill.
 *
 * The first PreInvocation after a dispatch wins: it flips `panel_pill_shown`
 * on and clears the pending flag before the injection is emitted. The read-only
 * fast path means an ordinary turn never touches the lock file.
 */
export function claimPanelPillShown(
  conversationId: string,
  stateDir: string,
): boolean {
  if (normalizeConversationId(conversationId) === null) return false;
  // 99.9% of PreInvocation calls have no pending pill: return without even
  // creating a lock file.
  const preflight = readPanelPillState(conversationId, stateDir);
  if (!preflight.pending || preflight.shown) return false;
  return updateConversationState(conversationId, stateDir, (state) => {
    if (state.panel_pill_pending !== true || state.panel_pill_shown === true) {
      return null;
    }
    return { panel_pill_pending: false, panel_pill_shown: true };
  });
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
