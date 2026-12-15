/**
 * DSH Trajectory ledger for the Brawn side panel.
 *
 * The ledger answers "what happened" for one AGY conversation: turns, model
 * messages, one row per tool call, explicit nested dispatches, and compaction
 * boundaries. It keeps the list payload shallow and fetches one row's full
 * text/args/result only when the inspector opens, so opening the tab never
 * floods the main session context.
 */

import type { TelemetrySource, TelemetryRequest } from "../cockpit/httpClient";
import { escapeHtml } from "../format";
import { onLanguageChange, t } from "../i18n";
import { executorBadge } from "../executorRegistry";
import {
  TRAJECTORY_DEFAULT_LIMIT,
  emptyTrajectoryPayload,
  normalizeTrajectoryExecutorDetail,
  normalizeTrajectoryPayload,
  normalizeTrajectoryStepDetail,
  type TrajectoryExecutor,
  type TrajectoryExecutorDetail,
  type TrajectoryPayload,
  type TrajectoryStep,
  type TrajectoryStepDetail,
  type TrajectoryStepKind,
  type TrajectoryTurn,
  type TrajectoryUsage,
} from "./trajectoryContract";
import {
  deriveTrajectoryTimeline,
  trajectoryTimelineFocusIndexes,
  type TimelineMode,
  type TimelineSpan,
} from "./trajectoryTimeline";

const KIND_LABEL: Record<TrajectoryStepKind, string> = {
  user: "trajectory.kind.user",
  assistant: "trajectory.kind.assistant",
  tool: "trajectory.kind.tool",
  subtool: "trajectory.kind.subtool",
  system: "trajectory.kind.system",
  compaction: "trajectory.kind.compaction",
  error: "trajectory.kind.error",
};

function kindLabel(kind: TrajectoryStepKind): string {
  return t(KIND_LABEL[kind]);
}
const KIND_ICON: Record<TrajectoryStepKind, string> = {
  user: "◍",
  assistant: "✦",
  tool: "⚒",
  subtool: "↳",
  system: "⚙",
  compaction: "⇲",
  error: "!",
};
const SEARCH_THROTTLE_MS = 120;
const INSPECTOR_TABS = ["overview", "input", "output", "usage", "timing"] as const;
type InspectorTab = (typeof INSPECTOR_TABS)[number];

export interface TrajectoryViewOptions {
  source: TelemetrySource | null;
  projectRoot: string | null;
  /** Active cockpit session; null means the unbound picker. */
  conversationId?: string | null;
}


function clockOf(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(
    date.getSeconds(),
  ).padStart(2, "0")}`;
}

function dateTimeOf(iso: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function elapsed(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)}s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}m${String(whole % 60).padStart(2, "0")}s`;
}

function timelineModeLabel(mode: TimelineMode): string {
  switch (mode) {
    case "sequence":
      return t("trajectory.mode.sequence");
    case "duration":
      return t("trajectory.mode.duration");
    case "time":
      return t("trajectory.mode.time");
    case "actual":
      return t("trajectory.mode.actual");
  }
}

function timelineDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d${String(hours % 24).padStart(2, "0")}h`;
}

function timelineTitle(span: TimelineSpan, mode: TimelineMode): string {
  const duration = `${span.estimated ? "≈" : ""}${elapsed(span.durationMs)}`;
  const range =
    mode === "sequence" || Number.isNaN(span.startedAt)
      ? ""
      : ` · ${dateTimeOf(new Date(span.startedAt).toISOString())}${
          span.durationMs > 0
            ? ` → ${dateTimeOf(new Date(span.startedAt + span.durationMs).toISOString())}`
            : ""
        }`;
  return `#${span.index} ${span.label} · ${duration}${range}`;
}

