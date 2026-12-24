// Single writer for per-conversation runtime state in `brawn.db`.
//
// `Stop`, native-board `PreToolUse`, and the sidecar pill all merge fields into
// the same record from separate short-lived hook processes via ACID SQLite WAL
// transactions (`BEGIN IMMEDIATE`), preventing lost updates without lock files.

import { normalizeConversationId } from "./conversation_id";
import {
  getConversationStateRow,
  reportStateDbDiagnostic,
  updateConversationStateRow,
} from "./state_db";

export type ConversationStateDocument = Record<string, unknown>;

/** Read one conversation's record without mutating it. */
export function readConversationState(
  conversationId: string,
  stateDir: string,
): ConversationStateDocument {
  const id = normalizeConversationId(conversationId);
  if (id === null || !stateDir) return {};
  try {
    return getConversationStateRow(stateDir, id) ?? {};
  } catch (error) {
    reportStateDbDiagnostic("conversation_state.read", error);
    return {};
  }
}

/**
 * Apply one atomic read-modify-write. `update` returns a patch to merge, or
 * null to abort without writing (for example when another process already
 * claimed the pill).
 */
export function updateConversationState(
  conversationId: string,
  stateDir: string,
  update: (state: ConversationStateDocument) => ConversationStateDocument | null,
): boolean {
  const id = normalizeConversationId(conversationId);
  if (id === null || !stateDir) return false;
  try {
    return updateConversationStateRow(stateDir, id, update);
  } catch (error) {
    // Fail open: the caller keeps its in-memory decision and the next hook
    // attempt can still write. Never block a host turn on DB errors.
    reportStateDbDiagnostic("conversation_state.update", error);
    return false;
  }
}

/** Unconditional atomic merge, preserving every unrelated field. */
export function mergeConversationState(
  conversationId: string,
  stateDir: string,
  patch: ConversationStateDocument,
): boolean {
  return updateConversationState(conversationId, stateDir, () => patch);
}
