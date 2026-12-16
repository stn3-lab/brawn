/**
 * Brain pulse, hotspot and progress copy derived from objective job evidence.
 */

import { executorBadge } from "../../executorRegistry";
import { t } from "../../i18n";
import { chainRootFor } from "./jobs";
import type { JobView } from "./jobs";
import {
  ACTIVE_TONES, isDone, isFailed, isIdleStalled, isLoopWarning, isRunning,
  latestHealthJobs, reviewDetailText, reviewRejected,
} from "./lifecycle";
import { formatCompact, rec, str, text } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitHotspot, CockpitLifecycle, CockpitNode } from "./types";

export function pulseFor(lifecycle: CockpitLifecycle, jobs: readonly JobView[], nodes: readonly CockpitNode[]): { text: string; tip: string } {
  const workers = nodes.filter((node) => node.col === 1);
  const first =
    jobs.find((j) => j.loopHealth === "tripped") ??
    jobs.find(isFailed) ??
    jobs.find(isIdleStalled) ??
    jobs.find(isLoopWarning) ??
    jobs.find(reviewRejected) ??
    jobs[0];

  if (lifecycle === "tripped") {
    const count = Math.max(1, jobs.filter((j) => isFailed(j) || reviewRejected(j)).length);
    const name = first ? `${executorBadge(first.vendor)} · ${first.title}` : "";
    return {
      text: t("cockpit.pulse.failureText", { n: count, name: name ? ` · ${first?.title ?? ""}` : "" }),
      tip: t("cockpit.pulse.failureTip", { name }),
    };
  }
  if (lifecycle === "warn") {
    const stalled = jobs.filter(isIdleStalled);
    if (stalled.length > 0) {
      const target = stalled[0];
      const idle = formatCompact(target.idleSec);
      return {
        text: t("cockpit.pulse.stalledText", { n: stalled.length, idle, target: ` · ${target.title}` }),
        tip: t("cockpit.pulse.stalledTip", { vendor: executorBadge(target.vendor), title: target.title, idle }),
      };
    }
    const loopWarn = jobs.filter(isLoopWarning);
    if (loopWarn.length > 0) {
      const target = loopWarn[0];
      return {
        text: t("cockpit.pulse.loopText", { n: loopWarn.length, target: ` · ${target.title}` }),
        tip: t("cockpit.pulse.loopTip", { vendor: executorBadge(target.vendor), title: target.title }),
      };
    }
    const reviewJobs = jobs.filter(reviewRejected);
    const target = reviewJobs[0] ?? first;
    return {
      text: t("cockpit.pulse.reviewText", { n: Math.max(1, reviewJobs.length), target: target ? ` · ${target.title}` : "" }),
      tip: target ? t("cockpit.pulse.reviewTip", { detail: reviewDetailText(target) }) : t("cockpit.pulse.reviewTipNone"),
    };
  }
  if (lifecycle === "running") {
    const n = jobs.filter(isRunning).length || workers.length;
    return { text: t("cockpit.pulse.runningText", { n }), tip: t("cockpit.pulse.runningTip", { n }) };
  }
  if (lifecycle === "done") {
    return { text: t("cockpit.pulse.doneText", { n: jobs.filter(isDone).length || workers.length }), tip: t("cockpit.pulse.doneTip") };
  }
  return { text: t("cockpit.pulse.idleText"), tip: t("cockpit.pulse.idleTip") };
}

function hotspotFor(jobs: readonly JobView[], nodes?: readonly CockpitNode[]): CockpitHotspot | null {
  let candidates = latestHealthJobs(jobs);
  if (nodes && nodes.length > 0) {
    const byId = new Map(jobs.map((j) => [j.id, j]));
    // Only surface a hotspot while its folded chain still has open attention.
    candidates = candidates.filter((j) => {
      const root = chainRootFor(j, byId);
      return nodes.find((n) => n.id === root || n.jobId === j.id)?.attention.active !== false;
    });
  }
  const make = (job: JobView, danger: boolean, copy: string): CockpitHotspot => ({ jobId: job.id, danger, title: job.title, text: copy });
  const failed = candidates.find((j) => j.loopHealth === "tripped") ?? candidates.find(isFailed) ?? candidates.find(reviewRejected);
  if (failed) {
    const reason =
      failed.loopHealth === "tripped"
        ? t("cockpit.failureReason.tripped")
        : reviewRejected(failed)
          ? t("cockpit.failureReason.review", { detail: reviewDetailText(failed) })
          : t("cockpit.failureReason.failed");
    return make(failed, true, t("cockpit.failureTip.failed", { vendor: executorBadge(failed.vendor), title: failed.title, reason }));
  }
  const stalled = candidates.find(isIdleStalled);
  if (stalled) {
    return make(stalled, false, t("cockpit.failureTip.stalled", { vendor: executorBadge(stalled.vendor), title: stalled.title, idle: formatCompact(stalled.idleSec) }));
  }
  const loopWarn = candidates.find(isLoopWarning);
  return loopWarn ? make(loopWarn, false, t("cockpit.failureTip.loop", { vendor: executorBadge(loopWarn.vendor), title: loopWarn.title })) : null;
}

export function hotspotFromPayload(pulse: Json, jobs: readonly JobView[], nodes?: readonly CockpitNode[]): CockpitHotspot | null {
  const hotspot = rec(pulse.hotspot);
  const jobId = text(hotspot, "job_id");
  if (!jobId) return hotspotFor(jobs, nodes);
  const node = nodes?.find((c) => c.id === jobId || c.jobId === jobId);
  if (node && node.attention.resolved && !node.attention.active) return hotspotFor(jobs, nodes);
  const severity = str(hotspot.severity).toLowerCase();
  return {
    jobId,
    danger: severity === "critical" || severity === "danger",
    title: text(hotspot, "title") || jobs.find((j) => j.id === jobId)?.title || jobId,
    text: text(hotspot, "message", "text", "detail"),
  };
}

export function progressFor(lifecycle: CockpitLifecycle, nodes: readonly CockpitNode[]): string {
  const workers = nodes.filter((n) => n.col === 1);
  if (workers.length === 0) return t("cockpit.progress.none");
  const passed = workers.filter((n) => n.tone === "pass").length;
  const running = workers.filter((n) => ACTIVE_TONES.has(n.tone)).length;
  if (lifecycle === "done") return t("cockpit.progress.done", { count: workers.length });
  if (lifecycle === "tripped") return t("cockpit.progress.tripped", { count: workers.length, bad: workers.length - passed });
  return running
    ? t("cockpit.progress.parallel", { passed, count: workers.length, running })
    : t("cockpit.progress.running", { passed, count: workers.length });
}
