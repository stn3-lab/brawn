// Snapshot caches, mtime invalidation and incremental conversation scanning
// collaborator.

import * as path from "node:path";
import { Dict, MAX_CONVERSATIONS, UUID_CONVERSATION_RE } from "./types";
import { asInt, comparablePath, normPath, sameSignature, statSignature, text } from "./helpers";
import { TranscriptMonitor } from "./transcript_reader";
import { ContextMonitorState } from "./state";
import { measureTiming } from "./timing";

function isBrawnCodexWorkerRollout(
  conversationId: string,
  steps: Dict[],
  workerSessionIds: ReadonlySet<string>,
  codexWorkerCwds: ReadonlySet<string>,
): boolean {
  if (workerSessionIds.has(conversationId)) return true;
  const metaStep = steps.find((step) => step.type === "SYSTEM_MESSAGE") ?? steps[0];
  if (!metaStep) return false;
  const metaSessionId = text(metaStep.session_id).trim();
  if (metaSessionId && workerSessionIds.has(metaSessionId)) return true;
  const originator = text(metaStep.originator).trim().toLowerCase();
  const isExec =
    metaStep.is_brawn_worker_exec === true ||
    originator === "codex_exec" ||
    originator.includes("codex_exec");
  if (!isExec) return false;
  if (codexWorkerCwds.size === 0) return false;
  const stepCwd = text(metaStep.cwd).trim();
  if (!stepCwd) return false;
  return codexWorkerCwds.has(comparablePath(normPath(stepCwd)));
}

/**
 * Snapshot caches with mtime/size invalidation.
 *
 * `_convCache` reuses the same conversation object while the transcript
 * signature is unchanged. Scanning is incremental: unchanged transcripts are
 * never parsed again and removed brain directories drop out of both caches.
 */
export class ContextMonitorCache {
  constructor(
    readonly state: ContextMonitorState,
    readonly transcript: TranscriptMonitor,
  ) {}

