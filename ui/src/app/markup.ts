/**
 * HTML markup builders for the inline stage and the detail drawer.
 */

import type { ActionName } from "./shell";
import { deriveIdleState } from "./normalize";
import { nodeElapsed } from "./shell";
import { selectedJob, state } from "./state";
import type { FlowEdge, FlowNode } from "../flow";
import type { Job } from "../model";
import type { OrbState } from "../orbs";
import { AGY_ROOT_ID } from "../flow";
import { cacheTone, diffScopeSummary, escapeHtml, formatCount, formatElapsed, formatPercent, formatTokens, reviewSummary } from "../format";
import { t } from "../i18n";
import { jobElapsed, jobTitle, orbStatusLabel, statusKind, summaryPreview, timeoutNote, vendorLabel } from "../labels";
import { renderOrb } from "../orbs";

export function originOrbState(nodes: readonly FlowNode<Job>[]): OrbState {
  const states = nodes.map((node) => node.orbState);
  if (states.includes("stalled")) return "stalled";
  if (states.includes("failed")) return "failed";
  if (states.includes("slow_warn")) return "slow_warn";
  if (states.includes("executing")) return "executing";
  if (states.includes("thinking")) return "thinking";
  if (states.length && states.every((value) => value === "completed")) return "completed";
  if (states.includes("queued")) return "queued";
  return "completed";
}

export function originMarkup(nodes: readonly FlowNode<Job>[]): string {
  return `
    <div class="origin-node" data-flow-node="${AGY_ROOT_ID}" data-vendor="agy" aria-label="${escapeHtml(t("main.agyScheduler"))}">
      <span class="flow-port port-exit" data-port-node="${AGY_ROOT_ID}" data-port-kind="exit" aria-hidden="true"></span>
      <div class="origin-orb">${renderOrb({ state: originOrbState(nodes), vendor: "agy", size: 40, key: "__agy_root__" })}</div>
      <span class="origin-title mono">AGY</span>
    </div>`;
}

export function workerCardMarkup(node: FlowNode<Job>): string {
  const job = node.latest;
  const kind = statusKind(job.status);
  const idleState = job.idleState ?? deriveIdleState(job.status, node.idleSec, null);
  const title = jobTitle(job);
  const stateClass = job.orbState.replaceAll("_", "-");
  const loopMarkup =
    job.loopHealth === "ok"
      ? `<span class="pill-loop" data-pill-loop hidden></span>`
      : `<span class="pill-loop is-${job.loopHealth}" data-pill-loop>${job.loopHealth === "tripped" ? escapeHtml(t("main.loopTrippedShort")) : escapeHtml(t("main.loopWarningShort"))}</span>`;
  return `
    <article class="worker-pill orb-${stateClass} state-${kind}${idleState === "warn" ? " is-slow" : ""}${idleState === "stalled" ? " is-stalled" : ""}" data-flow-node="${escapeHtml(node.id)}" data-job-id="${escapeHtml(job.id)}" data-vendor="${job.vendor}" data-orb-state="${job.orbState}" tabindex="0" role="button" aria-label="${escapeHtml(t("main.viewJob", { title }))}" title="${escapeHtml(title)}">
      <span class="flow-port port-entry" data-port-node="${escapeHtml(node.id)}" data-port-kind="entry" aria-hidden="true"></span>
      <span class="flow-port port-exit" data-port-node="${escapeHtml(node.id)}" data-port-kind="exit" aria-hidden="true"></span>
      <div class="pill-orb">${renderOrb({ state: job.orbState, vendor: job.vendor, provider: job.modelProvider, size: 38, key: job.id })}</div>
      <div class="pill-copy">
        <span class="pill-status mono"><i class="status-dot" aria-hidden="true"></i><span data-pill-status-text>${escapeHtml(orbStatusLabel(job))}</span></span>
        <span class="pill-meta mono"><span data-pill-vendor>${escapeHtml(vendorLabel(job.vendor))}</span><span class="pill-sep" aria-hidden="true"> · </span><span data-live-elapsed="node:${escapeHtml(node.id)}">${escapeHtml(formatElapsed(nodeElapsed(node)))}</span></span>
      </div>
      <span class="pill-flags">${loopMarkup}</span>
    </article>`;
}

