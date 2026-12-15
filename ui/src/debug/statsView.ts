/**
 * DSH session statistics for the Brawn side panel.
 *
 * The table answers "how much did this cost": per-turn and per-step prompt
 * size, output, cache level, model/tool time, and the time-composition bar.
 * AGY's conversation database records the step start, first-output boundary
 * and finish with microsecond precision. When that database is readable, TTFT
 * and generation TPS use those native events; the transcript timestamps are
 * only a degraded fallback.
 */

import type { TelemetrySource, TelemetryRequest } from "../cockpit/httpClient";
import { escapeHtml, formatCount, formatPercent, formatTokens } from "../format";
import { executorBadge } from "../executorRegistry";
import { onLanguageChange, t } from "../i18n";
import {
  emptyTrajectoryPayload,
  normalizeTrajectoryPayload,
  normalizeTrajectoryStepDetail,
  type TrajectoryPayload,
  type TrajectoryStepDetail,
  type TrajectoryStepStat,
  type TrajectoryTurnStat,
} from "./trajectoryContract";

const STEP_LIMIT = 24;
const TURN_PAGE = 80;

export interface StatsViewOptions {
  source: TelemetrySource | null;
  projectRoot: string | null;
  /** Exact active cockpit session; null while the panel is unbound. */
  conversationId?: string | null;
}

type ExpandMode = "newest" | "all" | "none";
type ContextMode = "latest" | "cumulative";
type StepMode = "tail" | "all";
type StatsMode = "turn" | "model";

interface TableState {
  expand: ExpandMode;
  overrides: Map<string, boolean>;
  openSteps: Set<number>;
  stepModes: Map<string, StepMode>;
  stepFilters: Map<string, string | null>;
  showTotals: boolean;
  showEvents: boolean;
  showContextDelta: boolean;
  contextMode: ContextMode;
  visibleTurns: number;
}

interface ModelAggregate {
  key: string;
  model: string;
  source: string;
  mainBrain: boolean;
  tasks: number;
  prompt: number;
  cached: number;
  output: number;
  durationMs: number;
}


/** Compact duration, matching the DSH stats table wording. */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} min`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

function shortDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/** Decode speed in narrow columns: 10167.5 -> 10.2K. */
function shortSpeed(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return value >= 1_000 ? `${(value / 1_000).toFixed(1)}K` : value.toFixed(1);
}

/** Tokens per second, only when both halves of the ratio are recorded. */
export function tokensPerSecond(decodeTokens: number, decodeMs: number | null): number | null {
  if (decodeMs === null || !Number.isFinite(decodeMs) || decodeMs <= 0) return null;
  if (!Number.isFinite(decodeTokens) || decodeTokens <= 0) return null;
  return decodeTokens / (decodeMs / 1_000);
}

function clockOf(iso: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}:${pad(date.getSeconds())}`;
}

function formatShortTokens(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "—";
  const absolute = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (absolute >= 10_000_000) return `${sign}${(absolute / 1_000_000).toFixed(1)}M`;
  return `${sign}${(absolute / 1_000).toFixed(1)}K`;
}

function barShare(total: number, scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  if (total <= 0) return 0;
  return Math.min(1, Math.sqrt(total / scale));
}

function turnKey(turn: TrajectoryTurnStat): string {
  return `${turn.kind}:${turn.turn_number}:${turn.started_at}`;
}

function percentText(value: number): string {
  return formatPercent(value, 0);
}

function toolPills(calls: Array<{ name: string; count: number }>): string {
  return calls
    .slice(0, 3)
    .map(
      (call) =>
        `<span class="st-tool-pill" title="${escapeHtml(`${call.name} ×${call.count}`)}">${escapeHtml(
          call.name,
        )} ×${call.count}</span>`,
    )
    .join("");
}

function timeTrack(
  total: number | null,
  model: number | null,
  tool: number | null,
  scale: number,
  title: string,
): string {
  if (total === null || total <= 0) {
    return `<span class="st-time-empty" title="${escapeHtml(title)}">—</span>`;
  }
  const boundedModel = Math.min(total, Math.max(0, model ?? 0));
  const boundedTool = Math.min(total - boundedModel, Math.max(0, tool ?? 0));
  const rest = Math.max(0, total - boundedModel - boundedTool);
  const segments = [
    boundedModel > 0
      ? `<span class="st-seg is-model" style="flex-grow:${boundedModel}"></span>`
      : "",
    boundedTool > 0
      ? `<span class="st-seg is-tool" style="flex-grow:${boundedTool}"></span>`
      : "",
    rest > 0 ? `<span class="st-seg is-rest" style="flex-grow:${rest}"></span>` : "",
  ].join("");
  return `<span class="st-time" title="${escapeHtml(title)}">
    <span class="st-time-bar"><span class="st-time-track" style="width:${barShare(total, scale) * 100}%">${segments}</span></span>
    <span class="st-time-value">${escapeHtml(shortDuration(total))}</span>
  </span>`;
}

export class StatsView {
  private readonly root: HTMLElement;
  private source: TelemetrySource | null;
  private projectRoot: string | null;
  private conversationId: string | null;
  private payload: TrajectoryPayload = emptyTrajectoryPayload();
  private requestSeq = 0;
  private disposed = false;
  private viewMode: StatsMode = "turn";
  private readonly details = new Map<number, TrajectoryStepDetail | null>();
  private readonly loadingDetails = new Set<number>();
  private state: TableState = {
    expand: "newest",
    overrides: new Map(),
    openSteps: new Set(),
    stepModes: new Map(),
    stepFilters: new Map(),
    showTotals: true,
    showEvents: false,
    showContextDelta: false,
    contextMode: "latest",
    visibleTurns: TURN_PAGE,
  };
  private readonly onVisibility = (): void => {
    if (!document.hidden && this.root.isConnected) void this.refresh();
  };
  private readonly unsubscribeLanguage: () => void;

