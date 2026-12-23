/**
 * Read-only floating hover popover live Preact mounts and viewport-clamped
 * positioning for Star Map nodes and the Brain Orb.
 */

import { h, render } from "preact";
import {
  ContextPopover,
  NodePopover,
} from "../../components/starmap/NodePopover";
import type { CockpitContext, CockpitNode } from "../cockpitContract";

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

export function mountContextPopover(
  container: HTMLElement,
  context: CockpitContext,
  standbyActivatable = false,
): () => void {
  render(h(ContextPopover, { context, standbyActivatable }), container);
  return () => render(null, container);
}

export function mountNodePopover(
  container: HTMLElement,
  base: CockpitNode,
  node: CockpitNode,
  pending: boolean,
): () => void {
  render(h(NodePopover, { base, node, pending }), container);
  return () => render(null, container);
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
  const height = popRect.height || 140;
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
