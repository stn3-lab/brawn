/**
 * Brain pulse, hotspot and progress copy.
 *
 * Every sentence is assembled from objective job evidence (failed/stalled/
 * review-rejected), never from a synthetic score.
 */

import { chainRootFor } from "./jobs";
import type { JobView } from "./jobs";
import { ACTIVE_TONES, isDone, isFailed, isIdleStalled, isLoopWarning, isRunning, latestHealthJobs, reviewDetailText, reviewRejected } from "./lifecycle";
import { firstText, formatCompact, pick, rec, str } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitHotspot, CockpitLifecycle, CockpitNode } from "./types";
import { t } from "../../i18n";
import { executorBadge as vendorLabel } from "../../executorRegistry";

export function pulseFor(lifecycle: CockpitLifecycle, jobs: readonly JobView[], nodes: readonly CockpitNode[]): { text: string; tip: string } {
  const workers = nodes.filter((node) => node.col === 1);
  const first = jobs.find((job) => job.loopHealth === "tripped") ?? jobs.find(isFailed) ?? jobs.find(isIdleStalled) ?? jobs.find(isLoopWarning) ?? jobs.find(reviewRejected) ?? jobs[0];
  const name = first ? `${vendorLabel(first.vendor)} · ${first.title}` : "";
  if (lifecycle === "tripped") {
    const count = Math.max(1, jobs.filter((job) => job.loopHealth === "tripped" || isFailed(job) || reviewRejected(job)).length);
    return {
      text: t("cockpit.pulse.failureText", {
        n: count,
        name: name ? ` · ${first?.title ?? ""}` : "",
      }),
      tip: t("cockpit.pulse.failureTip", { name }),
    };
  }
  if (lifecycle === "warn") {
    const stalled = jobs.filter(isIdleStalled);
    if (stalled.length > 0) {
      const target = stalled[0];
      const idle = formatCompact(target.idleSec);
      return {
        text: t("cockpit.pulse.stalledText", {
          n: stalled.length,
          idle,
          target: target ? ` · ${target.title}` : "",
        }),
        tip: t("cockpit.pulse.stalledTip", {
          vendor: vendorLabel(target.vendor),
          title: target.title,
          idle,
        }),
      };
    }
    const loopWarn = jobs.filter(isLoopWarning);
    if (loopWarn.length > 0) {
      const target = loopWarn[0];
      return {
        text: t("cockpit.pulse.loopText", {
          n: loopWarn.length,
          target: target ? ` · ${target.title}` : "",
        }),
        tip: t("cockpit.pulse.loopTip", {
          vendor: vendorLabel(target.vendor),
          title: target.title,
        }),
      };
    }
    const reviewJobs = jobs.filter(reviewRejected);
    const count = Math.max(1, reviewJobs.length);
    const target = reviewJobs[0] ?? first;
    return {
      text: t("cockpit.pulse.reviewText", {
        n: count,
        target: target ? ` · ${target.title}` : "",
      }),
      tip: target
        ? t("cockpit.pulse.reviewTip", { detail: reviewDetailText(target) })
        : t("cockpit.pulse.reviewTipNone"),
    };
  }
  if (lifecycle === "running") {
    const running = jobs.filter(isRunning).length || workers.length;
    return {
      text: t("cockpit.pulse.runningText", { n: running }),
      tip: t("cockpit.pulse.runningTip", { n: running }),
    };
  }
  if (lifecycle === "done") {
    const passed = jobs.filter(isDone).length || workers.length;
    return {
      text: t("cockpit.pulse.doneText", { n: passed }),
      tip: t("cockpit.pulse.doneTip"),
    };
  }
  return { text: t("cockpit.pulse.idleText"), tip: t("cockpit.pulse.idleTip") };
}