  constructor(root: HTMLElement, options: StatsViewOptions) {
    this.root = root;
    this.source = options.source;
    this.projectRoot = options.projectRoot;
    this.conversationId = options.conversationId ?? null;
    this.root.classList.add("st");
    // A live language switch must repaint the mounted table and its toolbar.
    this.unsubscribeLanguage = onLanguageChange(() => {
      if (this.disposed) return;
      this.renderChrome();
      this.render();
    });
    this.root.innerHTML = `
      <div class="st-shell">
        <div class="stscroll" data-st-scroll>
          <div class="st-body" data-st-body><div class="st-empty">${escapeHtml(t("stats.loading"))}</div></div>
        </div>
        <div class="st-toolbar" role="toolbar" aria-label="${escapeHtml(t("stats.toolbar"))}">
          <span class="st-view-switch" role="group" aria-label="${escapeHtml(t("stats.viewMode"))}">
            <button type="button" class="st-view-btn is-active" data-st-view="turn" aria-pressed="true">${escapeHtml(t("stats.byTurn"))}</button>
            <button type="button" class="st-view-btn" data-st-view="model" aria-pressed="false">${escapeHtml(t("stats.byModel"))}</button>
          </span>
          <label class="st-check st-turn-only"><input type="checkbox" data-st-totals checked /> ${escapeHtml(t("stats.totals"))}</label>
          <label class="st-check st-turn-only"><input type="checkbox" data-st-events /> ${escapeHtml(t("stats.events"))}</label>
          <label class="st-check st-turn-only"><input type="checkbox" data-st-delta /> ${escapeHtml(t("stats.contextDelta"))}</label>
          <span class="st-mode st-turn-only" role="group" aria-label="${escapeHtml(t("stats.contextMode"))}">
            <button type="button" class="st-mode-btn is-active" data-st-context="latest" title="${escapeHtml(t("stats.latestTitle"))}">${escapeHtml(t("stats.latest"))}</button>
            <button type="button" class="st-mode-btn" data-st-context="cumulative" title="${escapeHtml(t("stats.cumulativeTitle"))}">${escapeHtml(t("stats.cumulative"))}</button>
          </span>
          <span class="st-toolbar-spacer"></span>
          <button type="button" class="st-button st-turn-only" data-st-expand>${escapeHtml(t("stats.expandAll"))}</button>
        </div>
      </div>`;
    this.root.querySelectorAll<HTMLElement>("[data-st-view]").forEach((button) => {
      button.addEventListener("click", () => {
        this.viewMode = button.dataset.stView === "model" ? "model" : "turn";
        this.render();
      });
    });
    this.root.querySelector<HTMLInputElement>("[data-st-totals]")?.addEventListener("change", (event) => {
      this.state.showTotals = (event.target as HTMLInputElement).checked;
      this.render();
    });
    this.root.querySelector<HTMLInputElement>("[data-st-events]")?.addEventListener("change", (event) => {
      this.state.showEvents = (event.target as HTMLInputElement).checked;
      this.render();
    });
    this.root.querySelector<HTMLInputElement>("[data-st-delta]")?.addEventListener("change", (event) => {
      this.state.showContextDelta = (event.target as HTMLInputElement).checked;
      this.render();
    });
    this.root.querySelectorAll<HTMLElement>("[data-st-context]").forEach((button) => {
      button.addEventListener("click", () => {
        this.state.contextMode =
          button.dataset.stContext === "cumulative" ? "cumulative" : "latest";
        this.render();
      });
    });
    this.root.querySelector<HTMLElement>("[data-st-expand]")?.addEventListener("click", () => {
      this.state.expand = this.state.expand === "all" ? "none" : "all";
      this.state.overrides.clear();
      this.render();
    });
    this.root.querySelector<HTMLElement>("[data-st-scroll]")?.addEventListener("scroll", (event) => {
      const element = event.currentTarget as HTMLElement;
      if (element.scrollTop > 24) return;
      if (this.state.visibleTurns >= this.payload.stats.by_turn.length) return;
      this.state.visibleTurns = Math.min(
        this.payload.stats.by_turn.length,
        this.state.visibleTurns + TURN_PAGE,
      );
      this.render();
    });
    document.addEventListener("visibilitychange", this.onVisibility);
    void this.refresh();
  }

  /** Relabel the static toolbar in place after a live language switch. */
  private renderChrome(): void {
    const setText = (selector: string, text: string): void => {
      const element = this.root.querySelector<HTMLElement>(selector);
      if (element) element.textContent = text;
    };
    const setTitle = (selector: string, text: string): void => {
      const element = this.root.querySelector<HTMLElement>(selector);
      if (element) element.setAttribute("title", text);
    };
    const toolbar = this.root.querySelector<HTMLElement>(".st-toolbar");
    if (toolbar) toolbar.setAttribute("aria-label", t("stats.toolbar"));
    const modeGroup = this.root.querySelector<HTMLElement>(".st-mode");
    if (modeGroup) modeGroup.setAttribute("aria-label", t("stats.contextMode"));
    const totals = this.root.querySelector<HTMLElement>("[data-st-totals]")?.closest("label");
    if (totals) {
      const input = totals.querySelector("input");
      totals.replaceChildren(input ?? document.createElement("input"), document.createTextNode(` ${t("stats.totals")}`));
    }
    const events = this.root.querySelector<HTMLElement>("[data-st-events]")?.closest("label");
    if (events) {
      const input = events.querySelector("input");
      events.replaceChildren(input ?? document.createElement("input"), document.createTextNode(` ${t("stats.events")}`));
    }
    const delta = this.root.querySelector<HTMLElement>("[data-st-delta]")?.closest("label");
    if (delta) {
      const input = delta.querySelector("input");
      delta.replaceChildren(input ?? document.createElement("input"), document.createTextNode(` ${t("stats.contextDelta")}`));
    }
    setText('[data-st-context="latest"]', t("stats.latest"));
    setTitle('[data-st-context="latest"]', t("stats.latestTitle"));
    setText('[data-st-context="cumulative"]', t("stats.cumulative"));
    setTitle('[data-st-context="cumulative"]', t("stats.cumulativeTitle"));
    setText("[data-st-expand]", this.state.expand === "all" ? t("stats.collapseAll") : t("stats.expandAll"));
    const viewGroup = this.root.querySelector<HTMLElement>(".st-view-switch");
    if (viewGroup) viewGroup.setAttribute("aria-label", t("stats.viewMode"));
    setText('[data-st-view="turn"]', t("stats.byTurn"));
    setText('[data-st-view="model"]', t("stats.byModel"));
  }