  scanConversations(jobRoots: string[], jobs: Dict[] = []): Dict[] {
    if (!this.state.supportsContextTelemetry) return [];
    const sources = this.state.getContextScanAdapters();
    if (sources.length === 0) return [];

    const workerSessionIds = new Set<string>();
    const codexWorkerCwds = new Set<string>();
    for (const job of jobs) {
      const sid = text(job.session_id).trim();
      if (sid) workerSessionIds.add(sid);
      if (text(job.executor).trim().toLowerCase() === "codex") {
        for (const rawCwd of [job.worktree_root, job.effective_cwd]) {
          const cwd = text(rawCwd).trim();
          if (cwd) codexWorkerCwds.add(comparablePath(normPath(cwd)));
        }
      }
    }

    const conversations: Dict[] = [];
    const seenConversationIds = new Set<string>();
    const livePaths = new Set<string>();
    // Project inference also reads job metadata, so a newly dispatched job
    // must invalidate the cached conversation even when its transcript has not
    // changed yet (for example, right after a workspace rename).
    const rootsKey = [
      ...jobRoots,
      ...jobs
        .filter((job) => job.origin_conversation_id)
        .map(
          (job) =>
            `${text(job.origin_conversation_id)}:${text(job.project_root)}:${asInt(
              job.start_epoch,
            )}`,
        ),
    ].join("|");

    for (const { adapter, provider, dataDir } of sources) {
      const paths = measureTiming("scan_transcript_paths", () =>
        adapter === this.state.hostAdapter && !this.state.hostRegistry
          ? this.transcript.transcriptPaths()
          : provider.listTranscriptPaths(dataDir),
      );
      for (const target of paths) {
        livePaths.add(target);
        if (conversations.length >= MAX_CONVERSATIONS * 2) {
          break;
        }
        const transcriptSig = statSignature(target);
        if (!transcriptSig) {
          this.state._transcriptCache.delete(target);
          this.state._convCache.delete(target);
          continue;
        }
        const conversationId = provider.conversationIdFromTranscriptPath(target);
        if (adapter.name === "codex" && workerSessionIds.has(conversationId)) {
          continue;
        }
        const annotationPath =
          provider.getAnnotationPath?.(dataDir, conversationId) ?? null;
        const annotationSig = annotationPath ? statSignature(annotationPath) : null;
        const cacheKey = `${adapter.name}:${transcriptSig.mtimeNs}:${transcriptSig.size}:${annotationSig?.mtimeNs ?? 0n}:${annotationSig?.size ?? 0}:${rootsKey}`;
        const cachedConv = this.state._convCache.get(target);
        if (cachedConv && cachedConv.key === cacheKey) {
          if (
            adapter.name === "codex" &&
            isBrawnCodexWorkerRollout(
              conversationId,
              cachedConv.data.steps ?? [],
              workerSessionIds,
              codexWorkerCwds,
            )
          ) {
            continue;
          }
          if (!seenConversationIds.has(conversationId)) {
            conversations.push(cachedConv.data);
            seenConversationIds.add(conversationId);
          }
          continue;
        }
        const cachedSteps = this.state._transcriptCache.get(target);
        const steps =
          cachedSteps && sameSignature(cachedSteps.signature, transcriptSig)
            ? cachedSteps.steps
            : measureTiming("read_transcript", () =>
                this.transcript.parseActive(target, transcriptSig, provider),
              );
        if (steps.length === 0) {
          continue;
        }
        if (
          adapter.name === "codex" &&
          isBrawnCodexWorkerRollout(
            conversationId,
            steps,
            workerSessionIds,
            codexWorkerCwds,
          )
        ) {
          continue;
        }
        const conversation = measureTiming("build_conversation", () =>
          this.transcript.buildConversation(conversationId, target, steps, jobRoots, jobs, {
            adapter,
            dataDir,
          }),
        );
        if (conversation !== null) {
          conversation.host_id = adapter.name;
          conversation._transcriptSignature = `${transcriptSig.mtimeNs}:${transcriptSig.size}`;
          this.state._convCache.set(target, { key: cacheKey, data: conversation });
          if (!seenConversationIds.has(conversationId)) {
            conversations.push(conversation);
            seenConversationIds.add(conversationId);
          }
        }
      }

      // A brand-new `brain/<uuid>` directory may have no transcript yet (or an
      // empty one). It is still the freshest active conversation and must be able
      // to take focus instead of leaving the panel on the previous session.
      const dirEntries =
        adapter === this.state.hostAdapter && !this.state.hostRegistry
          ? this.transcript.brainConversationDirs()
          : (provider.listConversationDirs?.(dataDir) ?? []);
      for (const entry of dirEntries) {
        if (seenConversationIds.has(entry.id)) continue;
        if (!UUID_CONVERSATION_RE.test(entry.id)) continue;
        const conversation = measureTiming("build_conversation", () =>
          this.transcript.buildConversation(entry.id, entry.transcript, [], jobRoots, jobs, {
            adapter,
            dataDir,
          }),
        );
        if (!conversation) continue;
        const updated = new Date(entry.mtimeMs);
        conversation.host_id = adapter.name;
        conversation.updated_dt = updated;
        conversation.created_dt = updated;
        conversation.turns_count = 0;
        conversation.title =
          this.transcript.annotationTitle(entry.id, { provider, dataDir }) ||
          `新会话 ${path.basename(entry.id).slice(0, 8)}`;
        conversations.push(conversation);
        seenConversationIds.add(entry.id);
      }
    }

    for (const cachedPath of [...this.state._transcriptCache.keys()]) {
      if (!livePaths.has(cachedPath)) {
        this.state._transcriptCache.delete(cachedPath);
      }
    }
    for (const cachedPath of [...this.state._convCache.keys()]) {
      if (!livePaths.has(cachedPath)) {
        this.state._convCache.delete(cachedPath);
      }
    }
    conversations.sort((left, right) => right.updated_dt.getTime() - left.updated_dt.getTime());
    return conversations;
  }
}
