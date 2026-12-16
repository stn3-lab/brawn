/**
 * Shared human-readable status label for a CockpitNode across both the
 * Star Map and the Execution Graph (GitGraph).
 */

import { t } from "../i18n";
import type { CockpitNode } from "./cockpitContract";

export function statusLabel(node: CockpitNode): string {
  const attention = node.attention;
  if (attention.active) return t("status.attention");
  if (attention.resolved) {
    if (attention.resolvedBy === "resumed") return t("status.resumed");
    if (attention.resolvedBy === "retry") return t("status.retry");
    if (attention.resolvedBy === "downstream") return t("status.brainFixed");
    if (attention.resolvedBy === "superseded") return t("status.superseded");
    if (attention.resolvedBy === "dismissed") return t("status.archived");
    if (attention.resolvedBy === "brain") return t("status.brainResolved");
    if (attention.resolvedBy === "batch_progressed") {
      return t("status.batchProgressed");
    }
    return t("status.resolved");
  }
  if (node.review?.status === "approved") {
    return node.review.crossReviewed ? t("status.crossApproved") : t("status.approved");
  }
  if (node.review?.status === "rejected") {
    return node.review.crossReviewed ? t("status.crossRejected") : t("status.changesRequested");
  }
  if (node.review?.status === "pending") return t("status.pendingReview");
  if (node.tone === "run") return t("status.running");
  if (node.tone === "verify") return t("status.verifying");
  if (node.tone === "queued") return t("status.queued");
  if (node.tone === "pass") return t("status.succeeded");
  if (node.tone === "fail") return t("status.failed");
  if (node.tone === "warn") return t("status.attention");
  const raw = (node.status || "").toLowerCase();
  if (/cancel/.test(raw)) return t("status.cancelled");
  if (/fail|error/.test(raw)) return t("status.failed");
  if (/done|complete|success/.test(raw)) return t("status.succeeded");
  return node.status || t("common.unknown");
}