  private async call(args: Record<string, unknown>): Promise<unknown> {
    if (!this.source?.available) throw new Error(t("stats.noHostChannel"));
    const request = args as unknown as TelemetryRequest;
    if (request.action === "step_detail") return this.source.trajectoryStep(request);
    return this.source.stats(request);
  }

  async refresh(): Promise<void> {
    if (this.disposed || !this.source?.available) {
      this.renderError(t("stats.noHostChannel"));
      return;
    }
    const requestId = ++this.requestSeq;
    try {
      const args: Record<string, unknown> = { action: "refresh", limit: 1 };
      if (this.conversationId) {
        args.conversation_id = this.conversationId;
        if (this.projectRoot) args.project_root = this.projectRoot;
      }
      const raw = await this.call(args);
      if (requestId !== this.requestSeq || this.disposed) return;
      const payloadInput =
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        !("surface" in raw) &&
        "stats" in raw
          ? { surface: "trajectory", ...(raw as Record<string, unknown>) }
          : raw;
      this.payload = normalizeTrajectoryPayload(payloadInput);
      this.render();
    } catch (error) {
      if (requestId !== this.requestSeq || this.disposed) return;
      this.renderError(error instanceof Error ? error.message : String(error));
    }
  }

  private async loadDetail(stepIndex: number): Promise<void> {
    const conversationId = this.payload.conversation_id || this.conversationId;
    if (
      this.details.has(stepIndex) ||
      this.loadingDetails.has(stepIndex) ||
      !conversationId
    ) return;
    const seq = this.requestSeq;
    this.loadingDetails.add(stepIndex);
    this.render();
    try {
      const raw = await this.call({
        action: "step_detail",
        conversation_id: conversationId,
        step_index: stepIndex,
      });
      if (this.disposed || seq !== this.requestSeq) return;
      this.details.set(stepIndex, normalizeTrajectoryStepDetail(raw));
    } catch {
      if (this.disposed || seq !== this.requestSeq) return;
      this.details.set(stepIndex, null);
    } finally {
      this.loadingDetails.delete(stepIndex);
      if (!this.disposed && seq === this.requestSeq) this.render();
    }
  }

  private renderError(message: string): void {
    const body = this.root.querySelector<HTMLElement>("[data-st-body]");
    if (body) body.innerHTML = `<div class="st-empty">${escapeHtml(message)}</div>`;
  }

  private contextOf(turn: TrajectoryTurnStat): number {
    return this.state.contextMode === "cumulative"
      ? turn.context_cumulative_tokens
      : turn.context_tokens;
  }

  private turnOpen(key: string, isLatest: boolean): boolean {
    const override = this.state.overrides.get(key);
    if (override !== undefined) return override;
    return this.state.expand === "all" || (this.state.expand === "newest" && isLatest);
  }

