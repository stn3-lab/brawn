// Host-delegated transcript parsing and conversation assembly collaborator.

import * as fs from "node:fs";
import * as path from "node:path";
import { getDefaultHostAdapter, type HostAdapter } from "../../adapters";
import type { HostContextProvider } from "../../adapters/types";
import { roundHalfEven } from "../../shared/utils";
import { Dict, FILE_URI_RE, Signature } from "./types";
import {
  asInt,
  comparablePath,
  decodeUriBestEffort,
  isDir,
  isFile,
  isModelTurnStep,
  isUsageStep,
  iso,
  modelTier,
  normPath,
  rate,
  sameSignature,
  snippet,
  statSignature,
  text,
  toolLabel,
  turnLabel,
} from "./helpers";
import { ContextMonitorState } from "./state";

export function projectCandidates(
  steps: Dict[],
  hostAdapter: HostAdapter = getDefaultHostAdapter(),
): string[] {
  const candidates: string[] = [];
  const scanStep = (step: Dict): void => {
    FILE_URI_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FILE_URI_RE.exec(step.content)) !== null) {
      let candidate = match[1].replace(/[/\\.,;]+$/, "");
      candidate = decodeUriBestEffort(candidate);
      if (/^\/[A-Za-z]:[\\/]/.test(candidate)) {
        candidate = candidate.slice(1);
      }
      const isWindowsDrive = /^[A-Za-z]:[\\/]/.test(candidate);
      if (!candidate.startsWith("/") && !isWindowsDrive) {
        continue;
      }
      if (isWindowsDrive) {
        candidate = candidate.replace(/\\\\+/g, "\\");
        if (process.platform === "win32") {
          candidate = path.normalize(candidate);
        }
      }
      if (hostAdapter.isHostArtifactPath?.(candidate)) {
        continue;
      }
      if (!candidates.includes(candidate)) {
        candidates.push(candidate);
      }
    }
  };
  for (const step of steps) {
    if (step.type === "CHECKPOINT" || step.type === "SYSTEM_MESSAGE") {
      scanStep(step);
    }
  }
  if (candidates.length === 0) {
    for (const step of steps.slice(0, 6)) {
      if (step.type === "USER_INPUT") {
        scanStep(step);
      }
    }
  }
  return candidates;
}

export function latestUsageStep(
  steps: Dict[],
  provider?: ReturnType<NonNullable<HostAdapter["getContextProvider"]>>,
): Dict | null {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step.type === "CHECKPOINT") {
      // CHECKPOINT.input_tokens measures the pre-compaction context fed into
      // the summarizer, never the live post-compaction context window.
      return null;
    }
    if (isModelTurnStep(step, provider) && step.input_tokens + step.cache_read_tokens > 0) {
      return step;
    }
  }
  return null;
}

/** Parses one transcript file; injectable so the orchestrator can observe calls. */
export type TranscriptParser = (
  target: string,
  signature: Signature,
) => Dict[];

/**
 * Parses AGY JSONL transcripts and rebuilds conversation objects. All mutable
 * caches live in the shared state object, so the collaborator only needs the
 * state plus a parse hook (used by the orchestrator's snapshot seam).
 */
export class TranscriptMonitor {
  private readonly parse: TranscriptParser;

  constructor(
    readonly state: ContextMonitorState,
    parseTranscript?: TranscriptParser,
  ) {
    this.parse =
      parseTranscript ?? ((target, signature) => this.parseTranscript(target, signature));
  }

  brainConversationDirs(): Array<{
    id: string;
    dir: string;
    transcript: string;
    mtimeMs: number;
  }> {
    const provider = this.state.hostAdapter.getContextProvider?.();
    if (!provider?.listConversationDirs || !this.state.antigravityDir) return [];
    return provider.listConversationDirs(this.state.antigravityDir);
  }

  transcriptPaths(): string[] {
    const provider = this.state.hostAdapter.getContextProvider?.();
    if (!provider || !this.state.antigravityDir) return [];
    return provider.listTranscriptPaths(this.state.antigravityDir);
  }

  parseTranscript(
    target: string,
    signature: { mtimeNs: bigint; size: number },
    providerOverride?: HostContextProvider | null,
  ): Dict[] {
    const provider = providerOverride ?? this.state.hostAdapter.getContextProvider?.();
    if (!provider) return [];
    const steps = provider.parseTranscript(target);
    this.state._transcriptCache.set(target, { signature, steps });
    return steps;
  }

  /** Invoke the injected parser, or the default file parser when absent. */
  parseActive(
    target: string,
    signature: Signature,
    providerOverride?: HostContextProvider | null,
  ): Dict[] {
    if (
      providerOverride &&
      providerOverride !== this.state.hostAdapter.getContextProvider?.()
    ) {
      return this.parseTranscript(target, signature, providerOverride);
    }
    return this.parse(target, signature);
  }

