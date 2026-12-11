/**
 * Inline shell mounting, orb stage reconciliation, banner syncing,
 * focus/scroll preservation and idempotent DOM attribute patching.
 */

import { bannerMarkup, emptyMarkup, flowScrollMarkup, originOrbState, topologyKeyFor } from "./markup";
import { deriveIdleState } from "./normalize";
import { nodeElapsed, root } from "./shell";
import { scopedBatches, state, ui } from "./state";
import { AGY_ROOT_ID, mountFlowRouter } from "../flow";
import type { FlowEdge, FlowNode } from "../flow";
import { cacheTone, escapeHtml, formatCount, formatElapsed, formatPercent, formatTokens, normalizeRate } from "../format";
import { t } from "../i18n";
import { jobTitle, orbStatusLabel, statusKind, vendorLabel } from "../labels";
import type { Job } from "../model";
import { mountOrbs, updateOrb } from "../orbs";

export function captureFocus(): FocusSnapshot | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    return {
      selector: active.id ? `#${CSS.escape(active.id)}` : "",
      value: active.value,
      start: active.selectionStart,
      end: active.selectionEnd,
    };
  }
  return active.id ? { selector: `#${CSS.escape(active.id)}`, value: "", start: null, end: null } : null;
}

export interface FocusSnapshot {
  selector: string;
  value: string;
  start: number | null;
  end: number | null;
}

export function restoreFocus(focus: FocusSnapshot | null): void {
  if (!focus?.selector) return;
  const element = root.querySelector<HTMLElement>(focus.selector);
  if (!element) return;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    if (element.value !== focus.value) element.value = focus.value;
    element.focus({ preventScroll: true });
    if (focus.start !== null && focus.end !== null) element.setSelectionRange(focus.start, focus.end);
  } else {
    element.focus({ preventScroll: true });
  }
}

export function saveView(): void {
  ui.previousView = {
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    drawerScroll: root.querySelector<HTMLElement>("#drawer-scroll")?.scrollTop ?? 0,
  };
}

export function restoreView(): void {
  if (!ui.previousView) return;
  window.scrollTo(ui.previousView.scrollX, ui.previousView.scrollY);
  const drawer = root.querySelector<HTMLElement>("#drawer-scroll");
  if (drawer) drawer.scrollTop = ui.previousView.drawerScroll;
}

export function setText(element: Element | null, text: string): void {
  if (element && element.textContent !== text) element.textContent = text;
}

export function setClass(element: Element | null, className: string): void {
  if (element && element.className !== className) element.className = className;
}

export function inlineBatchTitle(): string {
  if (state.batchScope === "all") return t("main.allBatches");
  return (
    scopedBatches().find((batch) => batch.id === state.activeBatchId)?.title ||
    state.activeProject.projectName ||
    "GeminIron"
  );
}

export function inlineHealthMicro(): { text: string; tone: "good" | "warn" | "bad" | "muted" } {
  const health = state.dashboard?.healthSummary;
  if (!health) return { text: "", tone: "muted" };
  if (health.loopTrippedJobs > 0) {
    return { text: t("main.health.tripped", { n: health.loopTrippedJobs }), tone: "bad" };
  }
  if (health.warningJobs > 0) {
    return { text: t("main.health.warning", { n: health.warningJobs }), tone: "warn" };
  }
  const rate = normalizeRate(health.cacheHitRate);
  if (health.totalTokens > 0) {
    return {
      text: t("main.health.cache", {
        pct: formatPercent(rate),
        tokens: formatTokens(health.totalTokens),
      }),
      tone: cacheTone(rate),
    };
  }
  return { text: t("main.health.jobs", { n: formatCount(health.totalJobs) }), tone: "good" };
}

export function inlineHeaderMarkup(): string {
  const health = inlineHealthMicro();
  return `
    <header class="inline-header">
      <span class="inline-batch-title" data-inline-title title="${escapeHtml(inlineBatchTitle())}">${escapeHtml(inlineBatchTitle())}</span>
      <span class="granularity-pill mono" data-inline-granularity>${escapeHtml(state.dashboard?.granularity ?? "balanced")}</span>
      <span class="inline-health tone-${health.tone}" data-inline-health${health.text ? "" : " hidden"}>${escapeHtml(health.text)}</span>
    </header>`;
}

export function patchInlineHeader(shell: HTMLElement): void {
  const title = inlineBatchTitle();
  const titleEl = shell.querySelector<HTMLElement>("[data-inline-title]");
  if (titleEl) {
    setText(titleEl, title);
    if (titleEl.getAttribute("title") !== title) titleEl.setAttribute("title", title);
  }
  setText(shell.querySelector("[data-inline-granularity]"), state.dashboard?.granularity ?? "balanced");
  const health = inlineHealthMicro();
  const healthEl = shell.querySelector<HTMLElement>("[data-inline-health]");
  if (healthEl) {
    healthEl.hidden = !health.text;
    setText(healthEl, health.text);
    setClass(healthEl, `inline-health tone-${health.tone}`);
  }
}

export function ensureShell(): { shell: HTMLElement; stage: HTMLElement } {
  let shell = root.querySelector<HTMLElement>(".app-shell");
  if (!shell) {
    root.innerHTML = `<div class="app-shell">${inlineHeaderMarkup()}<button class="refresh-btn" type="button" data-refresh-now aria-label="${escapeHtml(t("main.refresh"))}" title="${escapeHtml(t("main.refresh"))}">↻</button><div class="canvas-banner-slot"></div><main class="aux-stage" id="canvas-stage"><svg class="flow-lines" aria-hidden="true" preserveAspectRatio="none"></svg></main><div id="drawer-mount"></div></div>`;
    shell = root.querySelector<HTMLElement>(".app-shell");
  }
  const stage = root.querySelector<HTMLElement>("#canvas-stage");
  if (!shell || !stage) throw new Error("GeminIron shell could not be mounted");
  if (!ui.flowRouter) ui.flowRouter = mountFlowRouter(stage, []);
  patchInlineHeader(shell);
  return { shell, stage };
}