export function nodeTiers(nodes: readonly FlowNode<Job>[]): string {
  const byDepth = new Map<number, FlowNode<Job>[]>();
  for (const node of nodes) byDepth.set(node.depth, [...(byDepth.get(node.depth) ?? []), node]);
  return [...byDepth.entries()]
    .sort(([left], [right]) => left - right)
    .map(
      ([depth, column]) => `
        <section class="flow-tier" data-depth="${depth}" aria-label="${escapeHtml(t("main.collabLayer", { n: depth + 1 }))}">
          <div class="tier-grid">${column.map(workerCardMarkup).join("")}</div>
        </section>`,
    )
    .join("");
}

export function emptyMarkup(): string {
  return `
    <div class="canvas-empty">
      <div class="empty-orb">${renderOrb({ state: "queued", vendor: "agy", size: 64, key: "__empty__" })}</div>
      <p class="empty-title">${escapeHtml(t("main.noCollabTasks"))}</p>
      <span class="empty-hint mono">AGY · standby</span>
    </div>`;
}

export function flowScrollMarkup(nodes: readonly FlowNode<Job>[]): string {
  return `
    <div class="flow-scroll">
      ${originMarkup(nodes)}
      <div class="flow-tiers" aria-label="${escapeHtml(t("main.collabNodes"))}">${nodeTiers(nodes)}</div>
    </div>`;
}

/** Ordered, structural identity of what is mounted; changes here require a rebuild. */
export function topologyKeyFor(nodes: readonly FlowNode<Job>[], edges: readonly FlowEdge[]): string {
  return `${nodes.map((node) => `${node.id}:${node.depth}`).join(",")}|${edges.map((edge) => `${edge.id}:${edge.kind}`).join(",")}`;
}

export function changedFileCount(job: Job): number {
  return job.changedFiles.length;
}

export function actionMarkup(job: Job): string {
  const buttons: string[] = [];
  const button = (action: ActionName, label: string, quiet = false) => {
    const key = `${job.id}:${action}`;
    const armed = state.armedAction === key;
    const busy = state.busyActions.has(key);
    return `<button class="drawer-action${quiet ? " quiet" : ""}${armed ? " armed" : ""}" type="button" data-action="${action}" data-job-id="${escapeHtml(job.id)}" ${busy ? "disabled" : ""}>${busy ? t("main.drawer.processing") : armed ? t("main.drawer.confirmAgain") : label}</button>`;
  };
  const kind = statusKind(job.status);
  if (kind === "running") buttons.push(button("cancel", t("main.drawer.cancel"), true));
  if (job.worktreeStatus === "isolated" && (kind === "done" || kind === "issues")) {
    if (kind === "done") buttons.push(button("merge_worktree", t("main.drawer.merge")));
    buttons.push(button("cleanup_worktree", t("main.drawer.cleanup"), true));
  }
  return buttons.join("");
}

export function crossReviewMarkup(job: Job): string {
  const kind = statusKind(job.status);
  if (kind !== "done" || job.role.toLowerCase() !== "implementer") return "";
  if (job.verification?.review?.crossReviewed || !state.hostCapabilities?.message) return "";
  const busy = state.busyActions.has(`${job.id}:cross_review`);
  return `<button class="drawer-action" type="button" data-request-review="${escapeHtml(job.id)}" ${busy ? "disabled" : ""}>${busy ? t("main.drawer.requesting") : t("main.drawer.crossReview")}</button>`;
}

/** Objective diff facts + optional review linkage — never a pass/fail badge. */
export function drawerFactsMarkup(job: Job): string {
  const scope = diffScopeSummary(job.verification);
  const review = reviewSummary(job.verification);
  const facts = [
    scope ? `<span class="drawer-fact" data-drawer-scope>${escapeHtml(scope)}</span>` : "",
    review ? `<span class="drawer-fact" data-drawer-review>${escapeHtml(review)}</span>` : "",
  ].filter(Boolean);
  return facts.join("");
}