  loadTranscript(target: string, providerOverride?: HostContextProvider | null): Dict[] {
    const signature = statSignature(target);
    if (!signature) {
      this.state._transcriptCache.delete(target);
      return [];
    }
    const cached = this.state._transcriptCache.get(target);
    if (cached && sameSignature(cached.signature, signature)) {
      return cached.steps;
    }
    return this.parseActive(target, signature, providerOverride);
  }

  annotationTitle(
    conversationId: string,
    options?: { provider?: HostContextProvider | null; dataDir?: string },
  ): string {
    const provider = options?.provider ?? this.state.hostAdapter.getContextProvider?.();
    const dataDir = options?.dataDir ?? this.state.antigravityDir;
    if (!provider?.readAnnotationTitle || !dataDir) return "";
    return provider.readAnnotationTitle(dataDir, conversationId);
  }

  inferProject(
    steps: Dict[],
    jobRoots: string[],
    conversationId?: string | null,
    jobs: Dict[] = [],
    adapterOverride?: HostAdapter,
  ): string | null {
    const effectiveAdapter = adapterOverride ?? this.state.hostAdapter;
    // Job metadata records the workspace a conversation actually dispatched
    // work into. It survives a repo rename even when the old file paths remain
    // in the transcript and the old directory no longer exists.
    if (conversationId) {
      const related = jobs
        .filter(
          (job) =>
            text(job.origin_conversation_id) === conversationId &&
            text(job.project_root),
        )
        .sort((left, right) => asInt(right.start_epoch) - asInt(left.start_epoch));
      const live = related.find((job) => isDir(normPath(job.project_root)));
      if (live) {
        return normPath(live.project_root);
      }
    }

    const candidates = projectCandidates(steps, effectiveAdapter);
    if (candidates.length === 0) {
      return null;
    }

    const rootFor = (candidate: string): string | null => {
      const normalized = comparablePath(normPath(candidate));
      for (const root of jobRoots) {
        const rootKey = comparablePath(root);
        if (normalized === rootKey || normalized.startsWith(`${rootKey}/`)) {
          return root;
        }
      }
      return null;
    };

    // Prefer a candidate under a job root that still exists on disk. A stale
    // job root from a renamed project must not pin the conversation to a dead
    // path when the transcript also references the current checkout.
    for (const candidate of candidates) {
      const root = rootFor(candidate);
      if (root !== null && isDir(root)) {
        return root;
      }
    }
    for (const candidate of candidates) {
      if (!isDir(candidate) && !isFile(candidate)) {
        continue;
      }
      const root = rootFor(candidate);
      return root ?? candidate;
    }

    for (const candidate of candidates) {
      const root = rootFor(candidate);
      if (root !== null) {
        return root;
      }
    }
    return candidates[0];
  }

