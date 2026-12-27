// ContextMonitor orchestration: settings, session usage and snapshots.

import * as path from "node:path";
import type { ContextMonitorPayload, UsageWindow } from "../../../shared/contracts/monitor";
import type { PanelConversationScope } from "../../shared/panel_session";
import { roundHalfEven } from "../../shared/utils";
import {
  SettingsReadOptions,
  pickUnifiedSettingsPatch,
  readUnifiedSettings,
  resetUnifiedSettings,
  updateUnifiedSettings,
} from "../../shared/settings";
import {
  Dict,
  INTERNAL_WINDOW_OVERRIDE,
  MAX_CONVERSATIONS,
  MonitorSettingsV2,
  SURFACE,
  SessionTokenUsage,
  VALID_WINDOWS,
} from "./types";
import {
  asInt,
  isRecord,
  iso,
  rate,
  sessionUsageFromSteps,
  windowLimitFor,
} from "./helpers";
import {
  ContextMonitorOptions,
  ContextMonitorState,
  PreloadedJobMetaEntry,
  SnapshotOptions,
} from "./state";
import { JobTelemetryMonitor } from "./jobs_reader";
import { TranscriptMonitor } from "./transcript_reader";
import { ContextMonitorCache } from "./cache";
import { ResourcesMonitor } from "./resources";
import { ContextBuilderMonitor } from "./context_builder";
import { UsageMonitor, executorUsage, inWindow } from "./usage_windows";
import { selectActive } from "./conversation_select";
import { beginTiming, finishTiming, measureTiming } from "./timing";

export interface SnapshotRuntimeOptions {
  /** JobManager-loaded metas; when present, skip the jobs/ directory scan. */
  preloadedMetas?: Array<Dict | PreloadedJobMetaEntry> | null;
  /** Cockpit polls do not render timeline/daily charts; skip building them. */
  skipUsageHistory?: boolean;
}

export interface SnapshotWindowSummary {
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_hit_rate: number;
  cold_start_count: number;
  local_tokens: number;
  local_cost_usd: number;
  total_jobs: number;
}

export interface SnapshotWithWindows {
  primary: ContextMonitorPayload;
  windows: Record<string, SnapshotWindowSummary>;
}

/**
 * Context monitor facade: settings, session usage and the public snapshot API.
 *
 * All domain work lives in sibling collaborators wired below. The facade keeps
 * the public method surface (and the protected seams used by existing callers
 * and tests) stable.
 */
export class ContextMonitor {
  readonly antigravityDir: string;
  readonly pluginsDir: string;
  readonly stateDir: string;
  readonly supportsContextTelemetry: boolean;
  readonly state: ContextMonitorState;

  private readonly _jobs: JobTelemetryMonitor;
  private readonly _transcript: TranscriptMonitor;
  private readonly _cache: ContextMonitorCache;
  private readonly _resources: ResourcesMonitor;
  private readonly _builder: ContextBuilderMonitor;
  private readonly _usage: UsageMonitor;

  constructor(
    options?: ContextMonitorOptions | string | null,
    pluginsDir?: string,
    stateDir?: string,
    clock?: () => Date | number,
  ) {
    this.state = new ContextMonitorState(options, pluginsDir, stateDir, clock);
    this.antigravityDir = this.state.antigravityDir;
    this.pluginsDir = this.state.pluginsDir;
    this.stateDir = this.state.stateDir;
    this.supportsContextTelemetry = this.state.supportsContextTelemetry;

    this._jobs = new JobTelemetryMonitor(this.state);
    this._transcript = new TranscriptMonitor(this.state, (target, signature) =>
      this._parseTranscript(target, signature),
    );
    this._cache = new ContextMonitorCache(this.state, this._transcript);
    this._resources = new ResourcesMonitor(this.state);
    this._builder = new ContextBuilderMonitor(this._resources);
    this._usage = new UsageMonitor(this.state);
  }

  /** Clock seam shared by the facade and every collaborator. */
  protected get _clock(): () => Date {
    return this.state._clock;
  }

  protected set _clock(clock: () => Date) {
    this.state._clock = clock;
  }

  // -- job metadata ------------------------------------------------------

  protected _scanJobs(): Dict[] {
    return this._jobs.scanJobs();
  }

  // -- transcript parsing ------------------------------------------------

  protected _parseTranscript(
    target: string,
    signature: { mtimeNs: bigint; size: number },
  ): Dict[] {
    return this._transcript.parseTranscript(target, signature);
  }

  protected _loadTranscript(target: string): Dict[] {
    return this._transcript.loadTranscript(target);
  }

  protected _jobRoots(jobs: Dict[]): string[] {
    return this._transcript.jobRoots(jobs);
  }

  // -- snapshots and projections ----------------------------------------