  private render(): void {
    const body = this.root.querySelector<HTMLElement>("[data-st-body]");
    if (!body) return;
    if (this.viewMode === "model") {
      body.innerHTML = this.renderByModel();
      this.syncToolbar();
      return;
    }
    const stats = this.payload.stats;
    const allTurns = stats.by_turn;
    const start = Math.max(0, allTurns.length - this.state.visibleTurns);
    const turns = allTurns.slice(start);
    const speed = tokensPerSecond(stats.decode_tokens, stats.decode_ms);
    const ttftAvg =
      stats.ttft_ms !== null && stats.ttft_steps > 0
        ? stats.ttft_ms / stats.ttft_steps
        : null;
    const totals = allTurns.reduce(
      (acc, turn) => {
        acc.llm += turn.llm_ms;
        acc.tool += turn.tool_ms;
        acc.input += turn.input_tokens;
        acc.cache += turn.cache_read_tokens;
        acc.output += turn.output_tokens;
        acc.context += turn.context_cumulative_tokens;
        return acc;
      },
      { llm: 0, tool: 0, input: 0, cache: 0, output: 0, context: 0 },
    );
    const maxTurn = turns.reduce((max, turn) => Math.max(max, turn.wall_ms ?? 0), 0);
    const latestKey = allTurns.length > 0 ? turnKey(allTurns[allTurns.length - 1]) : "";
    let previousContext: number | null = null;
    const deltas = new Map<string, number>();
    for (const turn of allTurns) {
      const value = this.contextOf(turn);
      if (previousContext !== null && value > 0 && value !== previousContext) {
        deltas.set(turnKey(turn), value - previousContext);
      }
      if (value > 0) previousContext = value;
    }
    const rows = turns
      .map((turn) =>
        this.renderTurn(
          turn,
          this.turnOpen(turnKey(turn), turnKey(turn) === latestKey),
          maxTurn,
          deltas.get(turnKey(turn)) ?? null,
          stats.estimated,
        ),
      )
      .join("");
    const older =
      start > 0
        ? `<div class="st-older"><span>${escapeHtml(t("stats.older", { n: formatCount(start) }))}</span><button type="button" class="st-button" data-st-older>${escapeHtml(t("stats.loadOlder"))}</button></div>`
        : "";
    body.innerHTML = `
      <div class="st-head">
        <div class="st-title">${escapeHtml(this.payload.title || t("stats.title"))}</div>
        <div class="st-sub">${escapeHtml(this.payload.project_name || t("stats.noProject"))} · ${
          stats.estimated ? escapeHtml(t("stats.timeEstimated")) : escapeHtml(t("stats.timeNative"))
        }</div>
      </div>
      <div class="st-pills">
        <div class="st-pill"><span class="st-pill-label">${escapeHtml(t("stats.turns"))}</span><strong>${formatCount(stats.turns)}</strong><span class="st-pill-sub">${escapeHtml(t("stats.stepsCount", { n: formatCount(stats.steps) }))}</span></div>
        <div class="st-pill"><span class="st-pill-label">${escapeHtml(t("stats.model"))}</span><strong>${formatDuration(stats.llm_ms)}</strong><span class="st-pill-sub">${escapeHtml(t("stats.cache", { pct: percentText(stats.cache_hit_rate) }))}</span></div>
        <div class="st-pill"><span class="st-pill-label">${escapeHtml(t("stats.tools"))}</span><strong>${formatDuration(stats.tool_ms)}</strong><span class="st-pill-sub">${escapeHtml(t("stats.calls", { n: formatCount(stats.by_kind.tool ?? 0) }))}</span></div>
        <div class="st-pill"><span class="st-pill-label">${escapeHtml(t("stats.firstToken"))}</span><strong>${ttftAvg === null ? escapeHtml(t("stats.notRecorded")) : formatDuration(ttftAvg)}</strong><span class="st-pill-sub">${
          stats.ttft_steps > 0 ? escapeHtml(t("stats.ttftAvg", { n: formatCount(stats.ttft_steps) })) : escapeHtml(t("stats.nativeTimingUnavailable"))
        }</span></div>
        <div class="st-pill"><span class="st-pill-label">${escapeHtml(t("stats.textGeneration"))}</span><strong>${formatDuration(stats.decode_ms)}</strong><span class="st-pill-sub">${
          speed === null ? escapeHtml(t("stats.speedUnavailable")) : `${speed.toFixed(1)} tok/s`
        }</span></div>
        <div class="st-pill"><span class="st-pill-label">Token</span><strong>${formatTokens(stats.total_prompt_tokens)}</strong><span class="st-pill-sub">${escapeHtml(
          t("stats.output"),
        )} ${formatTokens(stats.output_tokens)}</span></div>
      </div>
      <div class="st-composition">
        <span class="st-composition-label">${escapeHtml(t("stats.composition"))}</span>
        <span class="st-bar is-model" style="width:${barShare(totals.llm, Math.max(totals.llm + totals.tool, 1)) * 100}%"></span>
        <span class="st-bar is-tool" style="width:${barShare(totals.tool, Math.max(totals.llm + totals.tool, 1)) * 100}%"></span>
        <span class="st-composition-value">${escapeHtml(t("stats.compositionValue", { llm: formatDuration(totals.llm), tool: formatDuration(totals.tool) }))}</span>
      </div>
      <div class="st-source">${
        stats.estimated
          ? escapeHtml(t("stats.estimatedNote"))
          : escapeHtml(t("stats.nativeNote"))
      }</div>
      ${older}
      <div class="st-table-wrap">
        <table class="st-table">
          <colgroup>
            <col class="st-col-range" style="width:13%" />
            <col class="st-col-trigger" style="width:13%" />
            <col class="st-col-did" style="width:17%" />
            <col class="st-col-context" style="width:7%" />
            <col class="st-col-output" style="width:6%" />
            <col class="st-optional-cache" style="width:6%" />
            <col class="st-optional-ttft" style="width:6%" />
            <col class="st-col-model" style="width:7%" />
            <col class="st-optional-tps" style="width:6%" />
            <col class="st-col-tool" style="width:6%" />
            <col class="st-col-time" style="width:16%" />
          </colgroup>
          <thead>
            <tr>
              <th>${escapeHtml(t("stats.range"))}</th>
              <th>${escapeHtml(t("stats.trigger"))}</th>
              <th>${escapeHtml(t("stats.content"))}</th>
              <th class="is-num">${escapeHtml(t("stats.colContext"))}</th>
              <th class="is-num">${escapeHtml(t("stats.colOutput"))}</th>
              <th class="is-num st-optional-cache">${escapeHtml(t("stats.cacheCol"))}</th>
              <th class="is-num st-optional-ttft">${escapeHtml(t("stats.colFirstToken"))}</th>
              <th class="is-num">${escapeHtml(t("stats.colModel"))}</th>
              <th class="is-num st-optional-tps">TPS</th>
              <th class="is-num">${escapeHtml(t("stats.colTools"))}</th>
              <th class="is-num">${escapeHtml(t("stats.colComposition"))}</th>
            </tr>
          </thead>
          <tbody>${rows || `<tr><td colspan="11" class="st-empty-cell">${escapeHtml(t("stats.empty"))}</td></tr>`}</tbody>
          ${
            this.state.showTotals && allTurns.length > 0
              ? `<tfoot><tr class="st-total-row">
                  <td colspan="3" class="st-total-label">${escapeHtml(t("stats.total"))} <span class="st-total-meta">${escapeHtml(t("stats.totalMeta", { turns: formatCount(allTurns.length), steps: formatCount(stats.steps) }))}</span></td>
                  <td class="is-num">${formatShortTokens(totals.context)}</td>
                  <td class="is-num">${formatShortTokens(totals.output)}</td>
                  <td class="is-num st-optional-cache">${percentText(stats.cache_hit_rate)}</td>
                  <td class="is-num st-optional-ttft">${ttftAvg === null ? "—" : shortDuration(ttftAvg)}</td>
                  <td class="is-num">${shortDuration(stats.llm_ms)}</td>
                  <td class="is-num st-optional-tps">${shortSpeed(speed)}</td>
                  <td class="is-num">${shortDuration(stats.tool_ms)}</td>
                  <td>${timeTrack(
                    stats.llm_ms + stats.tool_ms,
                    stats.llm_ms,
                    stats.tool_ms,
                    stats.llm_ms + stats.tool_ms,
                    t("stats.modelTools", {
                      llm: formatDuration(stats.llm_ms),
                      tool: formatDuration(stats.tool_ms),
                    }),
                  )}</td>
                </tr></tfoot>`
              : ""
          }
        </table>
      </div>`;
    this.syncToolbar();
    this.bindRows();
  }

