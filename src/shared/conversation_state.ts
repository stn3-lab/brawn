// Single writer for `conversation_state/<conversationId>.json`.
//
// `Stop`, native-board `PreToolUse`, and the sidecar pill all merge fields into
// the same small record from separate short-lived hook processes. Every write
// therefore goes through one process-safe locked merge; a plain temp-file
// rename would race and silently drop `native_board`, `fully_idle`, or
// `panel_pill_shown`.

import * as fs from "node:fs";
import * as path from "node:path";

import { conversationIdlePath } from "./constants";
import { normalizeConversationId } from "./conversation_id";
import { withFileLock } from "./utils";

export type ConversationStateDocument = Record<string, unknown>;

/**
 * Hooks must never stall an Antigravity turn. A legitimate merge is
 * milliseconds; 150ms still absorbs a racing writer and then fails open.
 */
export const CONVERSATION_STATE_LOCK_WAIT_MS = 150;

/** Read one conversation's record without mutating it. */
export function readConversationState(
  conversationId: string,
  stateDir: string,
): ConversationStateDocument {
  const id = normalizeConversationId(conversationId);
  if (id === null) return {};
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(conversationIdlePath(id, stateDir), "utf8"),
    );
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as ConversationStateDocument)
      : {};
  } catch {
    return {};
  }
}

/**
 * Apply one locked read-modify-write. `update` returns a patch to merge, or
 * null to abort without writing (for example when another process already
 * claimed the pill).
 */
export function updateConversationState(
  conversationId: string,
  stateDir: string,
  update: (state: ConversationStateDocument) => ConversationStateDocument | null,
): boolean {
  const id = normalizeConversationId(conversationId);
  if (id === null) return false;
  const target = conversationIdlePath(id, stateDir);
  try {
    return withFileLock(
      target,
      () => {
        const document = readConversationState(id, stateDir);
        const patch = update(document);
        if (patch === null) return false;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const tmp = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(
          tmp,
          `${JSON.stringify({ ...document, ...patch })}\n`,
          { mode: 0o600 },
        );
        fs.renameSync(tmp, target);
        return true;
      },
      { maxWaitMs: CONVERSATION_STATE_LOCK_WAIT_MS },
    );
  } catch {
    // Fail open: the caller keeps its in-memory decision and the next hook
    // attempt can still write. Never block a host turn on a stale lock.
    return false;
  }
}

/** Unconditional locked merge, preserving every unrelated field. */
export function mergeConversationState(
  conversationId: string,
  stateDir: string,
  patch: ConversationStateDocument,
): boolean {
  return updateConversationState(conversationId, stateDir, () => patch);
}