  protected _scanConversations(jobRoots: string[], jobs: Dict[] = []): Dict[] {
    if (!this.supportsContextTelemetry) return [];
    return this._cache.scanConversations(jobRoots, jobs);
  }

  // -- context and usage -------------------------------------------------

  protected _buildContext(
    conversation: Dict | null,
    settings: MonitorSettingsV2,
    now: Date,
  ): Dict {
    return this._builder.buildContext(conversation, settings, now);
  }

  protected _buildAlerts(
    conversation: Dict | null,
    context: Dict,
    settings: MonitorSettingsV2,
    now: Date,
  ): Dict[] {
    return this._usage.buildAlerts(conversation, context, settings, now);
  }

  protected _resolveWindow(
    window: string | null | undefined,
    settings: MonitorSettingsV2,
    conversations: Dict[],
    jobs: Dict[],
    now: Date,
  ): [UsageWindow, Date, string] {
    return this._usage.resolveWindow(window, settings, conversations, jobs, now);
  }

  protected _buildUsage(
    conversations: Dict[],
    jobs: Dict[],
    start: Date,
    end: Date,
    windowKey: UsageWindow,
    includeHistory: boolean = true,
  ): Dict {
    return this._usage.buildUsage(conversations, jobs, start, end, windowKey, includeHistory);
  }

  protected _selectActive(
    conversations: Dict[],
    conversationScope: string | PanelConversationScope | null,
    projectRoot: string | null,
    now: Date,
  ): Dict | null {
    return selectActive(conversations, conversationScope, projectRoot, now);
  }

  // -- settings ----------------------------------------------------------

  /**
   * Settings path exposed for callers that read `settingsPath`. It resolves to
   * the unified `<stateDir>/config.json`.
   */
  get settingsPath(): string {
    return path.join(this.stateDir, "config.json");
  }

  /** Effective settings from `config.json` (env overrides applied). */
  loadSettings(options: SettingsReadOptions = {}): MonitorSettingsV2 {
    let unified;
    try {
      unified = readUnifiedSettings(this.stateDir, options);
    } catch {
      // A malformed env override must not make Context Monitor snapshots fail.
      unified = readUnifiedSettings(this.stateDir, {
        ...options,
        env: {},
      });
    }
    // `env_overrides` names process-level locks; it must never be persisted as
    // monitor state or leak into the settings shape.
    const { env_overrides: _envOverrides, ...settings } = unified;
    return { ...settings };
  }

  /**
   * Persist a validated partial patch to `<stateDir>/config.json` and return
   * the effective settings. Unknown keys are ignored and never written;
   * `monitor_settings.json` is not authoritative.
   */
  updateSettings(changes?: Dict | null): MonitorSettingsV2 {
    const patch = changes ?? {};
    // Unified keys are validated strictly and persisted to config.json; wrong
    // types/out-of-range values surface as errors so the MCP/HTTP layer can
    // return a clear 400 instead of silently ignoring them.
    const unifiedPatch = pickUnifiedSettingsPatch(patch);
    if (Object.keys(unifiedPatch).length > 0) {
      updateUnifiedSettings(this.stateDir, unifiedPatch, { env: {} });
    }
    return this.loadSettings();
  }

  /** Restore every non-env-locked unified setting to its built-in default. */
  resetSettings(options: SettingsReadOptions = {}): MonitorSettingsV2 {
    resetUnifiedSettings(this.stateDir, {
      env: options.env ?? process.env,
    });
    return this.loadSettings(options);
  }

  /** Exact session-cumulative main-session usage for one conversation. */
  sessionUsage(conversationId?: string | null): SessionTokenUsage {
    if (!this.supportsContextTelemetry) {
      return sessionUsageFromSteps([]);
    }
    const sources = this.state.getContextScanAdapters();
    const id = typeof conversationId === "string" ? conversationId.trim() : "";
    if (id) {
      for (const { adapter, provider, dataDir } of sources) {
        const target = adapter.getTranscriptPath?.(id, dataDir || undefined) ?? null;
        if (!target) continue;
        const steps = this._transcript.loadTranscript(target, provider);
        if (steps.length > 0) {
          return sessionUsageFromSteps(steps, provider);
        }
      }
      const fallbackProvider = this.state.hostAdapter.getContextProvider?.() ?? null;
      const fallbackTarget =
        this.state.hostAdapter.getTranscriptPath?.(
          id,
          this.antigravityDir || undefined,
        ) ?? null;
      if (!fallbackTarget) return sessionUsageFromSteps([], fallbackProvider);
      return sessionUsageFromSteps(this._loadTranscript(fallbackTarget), fallbackProvider);
    }
    if (sources.length === 0) {
      return sessionUsageFromSteps([]);
    }
    const now = this.state._clock();
    const jobs = this._scanJobs();
    const conversations = this._scanConversations(this._jobRoots(jobs), jobs);
    const active = this._selectActive(conversations, null, null, now);
    const activeProvider = active
      ? this.state.resolveAdapterForHost(active.host_id).adapter.getContextProvider?.() ?? null
      : sources[0].provider;
    return sessionUsageFromSteps(active ? active.steps : [], activeProvider);
  }

