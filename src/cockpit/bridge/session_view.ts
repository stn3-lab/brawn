// Session listing and project metadata for the side panel.
//
// Plan A keeps binding explicit: these helpers only build the recent-session
// picker and resolve a conversation's owning project. They never guess which
// session a panel should show.

import * as path from "node:path";

import type { JobManager } from "../../jobs/manager";
import { normalizeConversationId } from "../../shared/conversation_id";
import { safeRealpath } from "../../shared/utils";
import { asInt, isDict } from "./shared";
import type { CockpitRecentSession } from "./types";

type Dict = Record<string, any>;

export function timestampSeconds(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e11 ? value / 1000 : value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  return 0;
}

export function normalizedRoot(value: string | null): string | null {
  if (!value || value === "__all__") return null;
  const resolved = safeRealpath(value).replace(/\\/g, "/").replace(/\/+$/, "");
  return resolved || null;
}

export function projectMatches(left: unknown, right: string | null): boolean {
  const leftRoot = normalizedRoot(typeof left === "string" ? left : null);
  const rightRoot = normalizedRoot(right);
  if (!leftRoot || !rightRoot) return false;
  const fold = (value: string): string =>
    process.platform === "win32" || /^[A-Za-z]:\//.test(value) ? value.toLowerCase() : value;
  const leftKey = fold(leftRoot);
  const rightKey = fold(rightRoot);
  return (
    leftKey === rightKey ||
    leftKey.startsWith(`${rightKey}/`) ||
    rightKey.startsWith(`${leftKey}/`)
  );
}

interface MonitorConversationCandidate {
  conversation_id: string;
  title: string | null;
  updated_at: number;
  project_root: string | null;
  project_name: string | null;
  turns_count: number;
  host_id: string | null;
}

export function monitorConversationCandidate(value: unknown): MonitorConversationCandidate | null {
  if (!isDict(value)) return null;
  const conversationId = normalizeConversationId(value.id ?? value.conversation_id);
  if (!conversationId) return null;
  const hostId =
    typeof value.host_id === "string" && value.host_id.trim()
      ? value.host_id.trim().toLowerCase()
      : null;
  return {
    conversation_id: conversationId,
    title: typeof value.title === "string" && value.title.trim() ? value.title.trim() : null,
    updated_at: timestampSeconds(value.updated_at ?? value.updatedAt),
    project_root: typeof value.project_root === "string" ? value.project_root : null,
    project_name:
      typeof value.project_name === "string" && value.project_name.trim()
        ? value.project_name.trim()
        : null,
    turns_count: asInt(value.turns_count ?? value.turnsCount),
    host_id: hostId,
  };
}

const RECENT_SESSIONS_LIMIT = 10;

interface RecentSessionCandidate {
  conversation_id: string;
  title: string | null;
  updated_at: number;
  project_root: string | null;
  project_name: string | null;
  job_count: number;
  host_id: string | null;
}

/**
 * Merge panel-tracker, monitor-transcript, and job-origin sessions into one
 * newest-first switcher list. The tag needs a project root/name on every entry.
 *
 * With `allProjects` false the caller is a strict project-scoped API read, so a
 * foreign conversation may only appear when it is the explicitly resolved one.
 */
