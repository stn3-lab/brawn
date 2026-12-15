// Snapshot caches, mtime invalidation and incremental conversation scanning
// collaborator.

import * as fs from "node:fs";
import * as path from "node:path";
import type { TrajectoryStats, TrajectoryTurn } from "../../../shared/contracts/trajectory";
import { atomicWriteText } from "../../shared/utils";
import { AgyTimingTable } from "../agy_timing";
import { Dict, MAX_CONVERSATIONS, UUID_CONVERSATION_RE } from "./types";
import { asInt, sameSignature, statSignature, text } from "./helpers";
import { TranscriptMonitor } from "./transcript_reader";
import { ContextMonitorState } from "./state";
import { trajectoryStats } from "./trajectory_stats";
import { trajectoryTurns } from "./trajectory_turns";
import { measureTiming } from "./timing";

const trajectoryProjectionCache =
  new WeakMap<Dict, { turns: TrajectoryTurn[]; stats: TrajectoryStats }>();

/**
 * Snapshot caches with mtime/size invalidation.
 *
 * `_convCache` reuses the same conversation object while the transcript
 * signature is unchanged, so a WeakMap hit means the trajectory projection is
 * still valid. Scanning is incremental: unchanged transcripts are never parsed
 * again and removed brain directories drop out of both caches.
 */
export class ContextMonitorCache {
  constructor(
    readonly state: ContextMonitorState,
    readonly transcript: TranscriptMonitor,
  ) {}

  scanConversations(jobRoots: string[], jobs: Dict[] = []): Dict[] {
    if (!this.state.supportsContextTelemetry) return [];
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
      const conversationId = path.basename(path.dirname(path.dirname(path.dirname(target))));
      const annotationPath = path.join(
        this.state.antigravityDir,
        "annotations",
        `${conversationId}.pbtxt`,
      );
      const annotationSig = statSignature(annotationPath);
      const timingSig = measureTiming("stat_sqlite_signature", () =>
        this.transcript.agyTimingSignature(conversationId),
      );
      const cacheKey = `${transcriptSig.mtimeNs}:${transcriptSig.size}:${annotationSig?.mtimeNs ?? 0n}:${annotationSig?.size ?? 0}:${timingSig}:${rootsKey}`;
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
        conversation._trajectoryCacheKey = `${transcriptSig.mtimeNs}:${transcriptSig.size}:${timingSig}`;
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

  /**
   * Project one conversation into turns plus whole-conversation stats.
   *
   * A transcript only ever grows, so the projection is keyed on the transcript
   * signature: the in-memory WeakMap covers repeat tab switches, and the
   * on-disk mirror survives a plugin restart. Both are skipped the moment the
   * transcript grows.
   */
  trajectoryProjection(
    conversation: Dict,
  ): { turns: TrajectoryTurn[]; stats: TrajectoryStats } {
    const cached = trajectoryProjectionCache.get(conversation);
    if (cached !== undefined) return cached;
    const projection =
      this.readTrajectoryDiskCache(conversation)
      ?? (() => {
        const timing =
          (conversation._agyTiming as AgyTimingTable | undefined) ?? null;
        const turns = trajectoryTurns(
          conversation.steps as Dict[],
          timing,
        );
        return { turns, stats: trajectoryStats(turns) };
      })();
    trajectoryProjectionCache.set(conversation, projection);
    this.writeTrajectoryDiskCache(conversation, projection);
    return projection;
  }

  trajectoryDiskCachePath(conversation: Dict): string | null {
    const id = text(conversation.id);
    if (!id) return null;
    return path.join(
      this.state._trajectoryDiskCacheDir,
      `${id.replace(/[^\w.-]/g, "_")}.json`,
    );
  }

  readTrajectoryDiskCache(
    conversation: Dict,
  ): { turns: TrajectoryTurn[]; stats: TrajectoryStats } | null {
    const key = text(conversation._trajectoryCacheKey);
    const target = this.trajectoryDiskCachePath(conversation);
    if (!key || target === null) return null;
    try {
      const cached = this.state._trajectoryDiskCache.get(target);
      if (cached && cached.key === key) {
        return { turns: cached.turns, stats: cached.stats };
      }
      const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as Dict;
      if (parsed.v !== 2 || parsed.key !== key || !Array.isArray(parsed.turns)) {
        return null;
      }
      const entry = {
        key,
        turns: parsed.turns as TrajectoryTurn[],
        stats: parsed.stats as TrajectoryStats,
      };
      this.state._trajectoryDiskCache.set(target, entry);
      return { turns: entry.turns, stats: entry.stats };
    } catch {
      return null;
    }
  }

  writeTrajectoryDiskCache(
    conversation: Dict,
    projection: { turns: TrajectoryTurn[]; stats: TrajectoryStats },
  ): void {
    const key = text(conversation._trajectoryCacheKey);
    const target = this.trajectoryDiskCachePath(conversation);
    if (!key || target === null) return;
    try {
      fs.mkdirSync(this.state._trajectoryDiskCacheDir, { recursive: true });
      // Compact JSON: this is a private cache, not user-facing state, and the
      // pretty printer roughly doubles the size of a large projection.
      atomicWriteText(target, `${JSON.stringify({ v: 2, key, ...projection })}\n`);
      this.state._trajectoryDiskCache.set(target, { key, ...projection });
      this.pruneTrajectoryDiskCache();
    } catch {
      // Cache writes are best-effort; a full or read-only state dir must not
      // break the trajectory tab.
    }
  }

  /** Keep the cache bounded; the newest files survive. */
  pruneTrajectoryDiskCache(): void {
    const limit = 24;
    try {
      const entries = fs
        .readdirSync(this.state._trajectoryDiskCacheDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => {
          const file = path.join(this.state._trajectoryDiskCacheDir, entry.name);
          try {
            return { file, mtimeMs: fs.statSync(file).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((entry): entry is { file: string; mtimeMs: number } => entry !== null)
        .sort((left, right) => right.mtimeMs - left.mtimeMs);
      for (const entry of entries.slice(limit)) {
        try {
          fs.unlinkSync(entry.file);
          this.state._trajectoryDiskCache.delete(entry.file);
        } catch {
          // best effort
        }
      }
    } catch {
      // best effort
    }
  }
}
