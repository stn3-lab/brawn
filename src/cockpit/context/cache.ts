// Snapshot caches, mtime invalidation and incremental conversation scanning
// collaborator.

import * as path from "node:path";
import { Dict, MAX_CONVERSATIONS, UUID_CONVERSATION_RE } from "./types";
import { asInt, sameSignature, statSignature, text } from "./helpers";
import { TranscriptMonitor } from "./transcript_reader";
import { ContextMonitorState } from "./state";
import { measureTiming } from "./timing";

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
    const provider = this.state.hostAdapter.getContextProvider?.() ?? null;
    if (!this.state.supportsContextTelemetry || provider === null) return [];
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
    for (const target of measureTiming("scan_transcript_paths", () =>
      this.transcript.transcriptPaths(),
    )) {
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
      const annotationPath =
        provider.getAnnotationPath?.(this.state.antigravityDir, conversationId) ?? null;
      const annotationSig = annotationPath ? statSignature(annotationPath) : null;
      const cacheKey = `${transcriptSig.mtimeNs}:${transcriptSig.size}:${annotationSig?.mtimeNs ?? 0n}:${annotationSig?.size ?? 0}:${rootsKey}`;
      const cachedConv = this.state._convCache.get(target);
      if (cachedConv && cachedConv.key === cacheKey) {
        conversations.push(cachedConv.data);
        seenConversationIds.add(conversationId);
        continue;
      }
      const cachedSteps = this.state._transcriptCache.get(target);
      const steps =
        cachedSteps && sameSignature(cachedSteps.signature, transcriptSig)
          ? cachedSteps.steps
          : measureTiming("read_transcript", () =>
              this.transcript.parseActive(target, transcriptSig),
            );
      if (steps.length === 0) {
        continue;
      }
      const conversation = measureTiming("build_conversation", () =>
        this.transcript.buildConversation(conversationId, target, steps, jobRoots, jobs),
      );
      if (conversation !== null) {
        conversation._transcriptSignature = `${transcriptSig.mtimeNs}:${transcriptSig.size}`;
        this.state._convCache.set(target, { key: cacheKey, data: conversation });
        conversations.push(conversation);
        seenConversationIds.add(conversationId);
      }
    }
    // A brand-new `brain/<uuid>` directory may have no transcript yet (or an
    // empty one). It is still the freshest active conversation and must be able
    // to take focus instead of leaving the panel on the previous session.
    for (const entry of this.transcript.brainConversationDirs()) {
      if (seenConversationIds.has(entry.id)) continue;
      if (!UUID_CONVERSATION_RE.test(entry.id)) continue;
      const conversation = measureTiming("build_conversation", () =>
        this.transcript.buildConversation(entry.id, entry.transcript, [], jobRoots, jobs),
      );
      if (!conversation) continue;
      const updated = new Date(entry.mtimeMs);
      conversation.updated_dt = updated;
      conversation.created_dt = updated;
      conversation.turns_count = 0;
      conversation.title =
        this.transcript.annotationTitle(entry.id) ||
        `新会话 ${path.basename(entry.id).slice(0, 8)}`;
      conversations.push(conversation);
      seenConversationIds.add(entry.id);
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