export function drawerHealthMarkup(job: Job): string {
  const telemetry = job.telemetry;
  const facts = drawerFactsMarkup(job);
  return `
    <section class="drawer-section drawer-health" data-drawer-health>
      <div class="drawer-health-head">
        <span class="section-label">Health &amp; Evidence</span>
      </div>
      <div class="drawer-health-grid mono">
        <div><span>Tokens</span><strong data-drawer-tel="tokens">${telemetry?.hasData ? formatTokens(telemetry.totalTokens) : "—"}</strong></div>
        <div><span>Cache</span><strong class="tone-${cacheTone(telemetry?.cacheHitRate ?? null)}" data-drawer-tel="cache">${telemetry?.hasData ? formatPercent(telemetry.cacheHitRate) : "—"}</strong></div>
        <div><span>Turns</span><strong data-drawer-tel="turns">${telemetry?.hasData ? formatCount(telemetry.turns) : "—"}</strong></div>
        <div><span>Errors</span><strong data-drawer-tel="errors">${telemetry?.hasData ? formatCount(telemetry.totalErrors) : "—"}</strong></div>
      </div>
      <div class="drawer-facts" data-drawer-facts>${facts}</div>
      <div class="drawer-loop ${job.loopHealth === "tripped" ? "is-tripped" : "is-warning"}" data-drawer-loop ${job.loopHealth === "ok" ? "hidden" : ""}>${escapeHtml(job.loopWarningReason || (job.loopHealth === "tripped" ? t("main.loopTripped") : t("main.loopWarning")))}</div>
    </section>`;
}

export function retryMarkup(job: Job): string {
  if (statusKind(job.status) === "running") return "";
  if (!state.hostCapabilities?.message) return "";
  const busy = state.busyActions.has(`${job.id}:retry`);
  return `<button class="drawer-action" type="button" data-retry-job="${escapeHtml(job.id)}" ${busy ? "disabled" : ""}>${busy ? t("main.drawer.retrying") : t("main.drawer.retry")}</button>`;
}

export function drawerMarkup(): string {
  const job = selectedJob();
  if (!state.drawerOpen || !job) return "";
  const title = jobTitle(job);
  const stateClass = job.orbState.replaceAll("_", "-");
  const files = changedFileCount(job);
  const idleText = job.status === "running" ? `${formatElapsed(job.idleSec)} idle` : "—";
  const note = timeoutNote(job);
  const actions = `${actionMarkup(job)}${crossReviewMarkup(job)}${retryMarkup(job)}`;
  return `
    <div class="drawer-layer" data-drawer-layer>
      <button class="drawer-backdrop" type="button" data-close-drawer aria-label="${escapeHtml(t("main.drawer.close"))}"></button>
      <aside class="detail-drawer" id="detail-drawer" role="dialog" aria-modal="false" aria-labelledby="drawer-title">
        <header class="drawer-head">
          <div class="drawer-orb">${renderOrb({ state: job.orbState, vendor: job.vendor, provider: job.modelProvider, size: 40, key: `drawer:${job.id}` })}</div>
          <div class="drawer-heading">
            <div class="drawer-eyebrow mono" data-drawer-eyebrow>${escapeHtml([vendorLabel(job.vendor), job.modelLabel].filter(Boolean).join(" · "))}</div>
            <h2 id="drawer-title" data-drawer-title>${escapeHtml(title)}</h2>
            <span class="drawer-badge mono orb-${stateClass}" data-drawer-badge>${escapeHtml(orbStatusLabel(job))}</span>
          </div>
          <button class="drawer-close" type="button" data-close-drawer aria-label="${escapeHtml(t("main.drawer.close"))}">×</button>
        </header>
        <div class="drawer-scroll" id="drawer-scroll">
          <div class="drawer-meta-grid mono">
            <div class="meta-cell"><span class="meta-label">Orb</span><span class="meta-value" data-meta="state">${escapeHtml(job.orbState.replaceAll("_", " "))}</span></div>
            <div class="meta-cell"><span class="meta-label">Elapsed</span><span class="meta-value" data-meta="elapsed">${escapeHtml(formatElapsed(jobElapsed(job)))}</span></div>
            <div class="meta-cell"><span class="meta-label">Idle</span><span class="meta-value" data-meta="idle">${escapeHtml(idleText)}</span></div>
            <div class="meta-cell"><span class="meta-label">Files</span><span class="meta-value" data-meta="files">${files}</span></div>
          </div>
          ${drawerHealthMarkup(job)}
          <div class="drawer-note" data-drawer-note${note ? "" : " hidden"}>${escapeHtml(note)}</div>
          <section class="drawer-section">
            <span class="section-label">Summary</span>
            <p class="detail-prose drawer-summary-preview" data-drawer-summary>${escapeHtml(summaryPreview(job))}</p>
          </section>
          <div class="intervention-row" data-actions>${actions}</div>
        </div>
      </aside>
    </div>`;
}

export function bannerMarkup(): string {
  if (state.toolError) return `<div class="canvas-banner danger" role="alert">${escapeHtml(state.toolError)}</div>`;
  if (state.notice) return `<div class="canvas-banner ${state.noticeKind}" role="status">${escapeHtml(state.notice)}</div>`;
  return "";
}