export function hotspotFor(jobs: readonly JobView[], nodes?: readonly CockpitNode[]): CockpitHotspot | null {
  const current = latestHealthJobs(jobs);
  let candidates = current;
  if (nodes && nodes.length > 0) {
    const byId = new Map(jobs.map((job) => [job.id, job]));
    const nodeFor = (job: JobView): CockpitNode | undefined => {
      const root = chainRootFor(job, byId);
      return nodes.find((node) => node.id === root || node.jobId === job.id);
    };
    // Only surface a hotspot while its folded chain still has open attention.
    candidates = current.filter((job) => nodeFor(job)?.attention.active !== false);
  }
  const failed =
    candidates.find((job) => job.loopHealth === "tripped") ??
    candidates.find(isFailed) ??
    candidates.find(reviewRejected);
  if (failed) {
    const reason =
      failed.loopHealth === "tripped"
        ? t("cockpit.failureReason.tripped")
        : reviewRejected(failed)
          ? t("cockpit.failureReason.review", { detail: reviewDetailText(failed) })
          : t("cockpit.failureReason.failed");
    return {
      jobId: failed.id,
      danger: true,
      title: failed.title,
      text: t("cockpit.failureTip.failed", {
        vendor: vendorLabel(failed.vendor),
        title: failed.title,
        reason,
      }),
    };
  }
  const stalled = candidates.find(isIdleStalled);
  if (stalled) {
    return {
      jobId: stalled.id,
      danger: false,
      title: stalled.title,
      text: t("cockpit.failureTip.stalled", {
        vendor: vendorLabel(stalled.vendor),
        title: stalled.title,
        idle: formatCompact(stalled.idleSec),
      }),
    };
  }
  const loopWarn = candidates.find(isLoopWarning);
  if (loopWarn) {
    return {
      jobId: loopWarn.id,
      danger: false,
      title: loopWarn.title,
      text: t("cockpit.failureTip.loop", {
        vendor: vendorLabel(loopWarn.vendor),
        title: loopWarn.title,
      }),
    };
  }
  const rejectedJob = candidates.find(reviewRejected);
  if (rejectedJob) {
    return {
      jobId: rejectedJob.id,
      danger: false,
      title: rejectedJob.title,
      text: t("cockpit.failureTip.review", {
        vendor: vendorLabel(rejectedJob.vendor),
        title: rejectedJob.title,
        detail: reviewDetailText(rejectedJob),
      }),
    };
  }
  return null;
}

export function hotspotFromPayload(
  pulse: Json,
  jobs: readonly JobView[],
  nodes?: readonly CockpitNode[],
): CockpitHotspot | null {
  const hotspot = rec(pick(pulse, "hotspot"));
  const jobId = firstText(pick(hotspot, "job_id", "jobId"));
  if (!jobId) return hotspotFor(jobs, nodes);
  const node = nodes?.find((candidate) => candidate.id === jobId || candidate.jobId === jobId);
  if (node && node.attention.resolved && !node.attention.active) {
    // A stale payload hotspot must not outlive a retry/downstream/dismissed fix.
    return hotspotFor(jobs, nodes);
  }
  const title = firstText(pick(hotspot, "title"), jobs.find((job) => job.id === jobId)?.title, jobId);
  const severity = str(pick(hotspot, "severity")).toLowerCase();
  return {
    jobId,
    danger: severity === "critical" || severity === "danger",
    title,
    text: firstText(pick(hotspot, "message", "text", "detail")),
  };
}

export function progressFor(lifecycle: CockpitLifecycle, nodes: readonly CockpitNode[]): string {
  const workers = nodes.filter((node) => node.col === 1);
  if (workers.length === 0) return t("cockpit.progress.none");
  const passed = workers.filter((node) => node.tone === "pass").length;
  const running = workers.filter((node) => ACTIVE_TONES.has(node.tone)).length;
  if (lifecycle === "done") {
    return t("cockpit.progress.done", { count: workers.length });
  }
  if (lifecycle === "tripped") {
    return t("cockpit.progress.tripped", {
      count: workers.length,
      bad: workers.length - passed,
    });
  }
  return running
    ? t("cockpit.progress.parallel", { passed, count: workers.length, running })
    : t("cockpit.progress.running", { passed, count: workers.length });
}