export function patchBanner(shell: HTMLElement): void {
  const slot = shell.querySelector<HTMLElement>(".canvas-banner-slot");
  if (!slot) return;
  const markup = bannerMarkup();
  if (ui.bannerHtml !== markup) {
    ui.bannerHtml = markup;
    slot.innerHTML = markup;
  }
}

export function nodeClassFor(node: FlowNode<Job>): string {
  const job = node.latest;
  const kind = statusKind(job.status);
  const idleState = job.idleState ?? deriveIdleState(job.status, node.idleSec, null);
  const stateClass = job.orbState.replaceAll("_", "-");
  return `worker-pill orb-${stateClass} state-${kind}${idleState === "warn" ? " is-slow" : ""}${idleState === "stalled" ? " is-stalled" : ""}`;
}

export function applyNodeState(node: FlowNode<Job>): void {
  const job = node.latest;
  const mounted = ui.mountedNodes.get(node.id);
  if (!mounted) return;
  const element = mounted.element;
  const title = jobTitle(job);
  const className = nodeClassFor(node);
  if (element.className !== className) element.className = className;
  if (element.dataset.jobId !== job.id) element.dataset.jobId = job.id;
  if (element.dataset.vendor !== job.vendor) element.dataset.vendor = job.vendor;
  if (element.dataset.orbState !== job.orbState) element.dataset.orbState = job.orbState;
  const aria = t("main.viewJob", { title });
  if (element.getAttribute("aria-label") !== aria) element.setAttribute("aria-label", aria);
  if (element.getAttribute("title") !== title) element.setAttribute("title", title);
  setText(mounted.statusEl, orbStatusLabel(job));
  if (mounted.metaEl) setText(mounted.metaEl, vendorLabel(job.vendor));
  setText(element.querySelector<HTMLElement>("[data-live-elapsed]"), formatElapsed(nodeElapsed(node)));
  if (mounted.loopEl) {
    mounted.loopEl.hidden = job.loopHealth === "ok";
    mounted.loopEl.className =
      job.loopHealth === "tripped"
        ? "pill-loop is-tripped"
        : job.loopHealth === "warning"
          ? "pill-loop is-warning"
          : "pill-loop";
    mounted.loopEl.textContent =
      job.loopHealth === "tripped"
        ? t("main.loopTrippedShort")
        : job.loopHealth === "warning"
          ? t("main.loopWarningShort")
          : "";
  }
  if (mounted.orb) {
    updateOrb(mounted.orb, {
      orbState: job.orbState,
      vendor: job.vendor,
      modelProvider: job.modelProvider,
    });
  }
}

export function rebuildStage(stage: HTMLElement, nodes: readonly FlowNode<Job>[]): void {
  const scroll = stage.querySelector<HTMLElement>(".flow-scroll");
  if (scroll) scroll.remove();
  stage.querySelectorAll(".canvas-empty").forEach((element) => element.remove());
  ui.mountedNodes = new Map();
  if (!nodes.length) {
    stage.insertAdjacentHTML("beforeend", emptyMarkup());
    mountOrbs(stage);
    return;
  }
  stage.insertAdjacentHTML("beforeend", flowScrollMarkup(nodes));
  const origin = stage.querySelector<HTMLElement>(".origin-node");
  if (origin) {
    ui.mountedNodes.set(AGY_ROOT_ID, {
      id: AGY_ROOT_ID,
      element: origin,
      orb: origin.querySelector<HTMLCanvasElement>("canvas[data-orb]"),
      statusEl: null,
      metaEl: null,
      loopEl: null,
    });
  }
  for (const node of nodes) {
    const card = stage.querySelector<HTMLElement>(`[data-flow-node="${CSS.escape(node.id)}"]`);
    if (!(card instanceof HTMLElement)) continue;
    ui.mountedNodes.set(node.id, {
      id: node.id,
      element: card,
      orb: card.querySelector<HTMLCanvasElement>("canvas[data-orb]"),
      statusEl: card.querySelector<HTMLElement>("[data-pill-status-text]"),
      metaEl: card.querySelector<HTMLElement>("[data-pill-vendor]"),
      loopEl: card.querySelector<HTMLElement>("[data-pill-loop]"),
    });
  }
  mountOrbs(stage);
}

export function patchOrigin(nodes: readonly FlowNode<Job>[]): void {
  const origin = ui.mountedNodes.get(AGY_ROOT_ID);
  if (!origin?.orb) return;
  updateOrb(origin.orb, { orbState: originOrbState(nodes), vendor: "agy" });
}

export function syncStage(stage: HTMLElement, nodes: readonly FlowNode<Job>[], edges: readonly FlowEdge[]): void {
  const nextTopology = topologyKeyFor(nodes, edges);
  // Rebuild only when the visible node/edge identity changes. Orbital state
  // changes patch in place, so a tick never tears down a canvas or an SVG path.
  if (nextTopology !== ui.topologyKey) {
    ui.topologyKey = nextTopology;
    rebuildStage(stage, nodes);
    ui.flowRouter?.dispose();
    ui.flowRouter = mountFlowRouter(stage, edges);
    return;
  }
  // Zero-flicker path: patch every visible node in place, then patch edge states.
  patchOrigin(nodes);
  for (const node of nodes) applyNodeState(node);
  ui.flowRouter?.update(edges);
}
