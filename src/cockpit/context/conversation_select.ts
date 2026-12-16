// Conversation selection rules shared by snapshots and trajectory payloads.

import type { PanelConversationScope } from "../../shared/panel_session";
import { Dict } from "./types";
import { projectMatches } from "./helpers";

/**
 * Pick the conversation the panel should focus on.
 *
 * Kept as a pure function so both the trajectory projections and the snapshot
 * API share exactly the same selection rules.
 */
export function selectActive(
  conversations: Dict[],
  conversationScope: string | PanelConversationScope | null,
  projectRoot: string | null,
  now: Date,
): Dict | null {
  if (conversationScope !== null && typeof conversationScope === "object") {
    if (conversationScope.mode === "unbound") {
      // An unbound panel must never silently fall back to another window's
      // historical or newest transcript.
      return null;
    }
    const targetId =
      conversationScope.mode === "session"
        ? conversationScope.conversationId
        : null;
    return selectActive(conversations, targetId, projectRoot, now);
  }
  const requestedId =
    conversationScope && conversationScope !== "auto" && conversationScope !== "__auto__"
      ? conversationScope
      : null;
  // An explicit id is authoritative. If it does not name a real conversation,
  // return null; NEVER fall through to another conversation.
  if (requestedId) {
    return conversations.find((conversation) => conversation.id === requestedId) ?? null;
  }
  let candidates = conversations.filter((conversation) => conversation.turns_count > 0);
  if (candidates.length === 0) {
    candidates = conversations;
  }
  if (candidates.length === 0) {
    return null;
  }
  if (projectRoot && projectRoot !== "__all__") {
    const matching = candidates.filter((conversation) =>
      projectMatches(conversation.project_root, projectRoot),
    );
    const matched = matching.find(
      (conversation) =>
        (now.getTime() - conversation.updated_dt.getTime()) / 1000 <= 86_400,
    );
    // A brand-new active conversation without inferred project paths yet
    // should immediately take focus instead of leaving the panel on a stale
    // thread - but only when it is the explicitly requested conversation, or
    // when the target project has no conversation of its own.
    const newest = conversations[0];
    const unprojectedAllowed =
      newest &&
      !newest.project_root &&
      (newest.turns_count > 0 || matching.length === 0);
    if (
      unprojectedAllowed &&
      (now.getTime() - newest.updated_dt.getTime()) / 1000 <= 300 &&
      (!matched || newest.updated_dt.getTime() > matched.updated_dt.getTime())
    ) {
      return newest;
    }
    if (matched) {
      return matched;
    }
    if (matching.length) {
      return matching[0];
    }
    return null;
  }
  return candidates[0];
}

