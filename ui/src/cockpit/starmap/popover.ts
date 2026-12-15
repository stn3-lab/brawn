/**
 * Read-only floating hover popover markup and viewport-clamped positioning
 * for Star Map nodes and the Brain Orb.
 */

import { modelDisplayName } from "../../orbFamily";
import { contextBucketLabel, t } from "../../i18n";
import { failureBannerMarkup } from "../failureDiagnostics";
import type { CockpitContext, CockpitNode } from "../cockpitContract";
import {
  cacheText,
  compactTokenText,
  esc,
  formatElapsed,
  statusLabel,
  toneFor,
} from "./markup";

export function currentAttempt(node: CockpitNode): { node: CockpitNode; index: number } {
  const attempts = node.attempts;
  if (attempts.length <= 1) return { node, index: 0 };
  const index = attempts.length - 1;
  const attempt = attempts[index];
  if (!attempt) return { node, index };
  return {
    node: {
      ...node,
      jobId: attempt.jobId,
      status: attempt.status,
      tone: attempt.tone,
      pill: attempt.pill,
      orbState: attempt.orbState,
      provider: attempt.provider,
      model: attempt.model,
      elapsedSec: attempt.elapsedSec,
      activity: attempt.activity,
      review: attempt.review,
      files: attempt.files,
      diffStat: attempt.diffStat,
      summary: attempt.summary,
      finishedAt: attempt.finishedAt,
      failure_code: attempt.failure_code,
      failure_duration_sec: attempt.failure_duration_sec,
      failure_touched_files: attempt.failure_touched_files,
      failure_detail: attempt.failure_detail,
    },
    index,
  };
}

/** Read-only preview heading: no pin, close, or mutation controls. */
function popoverHead(title: string): string {
  return `<div class="gi-pop-head"><strong>${esc(title)}</strong></div>`;
}

function relationshipHtml(nodes: readonly CockpitNode[], node: CockpitNode): string {
  const upstream = node.dependsOn
    .map((id) => nodes.find((candidate) => candidate.id === id))
    .filter((candidate): candidate is CockpitNode => Boolean(candidate));
  const downstream = nodes.filter(
    (candidate) => candidate.id !== node.id && candidate.dependsOn.includes(node.id),
  );
  if (upstream.length === 0 && downstream.length === 0) return "";
  const rows = (items: readonly CockpitNode[], key: string): string =>
    items.length === 0
      ? ""
      : `<div class="gi-pop-rel-group"><span class="gi-pop-section-title">${esc(t(key))}</span>${items
          .map(
            (item) =>
              `<span class="gi-pop-rel"><span>${esc(item.title)}</span><em>${esc(statusLabel(item))}</em></span>`,
          )
          .join("")}</div>`;
  return `<div class="gi-pop-relations">${rows(upstream, "popover.dependsOn")}${rows(downstream, "popover.blocks")}</div>`;
}

export function contextPopoverHtml(context: CockpitContext): string {
  const used = context.totalUsedTokens || context.tokens;
  const pct = Math.max(0, Math.min(100, Math.round(context.usedPct)));
  const tone = pct >= context.criticalPct ? "critical" : pct >= context.warnPct ? "warn" : "calm";
  const buckets =
    context.buckets.length > 0
      ? context.buckets
          .map(
            (bucket) =>
              `<div class="gi-pop-bucket"><span>${esc(contextBucketLabel(bucket))}</span><span class="mono">${compactTokenText(bucket.tokens)}</span><span class="gi-pop-bucket-bar"><i style="width:${Math.min(100, bucket.pct).toFixed(1)}%"></i></span></div>`,
          )
          .join("")
      : `<div class="gi-pop-empty">${esc(t("context.noData"))}</div>`;
  const recommendation =
    pct >= context.warnPct
      ? `<div class="gi-pop-recommend is-${tone}">${esc(pct >= context.criticalPct ? t("context.compactCritical") : t("context.compact"))}</div>`
      : "";
  // TTL is a subtle row/pill only: it must never tint the Brain Orb yellow.
  const ttlValue =
    context.ttlRemainingSec <= 0
      ? esc(t("context.ttlExpired"))
      : context.ttlRemainingSec < 60
        ? `${Math.max(1, Math.round(context.ttlRemainingSec))}s`
        : `${Math.floor(context.ttlRemainingSec / 60)}m${String(Math.floor(context.ttlRemainingSec % 60)).padStart(2, "0")}s`;
  const ttl = context.ttlWarningEnabled
    ? `<div class="gi-pop-kv gi-pop-ttl${context.ttlRisk ? " is-alert" : ""}"><span>${esc(t("context.ttlRemaining"))}</span><strong class="mono">${ttlValue}</strong></div>`
    : "";
  return `${popoverHead(`${t("scorecard.brain")} · ${t("context.used")} ${pct}%`)}
      <div class="gi-pop-kv-grid">
        <div class="gi-pop-kv"><span>${esc(t("context.used"))}</span><strong class="mono">${compactTokenText(used)} / ${compactTokenText(context.windowLimit)}</strong></div>
        <div class="gi-pop-kv"><span>${esc(t("context.warnThreshold"))}</span><strong class="mono">${Math.round(context.warnPct)}%</strong></div>
        <div class="gi-pop-kv"><span>${esc(t("context.criticalThreshold"))}</span><strong class="mono">${Math.round(context.criticalPct)}%</strong></div>
        ${ttl}
      </div>
      <div class="gi-pop-section-title">${esc(t("context.buckets"))}</div>
      <div class="gi-pop-buckets">${buckets}</div>
      ${recommendation}`;
}

