/**
 * Top-level render/refresh, the detail drawer and transient banner copy.
 *
 * `boot.ts` explicitly calls `registerPainter()` once during initialization so
 * lower layers can invalidate the view through `requestFullRender()` /
 * `requestRefresh()` without importing the renderer (which would create a
 * cycle). Registration is idempotent and does not run at module load.
 */

import { actionMarkup, changedFileCount, crossReviewMarkup, drawerFactsMarkup, drawerMarkup, retryMarkup } from "./markup";
import { sidePanelView } from "./session";
import { root, setPainter } from "./shell";
import { captureFocus, ensureShell, patchBanner, restoreFocus, restoreView, saveView, setClass, setText, syncStage } from "./stage";
import { graph, selectedJob, state, ui } from "./state";
import { cacheTone, formatCount, formatElapsed, formatPercent, formatTokens } from "../format";
import { t } from "../i18n";
import { jobElapsed, jobTitle, orbStatusLabel, summaryPreview, timeoutNote, vendorLabel } from "../labels";
import { mountOrbs, updateOrb } from "../orbs";
import { SidePanel } from "../sidePanel";

export function renderDrawer(): void {
  // The drawer is absolutely positioned inside the shell, so it never changes card height.
  const mountPoint = root.querySelector("#drawer-mount") ?? root;
  const existing = root.querySelector<HTMLElement>("[data-drawer-layer]");
  const job = selectedJob();
  if (!state.drawerOpen || !job) {
    if (existing) existing.remove();
    ui.drawerJobId = "";
    return;
  }
  const drawer = existing?.querySelector<HTMLElement>(".detail-drawer");
  if (existing && drawer && ui.drawerJobId === job.id) {
    // Same job: patch fields in place, keeping the live orb canvas and scroll offset.
    const stateClass = job.orbState.replaceAll("_", "-");
    const files = changedFileCount(job);
    setText(drawer.querySelector("[data-drawer-eyebrow]"), [vendorLabel(job.vendor), job.modelLabel].filter(Boolean).join(" · "));
    setText(drawer.querySelector("[data-drawer-title]"), jobTitle(job));
    const badge = drawer.querySelector<HTMLElement>("[data-drawer-badge]");
    setClass(badge, `drawer-badge mono orb-${stateClass}`);
    setText(badge, orbStatusLabel(job));
    setText(drawer.querySelector('[data-meta="state"]'), job.orbState.replaceAll("_", " "));
    setText(drawer.querySelector('[data-meta="elapsed"]'), formatElapsed(jobElapsed(job)));
    setText(
      drawer.querySelector('[data-meta="idle"]'),
      job.status === "running" ? `${formatElapsed(job.idleSec)} idle` : "—",
    );
    setText(drawer.querySelector('[data-meta="files"]'), String(files));
    const note = timeoutNote(job);
    const noteEl = drawer.querySelector<HTMLElement>("[data-drawer-note]");
    if (noteEl) {
      noteEl.hidden = !note;
      setText(noteEl, note);
    }
    setText(drawer.querySelector("[data-drawer-summary]"), summaryPreview(job));
    const telemetry = job.telemetry;
    setText(
      drawer.querySelector('[data-drawer-tel="tokens"]'),
      telemetry?.hasData ? formatTokens(telemetry.totalTokens) : "—",
    );
    const cacheEl = drawer.querySelector<HTMLElement>('[data-drawer-tel="cache"]');
    if (cacheEl) {
      setText(cacheEl, telemetry?.hasData ? formatPercent(telemetry.cacheHitRate) : "—");
      setClass(cacheEl, `tone-${cacheTone(telemetry?.cacheHitRate ?? null)}`);
    }
    setText(
      drawer.querySelector('[data-drawer-tel="turns"]'),
      telemetry?.hasData ? formatCount(telemetry.turns) : "—",
    );
    setText(
      drawer.querySelector('[data-drawer-tel="errors"]'),
      telemetry?.hasData ? formatCount(telemetry.totalErrors) : "—",
    );
    const factsHtml = drawerFactsMarkup(job);
    const chipsEl = drawer.querySelector<HTMLElement>("[data-drawer-facts]");
    if (chipsEl && chipsEl.innerHTML !== factsHtml) chipsEl.innerHTML = factsHtml;
    const loopEl = drawer.querySelector<HTMLElement>("[data-drawer-loop]");
    if (loopEl) {
      loopEl.hidden = job.loopHealth === "ok";
      loopEl.className =
        job.loopHealth === "tripped" ? "drawer-loop is-tripped" : "drawer-loop is-warning";
      setText(
        loopEl,
        job.loopWarningReason ||
        (job.loopHealth === "tripped" ? t("main.loopTripped") : t("main.loopWarning")),
      );
    }
    const actionsEl = drawer.querySelector("[data-actions]");
    const actionsHtml = `${actionMarkup(job)}${crossReviewMarkup(job)}${retryMarkup(job)}`;
    if (actionsEl && actionsEl.innerHTML !== actionsHtml) actionsEl.innerHTML = actionsHtml;
    const orb = drawer.querySelector<HTMLCanvasElement>("canvas[data-orb]");
    if (orb) updateOrb(orb, { orbState: job.orbState, vendor: job.vendor, modelProvider: job.modelProvider });
    return;
  }
  root.querySelectorAll("[data-drawer-layer]").forEach((element) => element.remove());
  mountPoint.insertAdjacentHTML("beforeend", drawerMarkup());
  ui.drawerJobId = job.id;
  mountOrbs(root.querySelector<HTMLElement>("[data-drawer-layer]") ?? root);
}