  private renderByModel(): string {
    const stats = this.payload.stats;
    const groups = new Map<string, ModelAggregate>();
    const add = (
      model: string,
      source: string,
      mainBrain: boolean,
      taskCount: number,
      prompt: number,
      cached: number,
      output: number,
      durationMs: number,
    ): void => {
      const key = `${mainBrain ? "brain" : "executor"}::${source}::${model}`;
      const current = groups.get(key) ?? {
        key,
        model,
        source,
        mainBrain,
        tasks: 0,
        prompt: 0,
        cached: 0,
        output: 0,
        durationMs: 0,
      };
      current.tasks += taskCount;
      current.prompt += prompt;
      current.cached += Math.min(cached, prompt);
      current.output += output;
      current.durationMs += durationMs;
      groups.set(key, current);
    };

    for (const turn of stats.by_turn) {
      for (const step of turn.step_details) {
        if (step.kind !== "assistant") continue;
        add(
          step.model || this.payload.model || t("stats.notRecorded"),
          t("stats.mainBrain"),
          true,
          1,
          step.context_tokens,
          step.cache_read_tokens,
          step.output_tokens,
          step.model_ms ?? step.wall_ms ?? 0,
        );
      }
    }
    for (const executor of this.payload.executors) {
      const prompt =
        executor.input_tokens +
        executor.cache_read_tokens +
        executor.cache_creation_tokens;
      add(
        executor.model || t("stats.notRecorded"),
        executor.executor || "dsh",
        false,
        1,
        prompt,
        executor.cache_read_tokens,
        executor.output_tokens,
        executor.duration_ms ?? 0,
      );
    }
    const rows = [...groups.values()]
      .map((group) => ({
        ...group,
        netNew: Math.max(0, group.prompt - group.cached),
        cacheRate: group.prompt > 0 ? group.cached / group.prompt : 0,
        total: group.prompt + group.output,
      }))
      .sort((left, right) => right.total - left.total || right.tasks - left.tasks);
    const maxTotal = rows[0]?.total ?? 0;
    const totals = rows.reduce(
      (acc, row) => {
        acc.tasks += row.tasks;
        acc.prompt += row.prompt;
        acc.cached += row.cached;
        acc.netNew += row.netNew;
        acc.output += row.output;
        acc.durationMs += row.durationMs;
        return acc;
      },
      { tasks: 0, prompt: 0, cached: 0, netNew: 0, output: 0, durationMs: 0 },
    );
    const body = rows
      .map((row) => {
        const source = row.mainBrain
          ? t("stats.mainBrain")
          : executorBadge(row.source);
        const share = maxTotal > 0 ? row.total / maxTotal : 0;
        return `<tr class="st-model-row" data-st-model-row="${escapeHtml(row.key)}">
          <td class="st-model-cell"><strong>${escapeHtml(row.model)}</strong><span class="st-source-badge${row.mainBrain ? " is-brain" : " is-executor"}" data-st-source="${escapeHtml(row.source)}">${escapeHtml(source)}</span></td>
          <td class="is-num">${formatCount(row.tasks)}</td>
          <td class="st-prompt-cell"><strong>${formatTokens(row.prompt)}</strong><span>${escapeHtml(t("stats.cachedInput"))} ${formatTokens(row.cached)} · ${escapeHtml(t("stats.netNewInput"))} ${formatTokens(row.netNew)}</span></td>
          <td class="is-num">${percentText(row.cacheRate)}</td>
          <td class="is-num">${formatTokens(row.output)}</td>
          <td class="is-num">${formatDuration(row.durationMs)}</td>
          <td class="st-model-share"><span class="st-model-bar"><i style="width:${(share * 100).toFixed(1)}%"></i></span><span>${percentText(share)}</span></td>
        </tr>`;
      })
      .join("");
    const cacheRate = totals.prompt > 0 ? totals.cached / totals.prompt : 0;
    return `
      <div class="st-head">
        <div class="st-title">${escapeHtml(this.payload.title || t("stats.title"))}</div>
        <div class="st-sub">${escapeHtml(this.payload.project_name || t("stats.noProject"))} · ${escapeHtml(t("stats.byModel"))}</div>
      </div>
      <div class="st-table-wrap">
        <table class="st-table st-model-table">
          <colgroup>
            <col style="width:23%" />
            <col style="width:8%" />
            <col style="width:23%" />
            <col style="width:9%" />
            <col style="width:9%" />
            <col style="width:10%" />
            <col style="width:18%" />
          </colgroup>
          <thead>
            <tr>
              <th>${escapeHtml(t("stats.model"))} · ${escapeHtml(t("stats.source"))}</th>
              <th class="is-num">${escapeHtml(t("stats.tasks"))}</th>
              <th class="is-num">${escapeHtml(t("stats.promptInput"))}</th>
              <th class="is-num">${escapeHtml(t("stats.cacheHit"))}</th>
              <th class="is-num">${escapeHtml(t("stats.outputTokens"))}</th>
              <th class="is-num">${escapeHtml(t("stats.totalDuration"))}</th>
              <th>${escapeHtml(t("stats.proportion"))}</th>
            </tr>
          </thead>
          <tbody>${body || `<tr><td colspan="7" class="st-empty-cell">${escapeHtml(t("stats.modelEmpty"))}</td></tr>`}</tbody>
          ${
            rows.length
              ? `<tfoot><tr class="st-total-row st-model-total">
                  <td class="st-total-label">${escapeHtml(t("stats.total"))}<span class="st-total-meta">${escapeHtml(t("stats.modelCount", { n: formatCount(rows.length) }))}</span></td>
                  <td class="is-num">${formatCount(totals.tasks)}</td>
                  <td class="st-prompt-cell"><strong>${formatTokens(totals.prompt)}</strong><span>${escapeHtml(t("stats.cachedInput"))} ${formatTokens(totals.cached)} · ${escapeHtml(t("stats.netNewInput"))} ${formatTokens(totals.netNew)}</span></td>
                  <td class="is-num">${percentText(cacheRate)}</td>
                  <td class="is-num">${formatTokens(totals.output)}</td>
                  <td class="is-num">${formatDuration(totals.durationMs)}</td>
                  <td></td>
                </tr></tfoot>`
              : ""
          }
        </table>
      </div>
      <div class="st-source">${escapeHtml(t("stats.modelNote", { executors: formatCount(this.payload.executors.length) }))}</div>`;
  }