export function nodePopoverHtml(
  base: CockpitNode,
  node: CockpitNode,
  nodes: readonly CockpitNode[],
  pending: boolean,
): string {
  const status = statusLabel(node);
  const review = node.review
    ? `<span class="gi-pop-review is-${node.review.status}">${esc(status)}</span>`
    : "";
  const attempts =
    base.attempts.length > 1
      ? `<div class="gi-pop-attempts" title="${esc(t("graph.runsTitle", { n: base.attempts.length }))}"><em class="mono">${esc(t("graph.runs", { n: base.attempts.length }))}</em></div>`
      : "";
  const files = node.files;
  const add = files.reduce((total, file) => total + file.additions, 0);
  const del = files.reduce((total, file) => total + file.deletions, 0);
  const filesSummary = files.length
    ? t("popover.filesSummary", { add, del, n: files.length })
    : t("popover.noFiles");
  return `${popoverHead(base.title)}
      ${failureBannerMarkup(node, "popover")}
      <div class="gi-pop-tags">
        <span class="gi-pill is-${toneFor(node.tone)}">${esc(status)}</span>
        <span class="gi-pop-executor">${esc(node.subtitle || modelDisplayName(node.provider))}</span>
        ${review}
        ${base.attemptCount > 1 ? `<span class="gi-pop-attempt-count mono" title="${esc(t("graph.runsTitle", { n: base.attemptCount }))}">${esc(t("graph.runs", { n: base.attemptCount }))}</span>` : ""}
      </div>
      ${pending ? `<div class="gi-pop-pending"><span class="gi-pop-pending-dot" aria-hidden="true"></span>${esc(t("pending.awaitingShort"))}</div>` : ""}
      <div class="gi-pop-kv-grid">
        <div class="gi-pop-kv"><span>${esc(t("popover.elapsed"))}</span><strong class="mono">${formatElapsed(node.elapsedSec)}</strong></div>
        <div class="gi-pop-kv"><span>${esc(t("popover.tokens"))}</span><strong class="mono">${compactTokenText(node.tokens)}</strong></div>
        <div class="gi-pop-kv"><span>${esc(t("popover.cache"))}</span><strong class="mono">${cacheText(node.cacheHit)}</strong></div>
        <div class="gi-pop-kv"><span>${esc(t("popover.model"))}</span><strong class="mono">${esc(node.model || modelDisplayName(node.provider) || "—")}</strong></div>
      </div>
      ${attempts}
      ${relationshipHtml(nodes, base)}
      <div class="gi-pop-section-title">${esc(t("popover.summary"))}</div>
      <div class="gi-pop-summary">${esc(node.summary || node.activity || t("popover.noSummary"))}</div>
      <div class="gi-pop-files-summary"><span>${esc(t("popover.files"))}</span><span class="mono">${esc(filesSummary)}</span></div>`;
}

export function positionPopoverElement(
  root: HTMLElement,
  popover: HTMLElement,
  anchor: HTMLElement,
): void {
  if (popover.hidden) return;
  const hostRect = root.getBoundingClientRect();
  if (!hostRect.width || !hostRect.height) return;
  const anchorRect = anchor.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const width = popRect.width || 240;
  const height = popRect.height || 200;
  const margin = 8;
  // Clamp against the panel viewport, not just the canvas box: the popover may
  // safely overlay the inbox below the map, but never leave the visible panel.
  const viewportLeft = -hostRect.left + margin;
  const viewportRight = window.innerWidth - hostRect.left - margin;
  const viewportTop = -hostRect.top + margin;
  const viewportBottom = window.innerHeight - hostRect.top - margin;
  let left = anchorRect.left - hostRect.left + anchorRect.width / 2 - width / 2;
  let top = anchorRect.bottom - hostRect.top + 8;
  const maxLeft = Math.max(viewportLeft, viewportRight - width);
  left = Math.min(Math.max(left, viewportLeft), maxLeft);
  if (popover.dataset.popId === "brain") {
    // The Brain popover is read-only and pointer-transparent. Keep it below
    // the orb and let it extend over the graph rather than jumping above and
    // stealing the click target.
    const below = anchorRect.bottom - hostRect.top + margin;
    top = Math.max(viewportTop, below);
    popover.style.maxHeight = `${Math.max(80, viewportBottom - top)}px`;
    popover.style.left = `${left.toFixed(1)}px`;
    popover.style.top = `${top.toFixed(1)}px`;
    return;
  }
  const maxTop = Math.max(viewportTop, viewportBottom - height);
  if (top > maxTop) top = Math.max(viewportTop, anchorRect.top - hostRect.top - height - 8);
  top = Math.min(Math.max(top, viewportTop), maxTop);
  popover.style.maxHeight = "";
  popover.style.left = `${left.toFixed(1)}px`;
  popover.style.top = `${top.toFixed(1)}px`;
}