  buildConversation(
    conversationId: string,
    target: string,
    steps: Dict[],
    jobRoots: string[],
    jobs: Dict[],
    options?: { adapter?: HostAdapter; dataDir?: string },
  ): Dict | null {
    const effectiveAdapter = options?.adapter ?? this.state.hostAdapter;
    const provider = effectiveAdapter.getContextProvider?.() ?? null;
    const userInputs = steps.filter((step) => step.type === "USER_INPUT");
    const firstUser = userInputs.length > 0 ? userInputs[0] : null;
    const annotation = this.annotationTitle(conversationId, {
      provider,
      dataDir: options?.dataDir,
    });
    const projectRoot = this.inferProject(
      steps,
      jobRoots,
      conversationId,
      jobs,
      effectiveAdapter,
    );
    let model = "";
    for (const step of steps) {
      if (isModelTurnStep(step, provider) && step.model) {
        model = step.model;
      }
    }
    if (!model) {
      for (let index = steps.length - 1; index >= 0; index -= 1) {
        if (steps[index].model) {
          model = steps[index].model;
          break;
        }
      }
    }

    let title: string;
    if (annotation) {
      title = annotation;
    } else if (firstUser !== null) {
      title = snippet(firstUser.content) || `对话 ${path.basename(conversationId).slice(0, 8)}`;
    } else if (steps.length === 0) {
      title = `新会话 ${path.basename(conversationId).slice(0, 8)}`;
    } else {
      title = `子代理会话 ${path.basename(conversationId).slice(0, 8)}`;
      for (const step of steps.slice(0, 8)) {
        if (isModelTurnStep(step, provider) && step.content) {
          const summarized = snippet(step.content);
          if (summarized) {
            title = `[子代理] ${summarized}`;
            break;
          }
        }
      }
    }

    const timestamps = steps
      .map((step) => step.created_at)
      .filter((value): value is Date => value instanceof Date);
    let updatedDt: Date;
    let createdDt: Date;
    if (timestamps.length > 0) {
      updatedDt = new Date(Math.max(...timestamps.map((value) => value.getTime())));
      createdDt = new Date(Math.min(...timestamps.map((value) => value.getTime())));
    } else {
      try {
        updatedDt = createdDt = new Date(fs.statSync(target).mtimeMs);
      } catch {
        updatedDt = createdDt = this.state._clock();
      }
    }

    const turns = this.buildTurns(steps, provider);
    const latestUsage = latestUsageStep(steps, provider);
    const latestTurn =
      [...turns].reverse().find((turn) => turn.kind === "turn" && turn.in_active_window) ?? null;
    let contextWindow = asInt(latestUsage?.contextWindow ?? latestUsage?.context_window, 0);
    if (contextWindow <= 0) {
      for (let index = steps.length - 1; index >= 0; index -= 1) {
        const candidate = asInt(steps[index].contextWindow ?? steps[index].context_window, 0);
        if (candidate > 0) {
          contextWindow = candidate;
          break;
        }
      }
    }
    return {
      id: conversationId,
      host_id: effectiveAdapter.name,
      path: target,
      title,
      project_root: projectRoot,
      project_name: projectRoot ? path.basename(projectRoot) : "",
      model,
      model_tier: modelTier(model),
      context_window: contextWindow > 0 ? contextWindow : null,
      steps,
      turns,
      latest_turn: latestTurn,
      latest_usage_step: latestUsage,
      total_used: latestUsage ? latestUsage.input_tokens + latestUsage.cache_read_tokens : 0,
      latest_cache_hit_rate: latestTurn ? latestTurn.cache_hit_rate : 0,
      turns_count: turns.filter((turn) => turn.kind === "turn").length,
      updated_dt: updatedDt,
      created_dt: createdDt,
    };
  }

  jobRoots(jobs: Dict[]): string[] {
    const roots: string[] = [];
    const seen = new Set<string>();
    for (const job of jobs) {
      if (!job.project_root) {
        continue;
      }
      const normalized = normPath(job.project_root);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        roots.push(normalized);
      }
    }
    return roots;
  }

  buildTurns(steps: Dict[], providerOverride?: HostContextProvider | null): Dict[] {
    let lastCheckpointPos = -1;
    steps.forEach((step, position) => {
      if (step.type === "CHECKPOINT") {
        lastCheckpointPos = position;
      }
    });

    const turns: Dict[] = [];
    let turnNumber = 0;
    let previousModelDt: Date | null = null;
    let lastUserPos = -1;
    let lastUserText = "";
    let previousModelPos = -1;

    const provider = providerOverride ?? this.state.hostAdapter.getContextProvider?.();
    steps.forEach((step, position) => {
      if (step.type === "USER_INPUT") {
        lastUserPos = position;
        lastUserText = turnLabel(step, provider);
        return;
      }
      if (!isUsageStep(step, provider)) {
        return;
      }

      const created: Date | null = step.created_at;
      const isCheckpoint = step.type === "CHECKPOINT";
      let kind: string;
      let label: string;
      let number: number;
      if (isCheckpoint) {
        kind = "checkpoint";
        label = "上下文压缩检查点";
        number = turnNumber;
      } else {
        kind = "turn";
        number = turnNumber + 1;
        turnNumber = number;
        const triggered = Boolean(lastUserText) && lastUserPos > previousModelPos;
        label = triggered
          ? lastUserText
          : toolLabel(step) || snippet(step.content) || step.model || "模型调用";
      }

      const inputTokens = step.input_tokens;
      const cacheTokens = step.cache_read_tokens;
      const promptTokens = inputTokens + cacheTokens;
      let gap: number | null = null;
      if (previousModelDt !== null && created !== null) {
        gap = roundHalfEven(
          Math.max(0, (created.getTime() - previousModelDt.getTime()) / 1000),
          1,
        );
      }
      turns.push({
        step_index: step.step_index,
        turn_number: number,
        kind,
        created_at: iso(created),
        model: step.model,
        model_tier: modelTier(step.model),
        label,
        input_tokens: inputTokens,
        cache_read_tokens: cacheTokens,
        output_tokens: step.output_tokens,
        total_prompt_tokens: promptTokens,
        cache_hit_rate: rate(cacheTokens, promptTokens),
        is_cold_start: Boolean(
          kind === "turn" && number > 1 && cacheTokens === 0 && inputTokens >= 15_000,
        ),
        gap_sec: gap,
        in_active_window: position >= lastCheckpointPos,
        dt: created,
      });
      if (created !== null) {
        previousModelDt = created;
      }
      previousModelPos = position;
    });
    return turns;
  }
}