  protected _conversationSummaries(
    conversations: Dict[],
    settings: MonitorSettingsV2,
    activeContext?: Dict | null,
  ): Dict[] {
    return conversations.slice(0, MAX_CONVERSATIONS).map((conversation) => {
      const stepContextWindow = asInt(
        conversation.latest_usage_step?.contextWindow ??
          conversation.latest_usage_step?.context_window ??
          conversation.context_window,
        0,
      );
      const limit =
        stepContextWindow > 0
          ? stepContextWindow
          : windowLimitFor(conversation.model, INTERNAL_WINDOW_OVERRIDE);
      let total = conversation.total_used;
      if (activeContext && activeContext.conversation_id === conversation.id) {
        total = activeContext.total_used_tokens;
      } else if (total === 0) {
        let hasCheckpoint = false;
        for (let i = 0; i < conversation.steps.length; i += 1) {
          if (conversation.steps[i].type === "CHECKPOINT") {
            hasCheckpoint = true;
            break;
          }
        }
        if (hasCheckpoint) {
          total = this._buildContext(conversation, settings, this.state._clock()).total_used_tokens;
        }
      }
      return {
        id: conversation.id,
        ...(typeof conversation.host_id === "string" && conversation.host_id
          ? { host_id: conversation.host_id }
          : {}),
        title: conversation.title,
        project_name: conversation.project_name,
        project_root: conversation.project_root,
        model: conversation.model,
        total_used_tokens: total,
        window_limit: limit,
        used_pct: limit > 0 ? roundHalfEven((total / limit) * 100, 2) : 0,
        latest_cache_hit_rate: conversation.latest_cache_hit_rate,
        turns_count: conversation.turns_count,
        updated_at: iso(conversation.updated_dt),
      };
    });
  }

  snapshot(
    conversationId: string | null | PanelConversationScope | SnapshotOptions = null,
    window: string | null = null,
    projectRoot: string | null = null,
    supportsContextTelemetry: boolean = this.supportsContextTelemetry,
    runtime?: SnapshotRuntimeOptions,
  ): ContextMonitorPayload {
    const timing = beginTiming("snapshot");
    try {
      return this._snapshot(
        conversationId,
        window,
        projectRoot,
        supportsContextTelemetry,
        runtime,
      );
    } finally {
      finishTiming(timing);
    }
  }

  private _collectSnapshot(
    conversationId: string | null | PanelConversationScope | SnapshotOptions = null,
    window: string | null = null,
    projectRoot: string | null = null,
    supportsContextTelemetry: boolean = this.supportsContextTelemetry,
    runtime?: SnapshotRuntimeOptions,
  ) {
    let conversationScope: string | PanelConversationScope | null;
    let embedded: SnapshotOptions | null = null;
    if (conversationId !== null && typeof conversationId === "object") {
      if ("mode" in conversationId) {
        conversationScope = conversationId;
      } else {
        const options = conversationId;
        embedded = options;
        conversationScope = options.conversationScope
          ? options.conversationScope
          : options.unbound === true
            ? { mode: "unbound" }
            : options.conversationId ?? options.conversation_id ?? null;
        window = options.window ?? null;
        projectRoot = options.projectRoot ?? options.project_root ?? null;
      }
    } else {
      conversationScope = conversationId;
    }
    const preloadedMetas =
      runtime?.preloadedMetas ?? embedded?.preloadedMetas ?? null;
    const skipUsageHistory =
      runtime?.skipUsageHistory ?? embedded?.skipUsageHistory ?? false;
    const settings = measureTiming("settings", () => this.loadSettings());
    const now = this.state._clock();
    const jobs = measureTiming("scan_jobs", () =>
      Array.isArray(preloadedMetas)
        ? this._jobs.scanMetas(preloadedMetas)
        : this._scanJobs(),
    );
    const jobRoots = this._jobRoots(jobs);

    const conversations = supportsContextTelemetry
      ? measureTiming("scan_conversations", () =>
          this._scanConversations(jobRoots, jobs),
        )
      : [];
    const active = measureTiming("select_active", () =>
      this._selectActive(conversations, conversationScope, projectRoot, now),
    );
    const context = measureTiming("build_context", () =>
      this._buildContext(active, settings, now),
    );
    const alerts = measureTiming("build_alerts", () =>
      this._buildAlerts(active, context, settings, now),
    );
    const [windowKey, windowStart, windowLabel] = this._resolveWindow(
      window,
      settings,
      conversations,
      jobs,
      now,
    );
    const usage = measureTiming("build_usage", () =>
      this._buildUsage(
        conversations,
        jobs,
        windowStart,
        now,
        windowKey,
        !skipUsageHistory,
      ),
    );

    const primary = {
      surface: SURFACE,
      generated_at: iso(now)!,
      window: windowKey,
      window_label: windowLabel,
      window_start_iso: iso(windowStart)!,
      active_conversation_id: active ? active.id : null,
      conversations: measureTiming("conversation_summaries", () =>
        this._conversationSummaries(conversations, settings, context),
      ),
      context,
      alerts,
      usage,
      settings: { ...settings },
    } as unknown as ContextMonitorPayload;
    return { primary, settings, now, jobs, conversations, windowKey };
  }