  private renderTurn(
    turn: TrajectoryTurnStat,
    open: boolean,
    scale: number,
    delta: number | null,
    estimated: boolean,
  ): string {
    const key = turnKey(turn);
    const context = this.contextOf(turn);
    const speed = tokensPerSecond(turn.decode_tokens, turn.decode_ms);
    const ttftAvg =
      turn.ttft_ms !== null && turn.ttft_steps > 0
        ? turn.ttft_ms / turn.ttft_steps
        : null;
    const calls = turn.tool_calls;
    const callTotal = calls.reduce((sum, call) => sum + call.count, 0);
    const did = calls.length
      ? `${toolPills(calls)}${
          calls.length > 3 ? `<span class="st-tool-more">+${calls.length - 3}</span>` : ""
        }${turn.tool_errors > 0 ? `<span class="st-fail-pill">${escapeHtml(t("stats.failedPill", { n: turn.tool_errors }))}</span>` : ""}`
      : `<span class="st-did-label">${turn.kind === "between" ? escapeHtml(t("stats.betweenEvents")) : escapeHtml(t("stats.answer"))}</span>`;
    const marker =
      turn.cache_hit_rate > 0 && turn.cache_hit_rate < 0.5
        ? `<span class="st-marker is-warn" title="${escapeHtml(t("stats.lowCacheTitle"))}">${escapeHtml(t("stats.lowCache"))}</span>`
        : "";
    const deltaText =
      this.state.showContextDelta && delta !== null && delta !== 0
        ? `<span class="st-delta ${delta > 0 ? "is-up" : "is-down"}">${delta > 0 ? "+" : ""}${formatShortTokens(delta)}</span>`
        : "";
    return `
      <tr class="st-turn-row" data-st-turn="${escapeHtml(key)}">
        <td class="st-turn-cell">
          <button type="button" class="st-toggle" data-st-toggle-turn="${escapeHtml(key)}" aria-expanded="${open}">
            ${open ? "▾" : "▸"} ${turn.kind === "between" ? escapeHtml(t("stats.between")) : escapeHtml(t("trajectory.turnNumber", { n: turn.turn_number }))}
          </button>
          <span class="st-turn-clock">${clockOf(turn.started_at)}</span>
          ${marker}
        </td>
        <td class="st-prompt" title="${escapeHtml(turn.label)}">${escapeHtml(turn.label || "—")}</td>
        <td class="st-did" title="${escapeHtml(
          calls.length
            ? t("stats.callTotal", {
                n: callTotal,
                calls: calls.map((call) => `${call.name} ×${call.count}`).join(" · "),
              })
            : turn.label,
        )}">${did}</td>
        <td class="is-num">${formatShortTokens(context)}${deltaText}</td>
        <td class="is-num">${formatShortTokens(turn.output_tokens)}</td>
        <td class="is-num st-optional-cache">${percentText(turn.cache_hit_rate)}</td>
        <td class="is-num st-optional-ttft">${ttftAvg === null ? "—" : formatDuration(ttftAvg)}</td>
        <td class="is-num">${turn.decode_ms === null ? "—" : `${estimated ? "≈" : ""}${shortDuration(turn.decode_ms)}`}</td>
        <td class="is-num st-optional-tps">${shortSpeed(speed)}</td>
        <td class="is-num">${turn.tool_ms > 0 ? `≈${shortDuration(turn.tool_ms)}` : "—"}</td>
        <td class="st-time-cell">${timeTrack(
          turn.wall_ms,
          turn.llm_ms,
          turn.tool_ms,
          scale,
          t("stats.turnMeta", {
            llm: formatDuration(turn.llm_ms),
            tool: formatDuration(turn.tool_ms),
            wall: formatDuration(turn.wall_ms),
          }),
        )}</td>
      </tr>
      ${open ? this.renderTurnBody(turn) : ""}`;
  }