function compactTokens(value: number | null | undefined, zero = ""): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return zero;
  if (value <= 0) return zero;
  if (value >= 10_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

function percent(value: number): string {
  return `${(value * 100).toFixed(0)}%`;
}

function stepSearchText(step: TrajectoryStep): string {
  return [
    step.label,
    step.preview,
    step.type,
    step.model,
    ...step.tool_calls.flatMap((call) => [
      call.name,
      call.label,
      call.args_preview,
      call.result_preview,
    ]),
  ]
    .join(" ")
    .toLowerCase();
}

function sameProjectPath(left: string | null, right: string | null): boolean {
  if (!left || !right) return false;
  const normalize = (value: string): string =>
    value.replaceAll("\\", "/").replace(/\/+$/, "");
  return normalize(left) === normalize(right);
}

interface RenderState {
  collapsedTurns: Set<string>;
  collapsedCalls: Set<string>;
  collapsedSubcalls: Set<string>;
  selectedStep: number | null;
  query: string;
  loading: boolean;
  error: string;
  actualDuration: boolean;
  actualTime: boolean;
  inspectorTab: InspectorTab;
}

interface TimeRange {
  start: number;
  end: number;
}

const MINIMUM_DRAG_PX = 3;
const EDGE_PAN_ZONE_FRACTION = 0.08;
const EDGE_PAN_STEP_FRACTION = 0.025;
const MAXIMUM_EDGE_PAN_PX = 32;

function timelineModeOf(state: RenderState): TimelineMode {
  if (state.actualDuration) return state.actualTime ? "actual" : "duration";
  return state.actualTime ? "time" : "sequence";
}

function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function orderedRange(left: number, right: number): TimeRange {
  return left <= right ? { start: left, end: right } : { start: right, end: left };
}

function centeredRange(
  center: number,
  width: number,
  minimum: number,
  maximum: number,
): TimeRange {
  const clampedWidth = Math.min(maximum - minimum, Math.max(0, width));
  const start = Math.min(
    Math.max(center - clampedWidth / 2, minimum),
    maximum - clampedWidth,
  );
  return { start, end: start + clampedWidth };
}

export class TrajectoryView {
  private readonly root: HTMLElement;
  private source: TelemetrySource | null;
  private projectRoot: string | null;
  private conversationId: string | null;
  private payload: TrajectoryPayload = emptyTrajectoryPayload();
  private detail: TrajectoryStepDetail | null = null;
  private executor: TrajectoryExecutorDetail | null = null;
  private selectedExecutor: string | null = null;
  private state: RenderState = {
    collapsedTurns: new Set(),
    collapsedCalls: new Set(),
    collapsedSubcalls: new Set(),
    selectedStep: null,
    query: "",
    loading: false,
    error: "",
    // DSH ships equal-width by default; recorded duration is opt-in. A single
    // long span (a 10-minute stream timeout, say) otherwise owns most of the
    // axis and crushes every fast event into its two ends.
    actualDuration: false,
    actualTime: false,
    inspectorTab: "overview",
  };
  /** Zoomed timeline window in the active projection's domain; null = whole axis. */
  private viewport: TimeRange | null = null;
  /** Timeline drag selection in the same domain, used to dim the ledger. */
  private timelineRange: TimeRange | null = null;
  private dragAnchor: { pointerId: number; clientX: number; time: number } | null = null;
  private panAnchor: { pointerId: number; clientX: number; start: number } | null = null;
  private draftRange: TimeRange | null = null;
  private requestSeq = 0;
  private inflight = false;
  private inflightRoot: string | null = null;
  private disposed = false;
  private searchTimer: number | undefined;
  private readonly onKeyDown = (event: KeyboardEvent): void => this.handleKeyDown(event);
  private readonly unsubscribeLanguage: () => void;
  private static readonly STORAGE_KEY = "brawn:trajectory:v2";

  constructor(root: HTMLElement, options: TrajectoryViewOptions) {
    this.root = root;
    this.source = options.source;
    this.projectRoot = options.projectRoot;
    this.conversationId = options.conversationId ?? null;
    this.root.classList.add("tj");
    this.root.addEventListener("keydown", this.onKeyDown);
    // A live language switch must repaint the already-mounted ledger.
    this.unsubscribeLanguage = onLanguageChange(() => {
      if (this.disposed) return;
      this.renderAll();
      this.syncToolbar();
      if (this.state.selectedStep !== null) {
        const step = this.findStep(this.state.selectedStep);
        if (step) this.renderInspector(step, this.detail, false);
      }
      if (this.selectedExecutor !== null) {
        const executor = this.payload.executors.find(
          (entry) => entry.job_id === this.selectedExecutor,
        );
        if (executor) this.renderInspectorExecutor(executor, this.executor, false);
      }
    });
    const cached = TrajectoryView.readCache(
      options.projectRoot,
      options.conversationId ?? null,
    );
    if (cached) {
      this.payload = cached;
    }
    this.renderShell();
    void this.refresh();
  }

  private static readCache(
    projectRoot: string | null,
    conversationId: string | null,
  ): TrajectoryPayload | null {
    // Without an active conversation the panel is unbound: a cached payload
    // belongs to whatever chat was visible last and must not be painted onto a
    // different window/session before the scoped response.
    if (!conversationId) return null;
    try {
      const raw = window.localStorage?.getItem(TrajectoryView.STORAGE_KEY);
      if (!raw) return null;
      const parsed = normalizeTrajectoryPayload(JSON.parse(raw));
      if (!parsed.conversation_id) return null;
      if (parsed.conversation_id !== conversationId) return null;
      if (
        projectRoot &&
        projectRoot !== "__all__" &&
        !sameProjectPath(parsed.project_root, projectRoot)
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private writeCache(): void {
    try {
      const { conversations: _conversations, executors: _executors, turns, ...rest } =
        this.payload;
      window.localStorage?.setItem(
        TrajectoryView.STORAGE_KEY,
        JSON.stringify({ ...rest, turns: turns.slice(-80) }),
      );
    } catch {
      /* quota or sandboxed storage */
    }
  }

  private renderShell(): void {
    this.root.innerHTML = `
      <div class="tj-toolbar" role="toolbar" aria-label="${escapeHtml(t("trajectory.toolbar"))}">
        <div class="tj-toolbar-group">
          <button type="button" class="tj-tool" data-tj-duration aria-pressed="false" title="${escapeHtml(t("trajectory.durationTitle"))}">◷ ${escapeHtml(t("trajectory.mode.sequence"))}</button>
          <button type="button" class="tj-tool" data-tj-actual-time aria-pressed="false" title="${escapeHtml(t("trajectory.actualTimeTitle"))}">↔ ${escapeHtml(t("trajectory.actualTime"))}</button>
          <button type="button" class="tj-tool" data-tj-toggle-turns aria-pressed="false" title="${escapeHtml(t("trajectory.toggleTurnsTitle"))}">⊟ ${escapeHtml(t("trajectory.toggleTurns"))}</button>
          <button type="button" class="tj-tool" data-tj-zoom-out title="${escapeHtml(t("trajectory.zoomOut"))}">−</button>
          <button type="button" class="tj-tool" data-tj-zoom-in title="${escapeHtml(t("trajectory.zoomIn"))}">＋</button>
          <button type="button" class="tj-tool" data-tj-zoom-reset title="${escapeHtml(t("trajectory.zoomReset"))}">⤢</button>
          <button type="button" class="tj-tool" data-tj-toggle-calls aria-pressed="false" title="${escapeHtml(t("trajectory.toggleCallsTitle"))}">⊟ ${escapeHtml(t("trajectory.toggleCalls"))}</button>
          <button type="button" class="tj-tool" data-tj-toggle-subcalls aria-pressed="false" title="${escapeHtml(t("trajectory.toggleSubcallsTitle"))}">⊟ ${escapeHtml(t("trajectory.toggleSubcalls"))}</button>
        </div>
        <span class="tj-toolbar-spacer"></span>
        <label class="tj-search">
          <span aria-hidden="true">⌕</span>
          <input type="search" data-tj-search placeholder="${escapeHtml(t("trajectory.search"))}" aria-label="${escapeHtml(t("trajectory.search"))}" />
        </label>
      </div>
      <section class="tj-timeline" data-tj-timeline aria-label="${escapeHtml(t("trajectory.timelineOverview"))}"></section>
      <div class="tj-ledger" data-tj-ledger></div>
      <aside class="tj-inspector" data-tj-inspector hidden aria-label="${escapeHtml(t("trajectory.eventDetail"))}"></aside>
      <div class="tj-status" data-tj-status role="status"></div>
    `;
    this.renderFromCache();
    this.root.querySelector<HTMLElement>("[data-tj-duration]")?.addEventListener("click", () => {
      this.state.actualDuration = !this.state.actualDuration;
      this.resetTimelineWindow();
      this.renderTimeline();
      this.syncToolbar();
    });
    this.root.querySelector<HTMLElement>("[data-tj-actual-time]")?.addEventListener("click", () => {
      this.state.actualTime = !this.state.actualTime;
      this.resetTimelineWindow();
      this.renderTimeline();
      this.syncToolbar();
    });
    this.root.querySelector<HTMLElement>("[data-tj-toggle-turns]")?.addEventListener("click", () => {
      if (this.state.collapsedTurns.size > 0) this.state.collapsedTurns.clear();
      else for (const turn of this.payload.turns) this.state.collapsedTurns.add(turn.id);
      this.renderLedger();
      this.syncToolbar();
    });
    this.root.querySelector<HTMLElement>("[data-tj-zoom-in]")?.addEventListener("click", () =>
      this.zoomTimeline(1 / 1.6),
    );
    this.root.querySelector<HTMLElement>("[data-tj-zoom-out]")?.addEventListener("click", () =>
      this.zoomTimeline(1.6),
    );
    this.root.querySelector<HTMLElement>("[data-tj-zoom-reset]")?.addEventListener("click", () => {
      this.resetTimelineWindow();
      this.renderTimeline();
      this.renderLedger();
    });
    this.root.querySelector<HTMLElement>("[data-tj-toggle-calls]")?.addEventListener("click", () => {
      const ids = this.payload.turns.flatMap((turn) =>
        turn.steps
          .filter((step) => step.kind === "assistant" && step.tool_calls.length > 0)
          .map((step) => String(step.step_index)),
      );
      if (this.state.collapsedCalls.size > 0) this.state.collapsedCalls.clear();
      else for (const id of ids) this.state.collapsedCalls.add(id);
      this.renderLedger();
      this.syncToolbar();
    });
    this.root.querySelector<HTMLElement>("[data-tj-toggle-subcalls]")?.addEventListener("click", () => {
      const ids = this.payload.turns.flatMap((turn) =>
        turn.steps
          .filter((step) => step.kind === "subtool" && step.parent_step_index !== null)
          .map((step) => String(step.parent_step_index)),
      );
      if (this.state.collapsedSubcalls.size > 0) this.state.collapsedSubcalls.clear();
      else for (const id of ids) this.state.collapsedSubcalls.add(id);
      this.renderLedger();
      this.syncToolbar();
    });
    const search = this.root.querySelector<HTMLInputElement>("[data-tj-search]");
    search?.addEventListener("input", () => {
      if (this.searchTimer !== undefined) window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => {
        this.state.query = search.value.trim().toLowerCase();
        this.renderLedger();
      }, SEARCH_THROTTLE_MS);
    });
    const ledger = this.root.querySelector<HTMLElement>("[data-tj-ledger]");
    ledger?.addEventListener("scroll", () => {
      const older = ledger.querySelector<HTMLElement>("[data-tj-older]");
      if (older && ledger.scrollTop < 24 && !this.state.loading) {
        void this.refresh({ older: true });
      }
    });
  }

  /**
   * Paint the last payload written for this project before the first network
   * round-trip lands. Transcripts are append-only, so a stale frame is strictly
   * better than an empty tab; `refresh()` replaces it as soon as data arrives.
   */
  private renderFromCache(): void {
    if (!this.payload.conversation_id) return;
    this.renderTimeline();
    this.renderLedger();
    this.syncToolbar();
    this.setStatus(t("trajectory.showingCache"));
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (
      event.key === "Escape" &&
      (this.state.selectedStep !== null || this.selectedExecutor !== null)
    ) {
      this.closeInspector();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
      const search = this.root.querySelector<HTMLInputElement>("[data-tj-search]");
      if (search) {
        event.preventDefault();
        search.focus();
        search.select();
      }
    }
  }

  private setStatus(text: string): void {
    const element = this.root.querySelector<HTMLElement>("[data-tj-status]");
    if (element) element.textContent = text;
  }

  private async call(args: Record<string, unknown>): Promise<unknown> {
    if (!this.source?.available) throw new Error(t("trajectory.noHostChannel"));
    const request = args as unknown as TelemetryRequest;
    if (request.action === "step_detail") return this.source.trajectoryStep(request);
    if (request.action === "executor_detail") return this.source.trajectoryExecutor(request);
    return this.source.trajectory(request);
  }

  async refresh(options: { older?: boolean } = {}): Promise<void> {
    if (this.disposed || !this.source?.available) {
      this.setStatus(t("trajectory.hostNoChannel"));
      return;
    }
    // A tab is constructed with a project root and also receives the host app
    // and a "tab became visible" refresh in the same update. Letting each of
    // those start a request made the later one cancel the earlier, which left
    // the first visit blank. Coalesce them: any refresh while one is in flight
    // is already covered by that response.
    if (!options.older) {
      if (this.inflight) return;
      this.inflight = true;
    }
    const targetRoot = this.projectRoot;
    const requestId = ++this.requestSeq;
    if (!options.older) this.inflightRoot = targetRoot;
    this.state.loading = true;
    this.setStatus(
      options.older ? t("trajectory.loadingOlder") : t("trajectory.loading"),
    );
    try {
      const args: Record<string, unknown> = {
        action: "refresh",
        limit: TRAJECTORY_DEFAULT_LIMIT,
      };
      // Track the cockpit's own active conversation. Never reuse the previous
      // payload's id: after a window-triggered switch it would keep showing the
      // stale (possibly other-window) chat.
      if (this.conversationId) {
        args.conversation_id = this.conversationId;
        if (targetRoot) args.project_root = targetRoot;
      }
      if (options.older) {
        const first = this.payload.turns.find((turn) => turn.steps.length > 0)?.steps[0];
        if (!first) return;
        args.before_step = first.step_index;
      }
      const raw = await this.call(args);
      if (requestId !== this.requestSeq || this.disposed) return;
      const next = normalizeTrajectoryPayload(raw);
      if (options.older) {
        next.turns = TrajectoryView.mergeTurns(next.turns, this.payload.turns);
        next.returned_steps = next.returned_steps + this.payload.returned_steps;
        next.truncated = next.returned_steps < next.total_steps;
      }
      this.payload = next;
      this.state.error = "";
      this.writeCache();
      this.renderAll();
      this.setStatus("");
    } catch (error) {
      if (requestId !== this.requestSeq || this.disposed) return;
      this.state.error = error instanceof Error ? error.message : String(error);
      this.setStatus(this.state.error);
      this.renderAll();
    } finally {
      if (!options.older) this.inflight = false;
      if (requestId === this.requestSeq) {
        this.state.loading = false;
        this.renderLedger();
      }
      // A project switch during the request invalidates what just landed.
      if (!options.older && !this.disposed && this.projectRoot !== this.inflightRoot) {
        void this.refresh();
      }
    }
  }

  /** Older pages arrive with their own turn ids; fold steps by step_index. */
  private static mergeTurns(
    older: TrajectoryTurn[],
    newer: TrajectoryTurn[],
  ): TrajectoryTurn[] {
    const byId = new Map<string, TrajectoryTurn>();
    for (const turn of [...older, ...newer]) {
      const existing = byId.get(turn.id);
      if (!existing) {
        byId.set(turn.id, { ...turn, steps: [...turn.steps] });
        continue;
      }
      const seen = new Set(existing.steps.map((step) => step.step_index));
      for (const step of turn.steps) {
        if (!seen.has(step.step_index)) existing.steps.push(step);
      }
    }
    return [...byId.values()]
      .map((turn) => ({
        ...turn,
        steps: [...turn.steps].sort((left, right) => left.step_index - right.step_index),
      }))
      .sort((left, right) => {
        const leftFirst = left.steps[0]?.step_index ?? Number.MAX_SAFE_INTEGER;
        const rightFirst = right.steps[0]?.step_index ?? Number.MAX_SAFE_INTEGER;
        return leftFirst - rightFirst;
      });
  }

  private async openInspector(step: TrajectoryStep): Promise<void> {
    if (!this.payload.conversation_id) return;
    this.state.selectedStep = step.step_index;
    this.state.inspectorTab = "overview";
    this.detail = null;
    this.renderLedger();
    this.renderInspector(step, null, true);
    try {
      const raw = await this.call({
        action: "step_detail",
        conversation_id: this.payload.conversation_id,
        step_index: step.step_index,
      });
      if (this.disposed || this.state.selectedStep !== step.step_index) return;
      this.detail = normalizeTrajectoryStepDetail(raw);
      this.renderInspector(step, this.detail, false);
    } catch (error) {
      if (this.disposed || this.state.selectedStep !== step.step_index) return;
      const panel = this.root.querySelector<HTMLElement>("[data-tj-inspector]");
      if (panel) {
        panel.innerHTML = `<div class="tj-inspector-head"><span class="tj-inspector-title">${escapeHtml(t("trajectory.eventDetail"))}</span><button type="button" class="tj-icon-btn" data-tj-close aria-label="${escapeHtml(t("trajectory.closeDetail"))}">×</button></div><div class="tj-empty">${escapeHtml(
          error instanceof Error ? error.message : String(error),
        )}</div>`;
        panel
          .querySelector<HTMLElement>("[data-tj-close]")
          ?.addEventListener("click", () => this.closeInspector());
      }
    }
  }

  private async openExecutor(executor: TrajectoryExecutor): Promise<void> {
    this.selectedExecutor = executor.job_id;
    this.state.selectedStep = null;
    this.detail = null;
    this.executor = null;
    this.renderInspectorExecutor(executor, null, true);
    try {
      const raw = await this.call({
        action: "executor_detail",
        job_id: executor.job_id,
      });
      if (this.disposed || this.selectedExecutor !== executor.job_id) return;
      this.executor = normalizeTrajectoryExecutorDetail(raw);
      this.renderInspectorExecutor(executor, this.executor, false);
    } catch (error) {
      this.renderInspectorExecutor(executor, null, false);
      this.setStatus(error instanceof Error ? error.message : String(error));
    }
  }

  private closeInspector(): void {
    this.resetInspector();
    this.renderLedger();
  }

  private resetInspector(): void {
    this.state.selectedStep = null;
    this.selectedExecutor = null;
    this.detail = null;
    this.executor = null;
    const panel = this.root.querySelector<HTMLElement>("[data-tj-inspector]");
    if (panel) {
      panel.hidden = true;
      panel.replaceChildren();
    }
    this.root.classList.remove("is-inspecting");
  }

  private visibleTurns(): TrajectoryTurn[] {
    const query = this.state.query;
    return this.payload.turns
      .map((turn) => ({
        ...turn,
        steps: query
          ? turn.steps.filter((step) => stepSearchText(step).includes(query))
          : turn.steps,
      }))
      .filter((turn) => turn.steps.length > 0);
  }

  /** Record indexes matching the current timeline drag, or null without one. */
  private timelineFocusIndexes(): Set<number> | null {
    if (this.timelineRange === null) return null;
    return new Set(
      trajectoryTimelineFocusIndexes(
        this.payload.turns,
        this.timelineRange,
        timelineModeOf(this.state),
      ),
    );
  }

  /** A projection change invalidates both the zoom window and the selection. */
  private resetTimelineWindow(): void {
    this.viewport = null;
    this.timelineRange = null;
    this.draftRange = null;
    this.dragAnchor = null;
    this.panAnchor = null;
  }

  /**
   * Zoom the overview around its current center. `factor < 1` zooms in.
   * Returns false when the timeline has nothing to zoom.
   */
  private zoomTimeline(factor: number): boolean {
    const mode = timelineModeOf(this.state);
    const model = deriveTrajectoryTimeline(this.payload.turns, mode, this.payload.executors);
    if (!model || model.spans.length === 0) return false;
    const full = Math.max(1, model.end - model.start);
    const minimum = Math.min(
      full,
      Math.max(mode === "sequence" ? 4 : 20, full / model.spans.length),
    );
    const duration = this.viewport === null
      ? full
      : Math.min(full, Math.max(1, this.viewport.end - this.viewport.start));
    const start = this.viewport === null
      ? model.start
      : Math.min(Math.max(this.viewport.start, model.start), model.end - duration);
    const nextDuration = Math.min(full, Math.max(minimum, duration * factor));
    if (nextDuration >= full * 0.999) {
      this.viewport = null;
    } else {
      // Anchoring on the geometric centre can land inside one outlier span (a
      // 10-minute timeout renders as a full-width bar). Anchor on the median
      // record instead, so zooming in still reveals where the events are.
      const center = this.medianSpanTime(model.spans) ?? start + duration / 2;
      const nextStart = Math.min(
        Math.max(center - nextDuration / 2, model.start),
        model.end - nextDuration,
      );
      this.viewport = { start: nextStart, end: nextStart + nextDuration };
    }
    this.renderTimeline();
    this.renderLedger();
    return true;
  }

  /** Middle record start; keeps a zoom step over the busiest half of the axis. */
  private medianSpanTime(spans: readonly TimelineSpan[]): number | null {
    if (spans.length === 0) return null;
    const starts = spans.map((span) => span.start).sort((a, b) => a - b);
    return starts[Math.floor(starts.length / 2)] ?? null;
  }

  private renderAll(): void {
    this.renderTimeline();
    this.renderLedger();
    this.syncToolbar();
  }

  private syncToolbar(): void {
    const duration = this.root.querySelector<HTMLElement>("[data-tj-duration]");
    if (duration) {
      duration.setAttribute("aria-pressed", String(this.state.actualDuration));
      duration.textContent = this.state.actualDuration
        ? `◷ ${t("trajectory.duration")}`
        : `◷ ${t("trajectory.mode.sequence")}`;
      duration.setAttribute(
        "title",
        this.state.actualDuration
          ? t("trajectory.sequenceTitle")
          : t("trajectory.durationTitle"),
      );
    }
    const actualTime = this.root.querySelector<HTMLElement>("[data-tj-actual-time]");
    if (actualTime) {
      actualTime.setAttribute("aria-pressed", String(this.state.actualTime));
      actualTime.setAttribute("title", t("trajectory.actualTimeTitle"));
    }
    const turnsBtn = this.root.querySelector<HTMLElement>("[data-tj-toggle-turns]");
    if (turnsBtn) {
      turnsBtn.setAttribute("aria-pressed", String(this.state.collapsedTurns.size > 0));
    }
    const hasCalls = this.payload.turns.some((turn) =>
      turn.steps.some((step) => step.kind === "assistant" && step.tool_calls.length > 0),
    );
    const hasSubcalls = this.payload.turns.some((turn) =>
      turn.steps.some((step) => step.kind === "subtool"),
    );
    const calls = this.root.querySelector<HTMLElement>("[data-tj-toggle-calls]");
    const subcalls = this.root.querySelector<HTMLElement>("[data-tj-toggle-subcalls]");
    if (calls) {
      calls.hidden = !hasCalls;
      calls.setAttribute("aria-pressed", String(this.state.collapsedCalls.size > 0));
    }
    if (subcalls) {
      subcalls.hidden = !hasSubcalls;
      subcalls.setAttribute("aria-pressed", String(this.state.collapsedSubcalls.size > 0));
    }
  }

  /**
   * Timeline overview, projected the same way DSH does it: `duration` keeps
   * recorded block widths and removes idle gaps, `time`/`actual` collapse each
   * record to a zero-width point, and only `actual` keeps the complete
   * wall-clock axis. Without idle compression, long thinking pauses push every
   * operation into two tight clusters at the edges of the axis.
   */
  private renderTimeline(): void {
    const host = this.root.querySelector<HTMLElement>("[data-tj-timeline]");
    if (!host) return;
    const mode = timelineModeOf(this.state);
    const model = deriveTrajectoryTimeline(this.payload.turns, mode, this.payload.executors);
    if (!model || model.spans.length === 0) {
      this.viewport = null;
      this.timelineRange = null;
      host.innerHTML = `<div class="tj-timeline-empty">${
        mode === "sequence" ? t("trajectory.emptyEvents") : t("trajectory.emptyTiming")
      }</div>`;
      return;
    }
    const full = Math.max(1, model.end - model.start);
    if (
      this.viewport !== null &&
      (this.viewport.end <= model.start ||
        this.viewport.start >= model.end ||
        this.viewport.end - this.viewport.start >= full)
    ) {
      this.viewport = null;
    }
    // A single long record (a 10-minute stream timeout, say) would own most of
    // a duration axis and squeeze every fast event into its two ends, so the
    // window is zoomable. Build the shell once, then move spans in place: a
    // full innerHTML rebuild would drop the wheel/pointer listeners mid-gesture.
    const domain = this.viewportDomain(model, full);
    const pointWidth = mode === "time";
    host.innerHTML = `
      <div class="tj-timeline-head">
        <span>${escapeHtml(t("trajectory.timeline"))}</span>
        <span data-tj-timeline-summary></span>
      </div>
      <div class="tj-timeline-plot" role="img" aria-label="${escapeHtml(t("trajectory.eventTimeline"))}" data-tj-timeline-mode="${mode}"${
        pointWidth ? ' data-points="true"' : ""
      }>
        <span class="tj-timeline-lane-label">${escapeHtml(t("trajectory.input"))}</span>
        <span class="tj-timeline-lane-label">${escapeHtml(t("trajectory.model"))}</span>
        <span class="tj-timeline-lane-label is-tool">${escapeHtml(t("trajectory.toolLane"))}</span>
        <span class="tj-timeline-lane-label is-sub">${escapeHtml(t("trajectory.subLane"))}</span>
        <div class="tj-timeline-track" tabindex="0" title="${escapeHtml(t("trajectory.trackTitle"))}">
          <span class="tj-timeline-spans"></span>
        </div>
      </div>`;
    this.paintTimelineGeometry(model, mode, full, domain);
    this.bindTimeline(model, mode, full);
  }

  /** Resolve the visible window, clamped to the current projection. */
  private viewportDomain(
    model: { start: number; end: number },
    full: number,
  ): { start: number; duration: number; zoomed: boolean } {
    if (this.viewport === null) {
      return { start: model.start, duration: full, zoomed: false };
    }
    const duration = Math.min(
      full,
      Math.max(1, this.viewport.end - this.viewport.start),
    );
    const start = Math.min(
      Math.max(this.viewport.start, model.start),
      model.end - duration,
    );
    return { start, duration, zoomed: true };
  }

  /** Re-position spans/boundaries for the current window without rebuilding DOM. */
  private paintTimelineGeometry(
    model: ReturnType<typeof deriveTrajectoryTimeline> & {},
    mode: TimelineMode,
    full: number,
    domain: { start: number; duration: number; zoomed: boolean },
  ): void {
    const host = this.root.querySelector<HTMLElement>("[data-tj-timeline]");
    if (!host) return;
    const summary = host.querySelector<HTMLElement>("[data-tj-timeline-summary]");
    if (summary) {
      summary.textContent = `${timelineModeLabel(mode)} · ${t("trajectory.eventsCount", {
        n: model.spans.length,
      })}${
        mode === "sequence" ? "" : ` · ${timelineDuration(model.end - model.start)}`
      }${
        domain.zoomed
          ? mode === "sequence"
            ? ` · ${t("trajectory.zoomed")}`
            : ` · ${t("trajectory.zoomedBy", { duration: timelineDuration(domain.duration) })}`
          : ""
      }`;
    }
    const container = host.querySelector<HTMLElement>(".tj-timeline-spans");
    if (!container) return;
    const projectLeft = (time: number): number =>
      ((time - domain.start) / domain.duration) * 100;
    const projectWidth = (duration: number): number =>
      (duration / domain.duration) * 100;
    const visible = model.spans.filter(
      (span) =>
        span.start <= domain.start + domain.duration &&
        span.end >= domain.start,
    );
    const existing = new Map<string, HTMLElement>();
    for (const element of container.querySelectorAll<HTMLElement>("[data-tj-span-index]")) {
      const index = element.dataset.tjSpanIndex;
      if (index !== undefined) existing.set(index, element);
    }
    const keep = new Set<number>();
    for (const span of visible) {
      keep.add(span.index);
      let element = existing.get(String(span.index));
      if (!element) {
        element = document.createElement("span");
        element.className = `tj-span is-${span.kind}`;
        element.dataset.tjSpanIndex = String(span.index);
        element.title = timelineTitle(span, mode);
        container.append(element);
      }
      element.style.left = `${projectLeft(span.start).toFixed(4)}%`;
      element.style.width = `${projectWidth(span.end - span.start).toFixed(4)}%`;
      element.style.setProperty("--tj-lane", String(span.lane));
    }
    for (const [index, element] of existing) {
      if (!keep.has(Number(index))) element.remove();
    }
    const boundaryContainer = container;
    for (const element of boundaryContainer.querySelectorAll("[data-tj-turn]")) {
      element.remove();
    }
    for (const boundary of model.turnBoundaries) {
      if (
        boundary.time <= domain.start ||
        boundary.time >= domain.start + domain.duration
      ) {
        continue;
      }
      const element = document.createElement("span");
      element.className = "tj-timeline-turn";
      element.dataset.turn = String(boundary.turn);
      element.style.left = `${projectLeft(boundary.time).toFixed(4)}%`;
      boundaryContainer.append(element);
    }
    const track = host.querySelector<HTMLElement>(".tj-timeline-track");
    if (track) {
      track.dataset.tjViewStart = String(domain.start);
      track.dataset.tjViewDuration = String(domain.duration);
      track.dataset.tjFull = String(full);
    }
    this.paintSelection();
  }

  /**
   * Wheel zooms around the cursor, right-drag pans a zoomed window, and
   * left-drag selects an interval that dims the ledger to matching records.
   * The timeline layout keeps an outlier from pinning every other event to the
   * edges of the axis.
   *
   * Every handler reads the live window from `viewportDomain()` instead of a
   * captured value, and repaints geometry in place: re-rendering the timeline
   * mid-gesture would drop the listeners feeding the gesture.
   */
  private bindTimeline(
    model: ReturnType<typeof deriveTrajectoryTimeline> & {},
    mode: TimelineMode,
    fullDuration: number,
  ): void {
    const track = this.root.querySelector<HTMLElement>(".tj-timeline-track");
    if (!track) return;
    const live = (): {
      start: number;
      duration: number;
      zoomed: boolean;
    } => this.viewportDomain(model, fullDuration);
    const fractionAt = (clientX: number): number => {
      const rect = track.getBoundingClientRect();
      return clampFraction((clientX - rect.left) / Math.max(1, rect.width));
    };
    const minimumDuration = Math.min(
      fullDuration,
      Math.max(mode === "sequence" ? 4 : 20, fullDuration / model.spans.length),
    );
    const repaint = (): void => {
      this.paintTimelineGeometry(model, mode, fullDuration, live());
    };
    const repaintAndLedger = (): void => {
      repaint();
      this.renderLedger();
    };

    track.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        const domain = live();
        const anchor = fractionAt(event.clientX);
        const nextDuration = Math.min(
          fullDuration,
          Math.max(minimumDuration, domain.duration * Math.exp(event.deltaY * 0.0015)),
        );
        if (nextDuration >= fullDuration * 0.999) {
          this.viewport = null;
          repaintAndLedger();
          return;
        }
        const anchorTime = domain.start + anchor * domain.duration;
        const nextStart = Math.min(
          Math.max(anchorTime - anchor * nextDuration, model.start),
          model.end - nextDuration,
        );
        this.viewport = { start: nextStart, end: nextStart + nextDuration };
        repaintAndLedger();
      },
      { passive: false },
    );

    const rangeAt = (event: PointerEvent, anchorTime: number): TimeRange => {
      const domain = live();
      const pointTime = domain.start + fractionAt(event.clientX) * domain.duration;
      return orderedRange(anchorTime, pointTime);
    };

    track.addEventListener("pointerdown", (event) => {
      const domain = live();
      if (event.button === 2) {
        if (!domain.zoomed) return;
        this.panAnchor = {
          pointerId: event.pointerId,
          clientX: event.clientX,
          start: domain.start,
        };
        track.setPointerCapture?.(event.pointerId);
        track.dataset.panning = "true";
        return;
      }
      if (event.button !== 0) return;
      const anchorTime = domain.start + fractionAt(event.clientX) * domain.duration;
      this.dragAnchor = { pointerId: event.pointerId, clientX: event.clientX, time: anchorTime };
      this.draftRange = { start: anchorTime, end: anchorTime };
      track.setPointerCapture?.(event.pointerId);
    });

    track.addEventListener("pointermove", (event) => {
      const domain = live();
      const pan = this.panAnchor;
      if (pan && pan.pointerId === event.pointerId) {
        const rect = track.getBoundingClientRect();
        const delta = (event.clientX - pan.clientX) / Math.max(1, rect.width);
        const start = Math.min(
          Math.max(pan.start - delta * domain.duration, model.start),
          model.end - domain.duration,
        );
        this.viewport = { start, end: start + domain.duration };
        repaint();
        return;
      }
      const drag = this.dragAnchor;
      if (!drag || drag.pointerId !== event.pointerId) return;
      let nextStart = domain.start;
      const rect = track.getBoundingClientRect();
      if (domain.zoomed) {
        const localX = event.clientX - rect.left;
        const edge = Math.min(
          MAXIMUM_EDGE_PAN_PX,
          Math.max(1, rect.width * EDGE_PAN_ZONE_FRACTION),
        );
        const direction = localX < edge ? -1 : localX > rect.width - edge ? 1 : 0;
        if (direction !== 0) {
          const distance = direction < 0 ? edge - localX : localX - (rect.width - edge);
          const strength = clampFraction(distance / edge);
          const desired = domain.start
            + direction * domain.duration * EDGE_PAN_STEP_FRACTION * Math.max(0.2, strength);
          nextStart = Math.min(
            Math.max(desired, model.start),
            model.end - domain.duration,
          );
          if (nextStart !== domain.start) {
            this.viewport = { start: nextStart, end: nextStart + domain.duration };
            repaint();
          }
        }
      }
      const pointTime = nextStart + fractionAt(event.clientX) * domain.duration;
      this.draftRange = orderedRange(drag.time, pointTime);
      this.paintSelection();
    });

    const finish = (event: PointerEvent): void => {
      const pan = this.panAnchor;
      if (pan && pan.pointerId === event.pointerId) {
        this.panAnchor = null;
        delete track.dataset.panning;
        if (Math.abs(event.clientX - pan.clientX) < MINIMUM_DRAG_PX) {
          this.timelineRange = null;
          repaintAndLedger();
        }
        return;
      }
      const drag = this.dragAnchor;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const selected = rangeAt(event, drag.time);
      const clicked = Math.abs(event.clientX - drag.clientX) < MINIMUM_DRAG_PX;
      this.dragAnchor = null;
      this.draftRange = null;
      if (clicked) {
        const target = event.target instanceof HTMLElement
          ? event.target.closest<HTMLElement>("[data-tj-span-index]")
          : null;
        const spanIndex = Number(target?.dataset.tjSpanIndex);
        if (Number.isFinite(spanIndex)) {
          const span = model.spans.find((entry) => entry.index === spanIndex);
          if (span) {
            this.timelineRange = null;
            if (span.executorJobId) {
              const executor = this.payload.executors.find(
                (entry) => entry.job_id === span.executorJobId,
              );
              if (executor) void this.openExecutor(executor);
            } else {
              void this.openInspectorByIndex(span.index);
            }
            return;
          }
        }
        this.timelineRange = null;
        this.paintSelection();
        this.focusNearest(selected.start);
        return;
      }
      this.timelineRange =
        selected.end - selected.start < minimumDuration
          ? centeredRange(
              (selected.start + selected.end) / 2,
              minimumDuration,
              model.start,
              model.end,
            )
          : selected;
      this.paintSelection();
      this.renderLedger();
      this.focusNearest(this.timelineRange.start);
    };
    track.addEventListener("pointerup", finish);
    track.addEventListener("pointercancel", () => {
      this.dragAnchor = null;
      this.panAnchor = null;
      this.draftRange = null;
      delete track.dataset.panning;
      this.paintSelection();
    });
    track.addEventListener("contextmenu", (event) => event.preventDefault());
    track.addEventListener("dblclick", (event) => {
      event.preventDefault();
      this.viewport = null;
      this.timelineRange = null;
      repaintAndLedger();
    });
    track.addEventListener("keydown", (event) => {
      const reset = event.key === "Escape" || event.key === "0";
      if (reset && (this.viewport !== null || this.timelineRange !== null)) {
        event.preventDefault();
        this.viewport = null;
        this.timelineRange = null;
        repaintAndLedger();
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        this.zoomTimeline(1 / 1.6);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        this.zoomTimeline(1.6);
      }
    });
    this.paintSelection();
  }

  /** Overlay the drag/draft interval without re-rendering the whole timeline. */
  private paintSelection(): void {
    const track = this.root.querySelector<HTMLElement>(".tj-timeline-track");
    if (!track) return;
    track.querySelectorAll("[data-tj-selection]").forEach((element) => element.remove());
    const range = this.draftRange ?? this.timelineRange;
    const mode = timelineModeOf(this.state);
    const model = deriveTrajectoryTimeline(this.payload.turns, mode, this.payload.executors);
    if (!range || !model) return;
    const full = Math.max(1, model.end - model.start);
    const duration = this.viewport === null
      ? full
      : Math.min(full, Math.max(1, this.viewport.end - this.viewport.start));
    const start = this.viewport === null
      ? model.start
      : Math.min(Math.max(this.viewport.start, model.start), model.end - duration);
    const left = ((range.start - start) / duration) * 100;
    const width = ((range.end - range.start) / duration) * 100;
    const overlay = document.createElement("span");
    overlay.dataset.tjSelection = "";
    overlay.className = "tj-timeline-selection";
    overlay.dataset.dragging = this.draftRange === null ? "false" : "true";
    overlay.style.left = `${left.toFixed(4)}%`;
    overlay.style.width = `${width.toFixed(4)}%`;
    track.append(overlay);
  }

  private focusNearest(time: number): void {
    const mode = timelineModeOf(this.state);
    const model = deriveTrajectoryTimeline(this.payload.turns, mode, this.payload.executors);
    if (!model || model.spans.length === 0) return;
    let nearest = model.spans[0];
    let distance = Number.POSITIVE_INFINITY;
    for (const span of model.spans) {
      const spanDistance = time < span.start
        ? span.start - time
        : time > span.end ? time - span.end : 0;
      if (spanDistance < distance) {
        distance = spanDistance;
        nearest = span;
      }
    }
    const row = this.root.querySelector<HTMLElement>(
      `[data-tj-step="${nearest.index}"]`,
    );
    row?.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }

  private async openInspectorByIndex(index: number): Promise<void> {
    const step = this.findStep(index);
    if (step) await this.openInspector(step);
  }

  private renderLedger(): void {
    const ledger = this.root.querySelector<HTMLElement>("[data-tj-ledger]");
    if (!ledger) return;
    const entries = this.visibleTurns();
    if (entries.length === 0) {
      ledger.innerHTML = `<div class="tj-empty">${
        this.state.error
          ? escapeHtml(this.state.error)
          : this.payload.conversation_id
            ? t("trajectory.noMatch")
            : t("trajectory.noSession")
      }</div>`;
      return;
    }
    const focus = this.timelineFocusIndexes();
    const turns = entries
      .map((turn) => {
        const collapsed = this.state.collapsedTurns.has(turn.id);
        const rows = collapsed
          ? `<button type="button" class="tj-collapsed" data-tj-turn="${escapeHtml(
              turn.id,
            )}">${escapeHtml(t("trajectory.collapsedRows", { n: turn.steps.length }))} · ${escapeHtml(
              turn.label || t("trajectory.thisTurn"),
            )}</button>`
          : this.renderTurnRows(turn, focus);
        return `
          <section class="tj-turn" data-tj-turn-section="${escapeHtml(turn.id)}">
            <header class="tj-turn-head">
              <button type="button" class="tj-turn-title" data-tj-turn="${escapeHtml(
                turn.id,
              )}" aria-expanded="${!collapsed}">
                <span class="tj-caret${collapsed ? "" : " is-open"}">›</span>
                <span>${turn.kind === "between" ? escapeHtml(t("trajectory.betweenTurns")) : escapeHtml(t("trajectory.turnNumber", { n: turn.turn_number }))}</span>
                <span class="tj-turn-label">${escapeHtml(turn.label || "")}</span>
              </button>
              <span class="tj-turn-meta">${escapeHtml(
                t("trajectory.rowMeta", {
                  n: turn.steps.length,
                  context: compactTokens(turn.usage.total_prompt_tokens),
                  output: compactTokens(turn.usage.output_tokens),
                  duration: elapsed(turn.wall_ms),
                }),
              )}</span>
            </header>
            <div class="tj-turn-body">${rows}</div>
          </section>`;
      })
      .join("");
    const older = this.payload.truncated
      ? `<button type="button" class="tj-load-older" data-tj-older ${this.state.loading ? "disabled" : ""}>${
          this.state.loading ? t("trajectory.loadingShort") : t("trajectory.loadOlder")
        }</button>`
      : "";
    ledger.innerHTML = `${older}${turns}`;
    this.bindLedger(ledger);
  }

  private renderTurnRows(
    turn: TrajectoryTurn,
    focus: ReadonlySet<number> | null = null,
  ): string {
    const visibleSteps = new Set(turn.steps.map((step) => step.step_index));
    const visible = turn.steps.filter(
      (step) =>
        step.kind !== "subtool" ||
        step.parent_step_index === null ||
        !this.state.collapsedSubcalls.has(String(step.parent_step_index)),
    );
    const anchors = this.executorAnchors();
    const matched = anchors.byStep;
    const unmatched = [...(anchors.unmatchedByTurn.get(turn.id) ?? [])].sort(
      (left, right) => Date.parse(left.created_at) - Date.parse(right.created_at),
    );
    const parts: string[] = [];
    const takeBefore = (iso: string): string => {
      const at = Date.parse(iso);
      if (!Number.isFinite(at)) return "";
      let markup = "";
      while (
        unmatched.length > 0 &&
        Date.parse(unmatched[0]?.created_at ?? "") <= at
      ) {
        const executor = unmatched.shift();
        if (executor) markup += this.renderExecutorRow(executor);
      }
      return markup;
    };
    for (const step of visible) {
      parts.push(takeBefore(step.created_at));
      parts.push(this.renderRow(step, visibleSteps, focus));
      for (const executor of matched.get(step.step_index) ?? []) {
        parts.push(this.renderExecutorRow(executor));
      }
    }
    for (const executor of unmatched) parts.push(this.renderExecutorRow(executor));
    return parts.join("");
  }

  /**
   * Place each subagent under its dispatch/resume call when the job id appears
   * in that call, otherwise in the turn whose wall-clock window contains it.
   */
  private executorAnchors(): {
    byStep: Map<number, TrajectoryExecutor[]>;
    unmatchedByTurn: Map<string, TrajectoryExecutor[]>;
  } {
    const byStep = new Map<number, TrajectoryExecutor[]>();
    const unmatchedByTurn = new Map<string, TrajectoryExecutor[]>();
    const turns = this.payload.turns;
    for (const executor of this.payload.executors) {
      let matched = false;
      for (const turn of turns) {
        for (const step of turn.steps) {
          const dispatch = step.tool_calls.some((call) => {
            const name = `${call.name} ${call.label}`.toLowerCase();
            if (!name.includes("dispatch_task") && !name.includes("resume_task")) {
              return false;
            }
            return `${call.args_preview}\n${call.result_preview}`.includes(
              executor.job_id,
            );
          });
          if (!dispatch) continue;
          byStep.set(step.step_index, [
            ...(byStep.get(step.step_index) ?? []),
            executor,
          ]);
          matched = true;
          break;
        }
        if (matched) break;
      }
      if (matched) continue;
      const at = Date.parse(executor.created_at);
      let target = turns.find((turn) => {
        const start = Date.parse(turn.started_at);
        const end = Date.parse(turn.ended_at);
        return (
          Number.isFinite(at) &&
          Number.isFinite(start) &&
          Number.isFinite(end) &&
          at >= start &&
          at <= end
        );
      });
      if (!target && turns.length > 0) {
        target = [...turns].sort(
          (left, right) =>
            Math.abs(Date.parse(left.started_at) - at) -
            Math.abs(Date.parse(right.started_at) - at),
        )[0];
      }
      if (!target) continue;
      unmatchedByTurn.set(target.id, [
        ...(unmatchedByTurn.get(target.id) ?? []),
        executor,
      ]);
    }
    return { byStep, unmatchedByTurn };
  }

  private renderExecutorRow(executor: TrajectoryExecutor): string {
    const engine = executorBadge(executor.executor);
    const model = executor.model || t("trajectory.modelNotRecorded");
    return `<article class="tj-row tj-executor-row" data-tj-executor="${escapeHtml(
      executor.job_id,
    )}" data-kind="executor" tabindex="0" role="button" aria-label="${escapeHtml(
      `${engine} ${model} ${executor.status}`,
    )}">
      <span class="tj-row-time" title="${dateTimeOf(executor.created_at)}">${clockOf(
        executor.created_at,
      )}</span>
      <span class="tj-row-kind"><span class="tj-badge is-executor" title="${escapeHtml(
        engine,
      )}">↳</span><span class="tj-kind-label">${escapeHtml(engine)}</span></span>
      <span class="tj-row-main">
        <span class="tj-row-text"><span class="tj-engine-badge">${escapeHtml(
          engine,
        )}</span>${escapeHtml(executor.title)}</span>
        <span class="tj-executor-inline-meta">${escapeHtml(model)} · ${escapeHtml(
          executor.status,
        )} · ${escapeHtml(elapsed(executor.duration_ms))} · ${compactTokens(
          executor.total_tokens,
          "0",
        )} tok</span>
      </span>
      <span class="tj-row-metric">${compactTokens(executor.input_tokens, "0")}</span>
      <span class="tj-row-metric">${compactTokens(executor.output_tokens, "0")}</span>
      <span class="tj-row-metric">${compactTokens(executor.total_tokens, "0")}</span>
      <span class="tj-row-time-end">${elapsed(executor.duration_ms)}</span>
    </article>`;
  }

  private bindLedger(ledger: HTMLElement): void {
    ledger.querySelectorAll<HTMLElement>("[data-tj-turn]").forEach((element) => {
      element.addEventListener("click", () => {
        const id = element.dataset.tjTurn;
        if (!id) return;
        if (this.state.collapsedTurns.has(id)) this.state.collapsedTurns.delete(id);
        else this.state.collapsedTurns.add(id);
        this.renderLedger();
      });
    });
    ledger.querySelectorAll<HTMLElement>("[data-tj-step]").forEach((element) => {
      element.addEventListener("click", (event) => {
        const target = event.target as HTMLElement | null;
        if (target?.closest("[data-tj-call-toggle]") || target?.closest("[data-tj-executor]")) return;
        const index = Number(element.dataset.tjStep);
        const step = this.findStep(index);
        if (step) void this.openInspector(step);
      });
      element.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          const step = this.findStep(Number(element.dataset.tjStep));
          if (step) void this.openInspector(step);
        }
      });
    });
    ledger.querySelectorAll<HTMLElement>("[data-tj-call-toggle]").forEach((element) => {
      element.addEventListener("click", (event) => {
        event.stopPropagation();
        const index = element.dataset.tjCallToggle;
        if (!index) return;
        if (this.state.collapsedCalls.has(index)) this.state.collapsedCalls.delete(index);
        else this.state.collapsedCalls.add(index);
        this.renderLedger();
      });
    });
    ledger.querySelectorAll<HTMLElement>("[data-tj-executor]").forEach((element) => {
      element.addEventListener("click", (event) => {
        event.stopPropagation();
        const id = element.dataset.tjExecutor;
        const executor = this.payload.executors.find((entry) => entry.job_id === id);
        if (executor) void this.openExecutor(executor);
      });
      element.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        const id = element.dataset.tjExecutor;
        const executor = this.payload.executors.find((entry) => entry.job_id === id);
        if (executor) void this.openExecutor(executor);
      });
    });
    ledger.querySelector<HTMLElement>("[data-tj-older]")?.addEventListener("click", () => {
      void this.refresh({ older: true });
    });
    this.syncToolbar();
  }

  private findStep(index: number): TrajectoryStep | null {
    for (const turn of this.payload.turns) {
      for (const step of turn.steps) {
        if (step.step_index === index) return step;
      }
    }
    return null;
  }

  private renderRow(
    step: TrajectoryStep,
    visible: Set<number>,
    focus: ReadonlySet<number> | null = null,
  ): string {
    const selected = this.state.selectedStep === step.step_index;
    const outsideFocus = focus !== null && !focus.has(step.step_index);
    const calls = step.tool_calls;
    const isMessage = step.kind === "assistant" && calls.length > 0;
    const callCollapsed = this.state.collapsedCalls.has(String(step.step_index));
    const subcallCollapsed = this.state.collapsedSubcalls.has(String(step.step_index));
    const subCalls = step.kind === "tool"
      ? this.payload.turns
          .flatMap((turn) => turn.steps)
          .filter((entry) => entry.kind === "subtool" && entry.parent_step_index === step.step_index)
      : [];
    const callMarkup =
      isMessage && calls.length
        ? `<div class="tj-calls${callCollapsed ? " is-collapsed" : ""}">
            <button type="button" class="tj-calls-toggle" data-tj-call-toggle="${step.step_index}" aria-expanded="${!callCollapsed}">
              ${callCollapsed ? "▸" : "▾"} ${escapeHtml(t("trajectory.callsCount", { n: calls.length }))}
            </button>
            <div class="tj-call-list">
              ${calls
                .map(
                  (call) => `<span class="tj-call" title="${escapeHtml(call.args_preview)}">
                    <span class="tj-call-name">${escapeHtml(call.label || call.name)}</span>
                    <span class="tj-call-status is-${call.status.toLowerCase() === "error" ? "error" : "done"}">${escapeHtml(
                      call.status || (call.result_step_index === null ? "pending" : "done"),
                    )}</span>
                  </span>`,
                )
                .join("")}
            </div>
          </div>`
        : "";
    const resultMarkup =
      step.kind === "tool" && step.preview
        ? `<div class="tj-tool-result">${escapeHtml(step.preview)}</div>`
        : "";
    const subMarkup =
      subCalls.length && !subcallCollapsed
        ? `<div class="tj-subcalls">${subCalls
            .map(
              (sub) =>
                `<span class="tj-subcall">↳ ${escapeHtml(sub.label)} · ${escapeHtml(sub.preview)}</span>`,
            )
            .join("")}</div>`
        : "";
    const time =
      step.duration_ms === null
        ? ""
        : `${step.duration_estimated ? "≈" : ""}${elapsed(step.duration_ms)}`;
    const usage = step.usage;
    const indent = step.kind === "tool" ? 1 : step.kind === "subtool" ? 2 : 0;
    const parentMissing =
      step.kind === "subtool" &&
      step.parent_step_index !== null &&
      !visible.has(step.parent_step_index);
    return `
      <article class="tj-row" data-tj-step="${step.step_index}" data-kind="${step.kind}" data-depth="${indent}" data-selected="${
        selected ? "true" : "false"
      }"${outsideFocus ? ' data-tj-outside-focus="true"' : ""} tabindex="0" role="button" aria-label="${escapeHtml(
        `${kindLabel(step.kind)} ${step.label}`,
      )}">
        <span class="tj-row-time" title="${dateTimeOf(step.created_at)}">${clockOf(step.created_at)}</span>
        <span class="tj-row-kind"><span class="tj-badge is-${step.kind}" title="${escapeHtml(kindLabel(step.kind))}">${KIND_ICON[step.kind]}</span><span class="tj-kind-label">${escapeHtml(kindLabel(step.kind))}</span></span>
        <span class="tj-row-main" style="--tj-indent:${indent}">
          <span class="tj-row-text">${escapeHtml(step.label || "—")}</span>
          ${parentMissing ? `<span class="tj-row-orphan">${escapeHtml(t("trajectory.orphanParent"))}</span>` : ""}
          ${resultMarkup}
          ${callMarkup}
          ${subMarkup}
        </span>
        <span class="tj-row-metric">${compactTokens(usage?.input_tokens ?? 0)}</span>
        <span class="tj-row-metric">${compactTokens(usage?.output_tokens ?? 0)}</span>
        <span class="tj-row-metric">${step.thinking_len ? escapeHtml(t("trajectory.thinkingChars", { n: compactTokens(step.thinking_len) })) : "—"}</span>
        <span class="tj-row-time-end">${time || "—"}</span>
      </article>`;
  }

  private renderInspector(
    step: TrajectoryStep,
    detail: TrajectoryStepDetail | null,
    loading: boolean,
  ): void {
    const panel = this.root.querySelector<HTMLElement>("[data-tj-inspector]");
    if (!panel) return;
    panel.hidden = false;
    this.root.classList.add("is-inspecting");
    const tabs = INSPECTOR_TABS.map(
      (tab) =>
        `<button type="button" class="tj-inspector-tab${
          this.state.inspectorTab === tab ? " is-active" : ""
        }" data-tj-inspector-tab="${tab}">${TrajectoryView.tabLabel(tab)}</button>`,
    ).join("");
    panel.innerHTML = `
      <div class="tj-inspector-head">
        <div class="tj-inspector-titlewrap">
          <span class="tj-inspector-kind is-${step.kind}">${escapeHtml(kindLabel(step.kind))}</span>
          <span class="tj-inspector-title" title="${escapeHtml(step.label)}">${escapeHtml(step.label)}</span>
        </div>
        <button type="button" class="tj-icon-btn" data-tj-close aria-label="${escapeHtml(t("trajectory.closeDetail"))}">×</button>
      </div>
      <div class="tj-inspector-meta">
        <span>#${step.step_index}</span>
        <span>${escapeHtml(step.model || "—")}</span>
        <span>${step.usage ? escapeHtml(t("trajectory.inputUsage", { n: compactTokens(step.usage.input_tokens), m: compactTokens(step.usage.output_tokens) })) : escapeHtml(t("trajectory.noUsage"))}</span>
        <span>${step.duration_ms === null ? escapeHtml(t("trajectory.noDuration")) : `${step.duration_estimated ? "≈" : ""}${elapsed(step.duration_ms)}`}</span>
      </div>
      <nav class="tj-inspector-tabs">${tabs}</nav>
      <div class="tj-inspector-body" data-tj-inspector-body>${this.renderInspectorBody(detail, loading)}</div>`;
    panel.querySelector<HTMLElement>("[data-tj-close]")?.addEventListener("click", () => this.closeInspector());
    panel.querySelectorAll<HTMLElement>("[data-tj-inspector-tab]").forEach((button) => {
      button.addEventListener("click", () => {
        const tab = button.dataset.tjInspectorTab as InspectorTab | undefined;
        if (!tab || !INSPECTOR_TABS.includes(tab)) return;
        this.state.inspectorTab = tab;
        this.renderInspector(step, detail, loading);
      });
    });
  }

  private static tabLabel(tab: InspectorTab): string {
    return t(`trajectory.tab.${tab}`);
  }

  private renderInspectorBody(
    detail: TrajectoryStepDetail | null,
    loading: boolean,
  ): string {
    if (loading) return `<div class="tj-empty">${escapeHtml(t("trajectory.loadingDetail"))}</div>`;
    if (!detail) return `<div class="tj-empty">${escapeHtml(t("trajectory.detailUnavailable"))}</div>`;
    const tab = this.state.inspectorTab;
    if (tab === "overview") {
      return `
        <div class="tj-kv">
          <span>${escapeHtml(t("trajectory.status"))}</span><b>${escapeHtml(detail.status || "—")}</b>
          <span>${escapeHtml(t("trajectory.type"))}</span><b>${escapeHtml(detail.type || "—")}</b>
          <span>${escapeHtml(t("trajectory.sourceRow"))}</span><b>#${detail.source_step_index ?? "—"}</b>
          <span>${escapeHtml(t("trajectory.depth"))}</span><b>${detail.depth === 0 ? escapeHtml(t("trajectory.root")) : escapeHtml(t("trajectory.depthLevel", { n: detail.depth }))}</b>
        </div>
        ${detail.text ? `<pre class="tj-pre">${escapeHtml(detail.text)}</pre>${detail.text_truncated ? `<div class="tj-truncated">${escapeHtml(t("trajectory.truncated"))}</div>` : ""}` : ""}
        ${detail.thinking ? `<details class="tj-detail-block"><summary>${escapeHtml(t("trajectory.thinking"))}</summary><pre class="tj-pre">${escapeHtml(detail.thinking)}</pre></details>` : ""}
      `;
    }
    if (tab === "input") {
      if (detail.tool_calls.length === 0) {
        return `<pre class="tj-pre">${escapeHtml(detail.text || t("trajectory.noArgs"))}</pre>`;
      }
      return detail.tool_calls
        .map(
          (call) =>
            `<div class="tj-detail-sub">${escapeHtml(call.server && call.tool ? `${call.server}.${call.tool}` : call.name)}</div>
             <pre class="tj-pre">${escapeHtml(call.args_text || t("trajectory.noArgsShort"))}</pre>${
               call.args_truncated ? `<div class="tj-truncated">${escapeHtml(t("trajectory.argsTruncated"))}</div>` : ""
             }`,
        )
        .join("");
    }
    if (tab === "output") {
      if (detail.tool_calls.length === 0) {
        return `<pre class="tj-pre">${escapeHtml(detail.text || detail.thinking || t("trajectory.noOutput"))}</pre>`;
      }
      return detail.tool_calls
        .map(
          (call) =>
            `<div class="tj-detail-sub">${escapeHtml(call.name)} ${
              call.duration_ms === null ? "" : `· ${call.duration_estimated ? "≈" : ""}${elapsed(call.duration_ms)}`
            }</div>
             <pre class="tj-pre">${escapeHtml(call.result_text || call.error || t("trajectory.noResult"))}</pre>${
               call.result_truncated ? `<div class="tj-truncated">${escapeHtml(t("trajectory.resultTruncated"))}</div>` : ""
             }${
               call.subtools.length
                 ? `<div class="tj-detail-sub">${escapeHtml(t("trajectory.subcall"))}</div>${call.subtools
                     .map((sub) => `<pre class="tj-pre is-sub">${escapeHtml(sub.name)} · ${escapeHtml(sub.result_text)}</pre>`)
                     .join("")}`
                 : ""
             }`,
        )
        .join("");
    }
    if (tab === "usage") {
      const usage: TrajectoryUsage = detail.usage ?? {
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        total_prompt_tokens: 0,
        cache_hit_rate: 0,
      };
      return `<div class="tj-kv">
        <span>${escapeHtml(t("trajectory.input"))}</span><b>${compactTokens(usage.input_tokens) || "—"}</b>
        <span>${escapeHtml(t("trajectory.cacheRead"))}</span><b>${compactTokens(usage.cache_read_tokens) || "—"}</b>
        <span>${escapeHtml(t("trajectory.cacheHit"))}</span><b>${percent(usage.cache_hit_rate)}</b>
        <span>${escapeHtml(t("trajectory.output"))}</span><b>${compactTokens(usage.output_tokens) || "—"}</b>
        <span>${escapeHtml(t("trajectory.contextUsage"))}</span><b>${compactTokens(usage.total_prompt_tokens) || "—"}</b>
      </div>`;
    }
    const calls = detail.tool_calls;
    return `<div class="tj-kv">
      <span>${escapeHtml(t("trajectory.stepDuration"))}</span><b>${detail.duration_estimated ? "≈" : ""}${elapsed(detail.duration_ms)}</b>
      <span>${escapeHtml(t("trajectory.toolDuration"))}</span><b>${calls.map((call) => `${call.duration_estimated ? "≈" : ""}${elapsed(call.duration_ms)}`).join(" · ") || "—"}</b>
      <span>${escapeHtml(t("trajectory.start"))}</span><b>${dateTimeOf(detail.created_at)}</b>
    </div>
    <div class="tj-source">${
      detail.duration_estimated
        ? escapeHtml(t("trajectory.timingFallback"))
        : escapeHtml(t("trajectory.timingNative"))
    }</div>`;
  }

  private renderInspectorExecutor(
    executor: TrajectoryExecutor,
    detail: TrajectoryExecutorDetail | null,
    loading: boolean,
  ): void {
    const panel = this.root.querySelector<HTMLElement>("[data-tj-inspector]");
    if (!panel) return;
    panel.hidden = false;
    this.root.classList.add("is-inspecting");
    this.renderLedger();
    panel.innerHTML = `
      <div class="tj-inspector-head">
        <div class="tj-inspector-titlewrap">
          <span class="tj-inspector-kind is-tool">${escapeHtml(t("trajectory.executor"))}</span>
          <span class="tj-inspector-title">${escapeHtml(executor.title)}</span>
        </div>
        <button type="button" class="tj-icon-btn" data-tj-close aria-label="${escapeHtml(t("trajectory.closeDetail"))}">×</button>
      </div>
      <div class="tj-inspector-meta">
        <span>${escapeHtml(executor.executor)}</span>
        <span>${escapeHtml(executor.model || "—")}</span>
        <span>${escapeHtml(executor.status)}</span>
        <span>exit ${executor.exit_code ?? "—"}</span>
      </div>
      <div class="tj-inspector-body">
        <div class="tj-kv">
          <span>${escapeHtml(t("trajectory.job"))}</span><b>${escapeHtml(executor.job_id)}</b>
          <span>${escapeHtml(t("trajectory.project"))}</span><b>${escapeHtml(executor.project_name || "—")}</b>
          <span>${escapeHtml(t("trajectory.durationLabel"))}</span><b>${elapsed(executor.duration_ms)}</b>
          <span>${escapeHtml(t("trajectory.tokenLabel"))}</span><b>${escapeHtml(
            t("trajectory.tokenSummary", {
              n: compactTokens(executor.total_tokens, "0"),
              cached: compactTokens(executor.cache_read_tokens, "0"),
            }),
          )}</b>
        </div>
        ${
          loading
            ? `<div class="tj-empty">${escapeHtml(t("trajectory.loadingLog"))}</div>`
            : `<details class="tj-detail-block" open><summary>${escapeHtml(t("trajectory.stdoutLines", { n: executor.stdout_lines }))}</summary><pre class="tj-pre">${escapeHtml(
                detail?.stdout || executor.stdout_preview || t("trajectory.noStdout"),
              )}</pre></details>
              ${
                detail?.stderr || executor.stderr_preview
                  ? `<details class="tj-detail-block"><summary>${escapeHtml(t("trajectory.stderrLines", { n: executor.stderr_lines }))}</summary><pre class="tj-pre">${escapeHtml(
                      detail?.stderr || executor.stderr_preview,
                    )}</pre></details>`
                  : ""
              }
              ${detail?.truncated ? `<div class="tj-truncated">${escapeHtml(t("trajectory.logTruncated"))}</div>` : ""}`
        }
      </div>`;
    panel.querySelector<HTMLElement>("[data-tj-close]")?.addEventListener("click", () => this.closeInspector());
  }

  /** Follow the cockpit's active session (null = unbound picker). */
  setConversation(conversationId: string | null): void {
    const next = conversationId && conversationId.trim() ? conversationId.trim() : null;
    if (next === this.conversationId) return;
    this.conversationId = next;
    this.payload = emptyTrajectoryPayload();
    this.detail = null;
    this.executor = null;
    this.selectedExecutor = null;
    this.state.collapsedTurns.clear();
    this.state.collapsedCalls.clear();
    this.state.collapsedSubcalls.clear();
    this.state.selectedStep = null;
    this.state.error = "";
    if (this.inflight) {
      this.requestSeq += 1;
      this.inflight = false;
    }
    this.renderAll();
    void this.refresh();
  }


  setProjectRoot(projectRoot: string | null): void {
    if (projectRoot === this.projectRoot) return;
    this.projectRoot = projectRoot;
    this.payload = emptyTrajectoryPayload();
    this.detail = null;
    this.executor = null;
    this.selectedExecutor = null;
    this.state.collapsedTurns.clear();
    this.state.collapsedCalls.clear();
    this.state.collapsedSubcalls.clear();
    this.state.selectedStep = null;
    this.state.error = "";
    this.resetInspector();
    // The project changed, so a request already in flight targets the previous one.
    // Bump the sequence so its response is dropped instead of painting.
    if (this.inflight) {
      this.requestSeq += 1;
      this.inflight = false;
    }
    this.renderAll();
    void this.refresh();
  }

  setSource(source: TelemetrySource | null): void {
    if (source === this.source) return;
    this.source = source;
    if (source?.available) void this.refresh();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeLanguage();
    if (this.searchTimer !== undefined) window.clearTimeout(this.searchTimer);
    this.root.removeEventListener("keydown", this.onKeyDown);
    this.root.replaceChildren();
  }
}