export function recentSessionsFor(
  conversations: unknown[],
  resolvedId: string | null,
  projectRoot: string | null,
  jobCounts: ReadonlyMap<string, number>,
  options: {
    allProjects?: boolean;
    jobManager?: JobManager | null;
    metas?: Dict[] | null;
  } = {},
): CockpitRecentSession[] {
  const allProjects =
    options.allProjects === true || !projectRoot || projectRoot === "__all__";
  const scoped = (entry: { conversation_id: string; project_root: string | null }): boolean => {
    if (allProjects) return true;
    if (entry.conversation_id === resolvedId) return true;
    return projectMatches(entry.project_root, projectRoot);
  };
  const merged = new Map<string, RecentSessionCandidate>();
  const add = (candidate: RecentSessionCandidate): void => {
    if (!candidate.conversation_id || !scoped(candidate)) return;
    const existing = merged.get(candidate.conversation_id);
    if (!existing) {
      merged.set(candidate.conversation_id, candidate);
      return;
    }
    // Fill gaps rather than letting a later, poorer source erase metadata.
    if (!existing.title && candidate.title) existing.title = candidate.title;
    if (!existing.project_root && candidate.project_root) {
      existing.project_root = candidate.project_root;
    }
    if (!existing.project_name && candidate.project_name) {
      existing.project_name = candidate.project_name;
    }
    if (!existing.host_id && candidate.host_id) {
      existing.host_id = candidate.host_id;
    }
    existing.updated_at = Math.max(existing.updated_at, candidate.updated_at);
    existing.job_count = Math.max(existing.job_count, candidate.job_count);
  };

  for (const raw of conversations) {
    const entry = monitorConversationCandidate(raw);
    if (!entry) continue;
    add({
      conversation_id: entry.conversation_id,
      title: entry.title,
      updated_at: entry.updated_at,
      project_root: entry.project_root,
      project_name:
        entry.project_name ??
        (entry.project_root ? path.basename(entry.project_root) || null : null),
      job_count: jobCounts.get(entry.conversation_id) ?? 0,
      host_id: entry.host_id,
    });
  }

  const jobManager = options.jobManager;
  if (jobManager) {
    const metas = Array.isArray(options.metas) ? options.metas : jobManager.loadAllMetas();
    for (const job of metas) {
      const conversationId = normalizeConversationId(job.origin_conversation_id);
      if (!conversationId) continue;
      const root =
        typeof job.project_root === "string" && job.project_root.trim()
          ? job.project_root.trim()
          : null;
      const jobHostId =
        typeof job.origin_host === "string" && job.origin_host.trim()
          ? job.origin_host.trim().toLowerCase()
          : null;
      add({
        conversation_id: conversationId,
        title:
          typeof job.task_title === "string" && job.task_title.trim()
            ? job.task_title.trim()
            : null,
        updated_at: timestampSeconds(
          job.finished_at ?? job.updated_at ?? job.created_at ?? 0,
        ),
        project_root: root,
        project_name:
          typeof job.project_name === "string" && job.project_name.trim()
            ? job.project_name.trim()
            : root
              ? path.basename(root) || null
              : null,
        job_count: jobCounts.get(conversationId) ?? 0,
        host_id: jobHostId,
      });
    }
  }

  // The resolved session may not have a transcript yet; keep it visible even
  // when it has no timestamp of its own.
  if (resolvedId && !merged.has(resolvedId)) {
    merged.set(resolvedId, {
      conversation_id: resolvedId,
      title: null,
      updated_at: 0,
      project_root: allProjects ? null : projectRoot,
      project_name: allProjects ? null : projectRoot ? path.basename(projectRoot) || null : null,
      job_count: jobCounts.get(resolvedId) ?? 0,
      host_id: null,
    });
  }

  return [...merged.values()]
    .sort((left, right) => right.updated_at - left.updated_at)
    .slice(0, RECENT_SESSIONS_LIMIT)
    .map((entry) => ({
      conversation_id: entry.conversation_id,
      title: entry.title,
      updated_at: entry.updated_at,
      job_count: entry.job_count,
      active: entry.conversation_id === resolvedId,
      project_root: entry.project_root,
      project_name: entry.project_name,
      ...(entry.host_id ? { host_id: entry.host_id } : {}),
    }));
}

export function conversationJobCounts(
  jobManager: JobManager,
  metas?: Dict[] | null,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const job of Array.isArray(metas) ? metas : jobManager.loadAllMetas()) {
    const conversationId = normalizeConversationId(job.origin_conversation_id);
    if (!conversationId) continue;
    counts.set(conversationId, (counts.get(conversationId) ?? 0) + 1);
  }
  return counts;
}

export function projectRootForConversation(
  jobManager: JobManager,
  conversationId: string,
  metas?: Dict[] | null,
): { root: string | null; name: string | null; updatedAt: number } {
  let best: { root: string | null; name: string | null; updatedAt: number } = {
    root: null,
    name: null,
    updatedAt: 0,
  };
  for (const job of Array.isArray(metas) ? metas : jobManager.loadAllMetas()) {
    if (normalizeConversationId(job.origin_conversation_id) !== conversationId) continue;
    const updated = timestampSeconds(
      job.finished_at ?? job.updated_at ?? job.created_at ?? 0,
    );
    if (updated < best.updatedAt && best.root) continue;
    const root =
      typeof job.project_root === "string" && job.project_root.trim()
        ? job.project_root.trim()
        : null;
    if (!root) continue;
    best = {
      root,
      name:
        typeof job.project_name === "string" && job.project_name.trim()
          ? job.project_name.trim()
          : path.basename(root) || null,
      updatedAt: updated,
    };
  }
  return best;
}