  private _snapshot(
    conversationId: string | null | PanelConversationScope | SnapshotOptions = null,
    window: string | null = null,
    projectRoot: string | null = null,
    supportsContextTelemetry: boolean = this.supportsContextTelemetry,
    runtime?: SnapshotRuntimeOptions,
  ): ContextMonitorPayload {
    return this._collectSnapshot(
      conversationId,
      window,
      projectRoot,
      supportsContextTelemetry,
      runtime,
    ).primary;
  }

  /**
   * Single-scan variant used by the unified cockpit: avoids repeating the
   * transcript/job directory scan across every usage window preset.
   */
  snapshotWithWindows(
    conversationId: string | null | PanelConversationScope | SnapshotOptions = null,
    window: string | null = null,
    projectRoot: string | null = null,
    supportsContextTelemetry: boolean = this.supportsContextTelemetry,
    runtime?: SnapshotRuntimeOptions,
  ): SnapshotWithWindows {
    const timing = beginTiming("snapshot_with_windows");
    try {
      return this._snapshotWithWindows(
        conversationId,
        window,
        projectRoot,
        supportsContextTelemetry,
        runtime,
      );
    } finally {
      finishTiming(timing);
    }
  }

  private _snapshotWithWindows(
    conversationId: string | null | PanelConversationScope | SnapshotOptions = null,
    window: string | null = null,
    projectRoot: string | null = null,
    supportsContextTelemetry: boolean = this.supportsContextTelemetry,
    runtime?: SnapshotRuntimeOptions,
  ): SnapshotWithWindows {
    const { primary, settings, now, jobs, conversations, windowKey } =
      this._collectSnapshot(
        conversationId,
        window,
        projectRoot,
        supportsContextTelemetry,
        runtime,
      );
    const usage = primary.usage as Dict;

    const windows: Record<string, SnapshotWindowSummary> = {};
    const summarizeWindow = (u: Dict) => {
      const gem = isRecord(u.gemini) ? u.gemini : {};
      const exec = isRecord(u.executors) ? u.executors : {};
      return {
        total_tokens: asInt(gem.total_tokens),
        input_tokens: asInt(gem.total_prompt_tokens),
        output_tokens: asInt(gem.output_tokens),
        cache_hit_rate: typeof gem.cache_hit_rate === "number" ? gem.cache_hit_rate : 0,
        cold_start_count: asInt(gem.cold_start_count),
        local_tokens: asInt(exec.offloaded_total_tokens),
        local_cost_usd: typeof exec.cost_usd === "number" && Number.isFinite(exec.cost_usd) ? exec.cost_usd : 0,
        total_jobs: asInt(exec.total_jobs),
      };
    };

    windows[windowKey] = summarizeWindow(usage);
    for (const key of VALID_WINDOWS) {
      if (key === windowKey) {
        continue;
      }
      const [, winStart] = this._resolveWindow(key, settings, conversations, jobs, now);
      let geminiUncached = 0;
      let geminiCached = 0;
      let geminiOutput = 0;
      let coldStarts = 0;
      for (const conversation of conversations) {
        for (const turn of conversation.turns) {
          if (inWindow(turn, winStart, now)) {
            geminiUncached += turn.input_tokens;
            geminiCached += turn.cache_read_tokens;
            geminiOutput += turn.output_tokens;
            if (turn.kind !== "checkpoint" && turn.is_cold_start) {
              coldStarts += 1;
            }
          }
        }
      }
      const totalPrompt = geminiUncached + geminiCached;
      const exec = executorUsage(jobs, winStart, now);
      windows[key] = {
        total_tokens: totalPrompt + geminiOutput,
        input_tokens: totalPrompt,
        output_tokens: geminiOutput,
        cache_hit_rate: rate(geminiCached, totalPrompt),
        cold_start_count: coldStarts,
        local_tokens: asInt(exec.offloaded_total_tokens),
        local_cost_usd: typeof exec.cost_usd === "number" && Number.isFinite(exec.cost_usd) ? exec.cost_usd : 0,
        total_jobs: asInt(exec.total_jobs),
      };
    }

    return { primary, windows };
  }
}