  private renderTurnBody(turn: TrajectoryTurnStat): string {
    const key = turnKey(turn);
    const filter = this.state.stepFilters.get(key) ?? null;
    const pool =
      filter === null
        ? turn.step_details
        : turn.step_details.filter((step) =>
            step.tool_calls.some((call) => call.name === filter),
          );
    const mode = this.state.stepModes.get(key) ?? "tail";
    const shown = mode === "all" ? pool : pool.slice(-STEP_LIMIT);
    const controls: string[] = [];
    if (turn.step_details.length > STEP_LIMIT || filter !== null) {
      controls.push(`<span class="st-more-text">${escapeHtml(t("stats.stepsUsed", { n: turn.step_details.length }))}</span>`);
      const tools = new Map<string, number>();
      for (const call of turn.tool_calls) tools.set(call.name, call.count);
      for (const [name, count] of tools) {
        controls.push(
          `<button type="button" class="st-chip${filter === name ? " is-on" : ""}" data-st-filter="${escapeHtml(
            key,
          )}" data-st-filter-name="${escapeHtml(name)}" aria-pressed="${filter === name}">${escapeHtml(
            name,
          )} ×${count}</button>`,
        );
      }
      if (filter !== null) {
        controls.push(
          `<span class="st-more-text">${escapeHtml(t("stats.stepsFiltered", { n: pool.length, filter }))}</span>`,
        );
        controls.push(
          `<button type="button" class="st-chip" data-st-clear-filter="${escapeHtml(key)}">${escapeHtml(t("stats.clearFilter"))}</button>`,
        );
      }
      if (mode === "all" && pool.length > STEP_LIMIT) {
        controls.push(
          `<button type="button" class="st-chip" data-st-step-mode="${escapeHtml(
            key,
          )}" data-st-mode="tail">${escapeHtml(t("stats.tailOnly", { n: STEP_LIMIT }))}</button>`,
        );
      } else if (shown.length < pool.length) {
        controls.push(
          `<button type="button" class="st-chip" data-st-step-mode="${escapeHtml(
            key,
          )}" data-st-mode="all">${escapeHtml(t("stats.showAll", { n: pool.length }))}</button>`,
        );
      }
    }
    const events = this.state.showEvents ? turn.events : [];
    const entries = [
      ...events.map((event) => ({ kind: "event" as const, at: event.started_at, event })),
      ...shown.map((step) => ({ kind: "step" as const, at: step.started_at, step })),
    ].sort((left, right) => {
      const leftMs = Date.parse(left.at);
      const rightMs = Date.parse(right.at);
      if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) return leftMs - rightMs;
      return 0;
    });
    const rows = entries
      .map((entry) =>
        entry.kind === "event"
          ? this.renderEvent(entry.event, turn)
          : this.renderStep(entry.step, turn),
      )
      .join("");
    return `${
      controls.length
        ? `<tr class="st-more-row"><td colspan="11"><div class="st-more">${controls.join("")}</div></td></tr>`
        : ""
    }${rows}`;
  }

  private renderEvent(event: TrajectoryStepStat, turn: TrajectoryTurnStat): string {
    const label =
      event.kind === "compaction"
        ? t("stats.kind.compaction")
        : event.kind === "error"
          ? t("stats.kind.error")
          : t("stats.kind.system");
    return `
      <tr class="st-event-row">
        <td class="st-step-cell"><span class="st-event-tag">${label}</span><span class="st-step-clock">${clockOf(
          event.started_at,
        )}</span></td>
        <td class="st-step-clock">${escapeHtml(event.label || label)}</td>
        <td class="st-did" title="${escapeHtml(event.detail)}">${escapeHtml(
          event.detail || event.label || label,
        )}</td>
        <td class="is-num">${formatShortTokens(event.context_tokens)}</td>
        <td class="is-num">${formatShortTokens(event.output_tokens)}</td>
        <td class="is-num st-optional-cache">${percentText(event.cache_hit_rate)}</td>
        <td class="is-num st-optional-ttft">—</td>
        <td class="is-num">—</td>
        <td class="is-num st-optional-tps">—</td>
        <td class="is-num">${event.tool_ms === null ? "—" : `≈${shortDuration(event.tool_ms)}`}</td>
        <td class="st-time-cell">${timeTrack(
          event.wall_ms,
          null,
          event.tool_ms,
          Math.max(turn.wall_ms ?? 0, event.wall_ms ?? 0),
          t("stats.eventDuration", { duration: formatDuration(event.wall_ms) }),
        )}</td>
      </tr>`;
  }

  private renderStep(step: TrajectoryStepStat, turn: TrajectoryTurnStat): string {
    const open = this.state.openSteps.has(step.step_index);
    const calls = step.tool_calls
      .map(
        (call) =>
          `<span class="st-tool-pill">${escapeHtml(call.name)}${
            call.count > 1 ? ` ×${call.count}` : ""
          }</span>`,
      )
      .join("");
    const errors =
      step.tool_errors > 0
        ? `<span class="st-fail-pill">${escapeHtml(t("stats.failedPill", { n: step.tool_errors }))}</span>`
        : "";
    const pending =
      step.tool_pending > 0
        ? `<span class="st-marker is-warn">${escapeHtml(t("stats.pending", { n: step.tool_pending }))}</span>`
        : "";
    const did = step.tool_calls.length
      ? `${calls}${errors}${pending}`
      : `<span class="st-did-label">${escapeHtml(t("stats.answer"))}</span>`;
    const detail = this.details.get(step.step_index);
    return `
      <tr class="st-step-row" data-st-step="${step.step_index}" data-st-turn="${escapeHtml(
        turnKey(turn),
      )}" tabindex="0">
        <td class="st-step-cell">
          <button type="button" class="st-toggle" data-st-toggle-step="${step.step_index}" aria-expanded="${open}">
            ${open ? "▾" : "▸"} ${escapeHtml(t("stats.stepNumber", { n: step.step_index }))}
          </button>
          ${pending}
        </td>
        <td class="st-step-clock">${clockOf(step.started_at)}</td>
        <td class="st-did" title="${escapeHtml(step.detail)}">${did}</td>
        <td class="is-num">${formatShortTokens(step.context_tokens)}</td>
        <td class="is-num">${formatShortTokens(step.output_tokens)}</td>
        <td class="is-num st-optional-cache">${percentText(step.cache_hit_rate)}</td>
        <td class="is-num st-optional-ttft">${step.ttft_ms === null ? "—" : `${step.timing_native ? "" : "≈"}${shortDuration(step.ttft_ms)}`}</td>
        <td class="is-num">${step.model_ms === null ? "—" : `${step.timing_native ? "" : "≈"}${shortDuration(step.model_ms)}`}</td>
        <td class="is-num st-optional-tps">${shortSpeed(step.tps)}</td>
        <td class="is-num">${step.tool_ms === null ? "—" : `≈${shortDuration(step.tool_ms)}`}</td>
        <td class="st-time-cell">${timeTrack(
          step.wall_ms,
          step.model_ms,
          step.tool_ms,
          Math.max(turn.wall_ms ?? 0, step.wall_ms ?? 0),
          `${t("stats.stepDurationApprox", { duration: shortDuration(step.wall_ms) })}${
            step.tool_calls.length
              ? ` · ${step.tool_calls.map((call) => `${call.name} ×${call.count}`).join(" ")}`
              : ""
          }`,
        )}</td>
      </tr>
      ${
        open
          ? `<tr class="st-step-detail"><td colspan="11">${this.renderStepDetail(
              step,
              detail,
            )}</td></tr>`
          : ""
      }`;
  }

  private renderStepDetail(
    step: TrajectoryStepStat,
    detail: TrajectoryStepDetail | null | undefined,
  ): string {
    const loading = this.loadingDetails.has(step.step_index);
    const body = loading
      ? `<div class="st-empty">${escapeHtml(t("stats.loadingDetail"))}</div>`
      : detail === null
        ? `<div class="st-empty">${escapeHtml(t("stats.detailUnavailable"))}</div>`
        : detail === undefined
          ? ""
          : `${detail.text ? `<pre class="st-detail-text">${escapeHtml(detail.text)}</pre>` : ""}${
              detail.text_truncated ? `<div class="st-detail-note">${escapeHtml(t("stats.textTruncated"))}</div>` : ""
            }${
              detail.tool_calls.length
                ? `<div class="st-detail-calls">${detail.tool_calls
                    .map(
                      (call) =>
                        `<details class="st-call"><summary>${escapeHtml(
                          call.server && call.tool ? `${call.server}.${call.tool}` : call.name,
                        )}${
                          call.duration_ms !== null
                            ? ` · ≈${shortDuration(call.duration_ms)}`
                            : ""
                        }</summary>
                         <div class="st-call-label">${escapeHtml(t("stats.args"))}</div>
                         <pre class="st-detail-text">${escapeHtml(call.args_text || t("stats.noArgs"))}</pre>
                         <div class="st-call-label">${escapeHtml(t("stats.result"))}</div>
                         <pre class="st-detail-text">${escapeHtml(
                           call.result_text || call.error || t("stats.noResult"),
                         )}</pre>
                         ${
                           call.subtools.length
                             ? `<div class="st-call-label">${escapeHtml(t("stats.subcall"))}</div>${call.subtools
                                 .map(
                                   (sub) =>
                                     `<pre class="st-detail-text is-sub">${escapeHtml(
                                       `${sub.name} · ${sub.result_text}`,
                                     )}</pre>`,
                                 )
                                 .join("")}`
                             : ""
                         }
                        </details>`,
                    )
                    .join("")}</div>`
                : ""
            }`;
    return `
      <div class="st-detail-head">
        <span class="st-detail-title">${escapeHtml(step.label)}</span>
        <span class="st-detail-meta">${escapeHtml(t("stats.stepMeta", { n: step.step_index, status: step.status || "—" }))}</span>
      </div>
      ${body || `<pre class="st-detail-text">${escapeHtml(step.detail || t("stats.noDetail"))}</pre>`}`;
  }

  private bindRows(): void {
    this.root.querySelectorAll<HTMLElement>("[data-st-toggle-turn]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        const key = button.dataset.stToggleTurn;
        if (!key) return;
        const latest = this.payload.stats.by_turn.at(-1);
        const open = this.turnOpen(key, latest !== undefined && turnKey(latest) === key);
        this.state.overrides.set(key, !open);
        this.render();
      });
    });
    this.root.querySelectorAll<HTMLElement>("[data-st-toggle-step]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        const index = Number(button.dataset.stToggleStep);
        if (!Number.isFinite(index)) return;
        if (this.state.openSteps.has(index)) {
          this.state.openSteps.delete(index);
          this.render();
          return;
        }
        this.state.openSteps.add(index);
        this.render();
        if (!this.details.has(index)) void this.loadDetail(index);
      });
    });
    this.root.querySelectorAll<HTMLElement>("[data-st-step]").forEach((row) => {
      row.addEventListener("click", (event) => {
        if ((event.target as Element | null)?.closest?.("button")) return;
        const index = Number(row.dataset.stStep);
        if (!Number.isFinite(index)) return;
        if (this.state.openSteps.has(index)) {
          this.state.openSteps.delete(index);
          this.render();
          return;
        }
        this.state.openSteps.add(index);
        this.render();
        if (!this.details.has(index)) void this.loadDetail(index);
      });
    });
    this.root.querySelectorAll<HTMLElement>("[data-st-filter]").forEach((button) => {
      button.addEventListener("click", () => {
        const key = button.dataset.stFilter;
        const name = button.dataset.stFilterName;
        if (!key || !name) return;
        const current = this.state.stepFilters.get(key) ?? null;
        this.state.stepFilters.set(key, current === name ? null : name);
        this.render();
      });
    });
    this.root.querySelectorAll<HTMLElement>("[data-st-clear-filter]").forEach((button) => {
      button.addEventListener("click", () => {
        const key = button.dataset.stClearFilter;
        if (!key) return;
        this.state.stepFilters.set(key, null);
        this.render();
      });
    });
    this.root.querySelectorAll<HTMLElement>("[data-st-step-mode]").forEach((button) => {
      button.addEventListener("click", () => {
        const key = button.dataset.stStepMode;
        if (!key) return;
        this.state.stepModes.set(key, button.dataset.stMode === "all" ? "all" : "tail");
        this.render();
      });
    });
    this.root.querySelector<HTMLElement>("[data-st-older]")?.addEventListener("click", () => {
      this.state.visibleTurns = Math.min(
        this.payload.stats.by_turn.length,
        this.state.visibleTurns + TURN_PAGE,
      );
      this.render();
    });
  }

  private syncToolbar(): void {
    const button = this.root.querySelector<HTMLElement>("[data-st-expand]");
    if (button) {
      button.textContent =
        this.state.expand === "all" ? t("stats.collapseAll") : t("stats.expandAll");
    }
    this.root.querySelectorAll<HTMLElement>("[data-st-context]").forEach((element) => {
      element.classList.toggle(
        "is-active",
        element.dataset.stContext === this.state.contextMode,
      );
    });
    this.root.querySelectorAll<HTMLElement>("[data-st-view]").forEach((element) => {
      const active = element.dataset.stView === this.viewMode;
      element.classList.toggle("is-active", active);
      element.setAttribute("aria-pressed", String(active));
    });
    this.root.querySelectorAll<HTMLElement>("[data-st-turn-only]").forEach((element) => {
      element.hidden = this.viewMode !== "turn";
    });
  }

  /** Follow the cockpit's active session (null = unbound picker). */
  setConversation(conversationId: string | null): void {
    const next = conversationId && conversationId.trim() ? conversationId.trim() : null;
    if (next === this.conversationId) return;
    this.conversationId = next;
    this.payload = emptyTrajectoryPayload();
    this.details.clear();
    this.loadingDetails.clear();
    this.state.overrides.clear();
    this.state.openSteps.clear();
    this.state.stepModes.clear();
    this.state.stepFilters.clear();
    this.state.visibleTurns = TURN_PAGE;
    // Repaint the cleared table immediately; a slow/failed refresh must never
    // leave the previous conversation's rows on screen.
    this.render();
    void this.refresh();
  }


  setProjectRoot(projectRoot: string | null): void {
    if (projectRoot === this.projectRoot) return;
    this.projectRoot = projectRoot;
    this.payload = emptyTrajectoryPayload();
    this.details.clear();
    this.loadingDetails.clear();
    this.state.overrides.clear();
    this.state.openSteps.clear();
    this.state.stepModes.clear();
    this.state.stepFilters.clear();
    this.state.visibleTurns = TURN_PAGE;
    // Repaint immediately; the old project's rows must not survive a slow or
    // failed refresh.
    this.render();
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
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.root.replaceChildren();
  }
}