export function render(): void {
  saveView();
  const focus = captureFocus();
  document.body.dataset.surface = state.surface;
  ui.flowRouter?.dispose();
  ui.flowRouter = null;
  ui.sidePanel?.dispose();
  ui.sidePanel = null;
  ui.mountedNodes = new Map();
  ui.topologyKey = "";
  ui.drawerJobId = "";
  ui.bannerHtml = "";
  ui.renderedSurface = state.surface;
  root.innerHTML = "";
  if (state.surface === "side_panel") {
    root.classList.remove("drawer-open");
    ui.sidePanel = new SidePanel(root);
    ui.sidePanel.update(sidePanelView());
    return;
  }
  ensureShell();
  const shell = root.querySelector<HTMLElement>(".app-shell");
  const stage = root.querySelector<HTMLElement>("#canvas-stage");
  if (!shell || !stage) return;
  patchBanner(shell);
  const { nodes, edges } = graph();
  syncStage(stage, nodes, edges);
  renderDrawer();
  syncDrawerClass();
  restoreView();
  restoreFocus(focus);
}

/** In-place update used by polling: never touches shell/scroll unless topology changed. */
export function refreshView(): void {
  if (ui.renderedSurface !== state.surface) {
    render();
    return;
  }
  if (state.surface === "side_panel") {
    if (!ui.sidePanel) {
      render();
      return;
    }
    ui.sidePanel.update(sidePanelView());
    return;
  }
  const focus = captureFocus();
  const { shell, stage } = ensureShell();
  patchBanner(shell);
  const { nodes, edges } = graph();
  syncStage(stage, nodes, edges);
  renderDrawer();
  syncDrawerClass();
  restoreFocus(focus);
}

/** Mark the shell while the inline drawer is open so the flow area can contract. */
export function syncDrawerClass(): void {
  root.classList.toggle("drawer-open", state.drawerOpen && Boolean(selectedJob()));
}

let painterRegistered = false;

/**
 * Register the render invalidation channel exactly once.
 *
 * `requestFullRender()` and `requestRefresh()` from lower layers reach these
 * identical implementations, so state/transport/session never import the
 * renderer. `boot.ts` calls this explicitly during startup; the guard keeps a
 * defensive second call from swapping in a duplicate closure.
 */
export function registerPainter(): void {
  if (painterRegistered) return;
  painterRegistered = true;
  setPainter((mode) => {
    if (mode === "full") render();
    else refreshView();
  });
}
