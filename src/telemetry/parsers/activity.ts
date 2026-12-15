import { type Dict, firstTruthy, isDict, toStr } from "./helpers";

const THINKING_TOOL_RE = /\b(?:Read|Glob|Grep)\b/i;
const VERIFY_KEYWORDS = ["unittest", "pytest", "test", "tsc", "typecheck", "lint", "build"];

const ACTIVITY_LABELS: Record<string, string> = {
  preparing: "准备环境中…",
  thinking: "梳理方案与代码…",
  working: "编写实现中…",
  verifying: "验证检查中…",
  done: "已完成",
};

const BLOCKED_LABELS: Record<string, string> = {
  failed: "遇到阻塞",
  timed_out: "执行超时",
  canceled: "已取消",
  interrupted: "已中断",
};

const ORB_THINKING_STAGES = new Set(["explore", "plan", "thinking", "searching", "reading"]);
const ORB_VERIFYING_STAGES = new Set(["verify", "review", "testing"]);
const ORB_QUEUED_STATUSES = new Set(["pending", "queued", "starting", "created"]);
const ORB_FAILED_STATUSES = new Set([
  "failed",
  "error",
  "timed_out",
  "timeout",
  "interrupted",
  "canceled",
  "cancelled",
  "blocked",
]);
const ORB_SEARCH_STAGES = new Set(["searching", "reading", "explore"]);

export interface ActivitySummary {
  stage: string;
  activity_label: string;
  stage_progress: number;
}

export interface OrbOptions {
  idleState?: string | null;
  stage?: string | null;
  phase?: string | null;
  role?: string | null;
  loopHealth?: string | null;
  status?: string | null;
  idleSec?: number | null;
}

function stepKind(step: Dict): string {
  return toStr(firstTruthy(step.kind, step.type)).trim().toLowerCase();
}

function stepLabel(step: Dict): string {
  return toStr(firstTruthy(step.label, step.title, step.name));
}

function stepText(step: Dict): string {
  return `${stepLabel(step)} ${toStr(firstTruthy(step.detail))}`.trim().toLowerCase();
}

function isPreparingStep(step: Dict): boolean {
  const kind = stepKind(step);
  if (["system", "init", "session", "startup"].includes(kind)) {
    return true;
  }
  if (kind === "turn") {
    const status = toStr(firstTruthy(step.status)).trim().toLowerCase();
    return (
      stepLabel(step).toLowerCase().includes("started") ||
      ["in_progress", "pending", "active", "running"].includes(status)
    );
  }
  return false;
}

function isThinkingStep(step: Dict): boolean {
  const kind = stepKind(step);
  if (["thinking", "reasoning", "analysis"].includes(kind)) {
    return true;
  }
  if (["tool_use", "tool", "tool_call"].includes(kind)) {
    return THINKING_TOOL_RE.test(stepLabel(step));
  }
  return false;
}

function isVerifyingStep(step: Dict): boolean {
  const text = stepText(step);
  return VERIFY_KEYWORDS.some((keyword) => text.includes(keyword));
}

function runningStage(steps: Dict[]): string {
  if (steps.length === 0 || steps.every((step) => isPreparingStep(step))) {
    return "preparing";
  }
  const latest = steps[steps.length - 1];
  if (isThinkingStep(latest)) {
    return "thinking";
  }
  if (isVerifyingStep(latest)) {
    return "verifying";
  }
  return "working";
}

function stageProgressForSteps(steps: Dict[]): number {
  const stage = runningStage(steps);
  if (stage === "preparing") {
    return 1;
  }
  if (stage === "verifying") {
    return 3;
  }
  return 2;
}

/** Translate raw executor state into a compact, product-friendly activity summary. */
export function summarizeActivity(
  status: string | null | undefined,
  steps: Dict[],
  lastEvent?: string | null,
): ActivitySummary {
  void lastEvent; // Reserved for future event-specific nuance; stage is step-driven.
  let normalized = toStr(status).trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "cancelled") normalized = "canceled";
  if (normalized === "timeout") normalized = "timed_out";
  if (normalized === "error") normalized = "failed";

  const safeSteps = steps.filter(isDict);

  if (normalized === "completed") {
    return {
      stage: "done",
      activity_label: ACTIVITY_LABELS.done,
      stage_progress: 4,
    };
  }

  if (normalized in BLOCKED_LABELS || normalized === "blocked") {
    return {
      stage: "blocked",
      activity_label: BLOCKED_LABELS[normalized] ?? "遇到阻塞",
      stage_progress: stageProgressForSteps(safeSteps),
    };
  }

  if (["queued", "pending", "starting", "created"].includes(normalized)) {
    return {
      stage: "preparing",
      activity_label: ACTIVITY_LABELS.preparing,
      stage_progress: 1,
    };
  }

  const stage = runningStage(safeSteps);
  return {
    stage,
    activity_label: ACTIVITY_LABELS[stage],
    stage_progress: stageProgressForSteps(safeSteps),
  };
}

function hasIntersection(left: Set<string>, right: Set<string>): boolean {
  for (const value of left) {
    if (right.has(value)) {
      return true;
    }
  }
  return false;
}

function durationLabel(seconds?: number | null): string {
  const total = Math.trunc(Math.max(0, Number(seconds ?? 0)));
  if (total >= 3600) return `${Math.floor(total / 3600)}h`;
  if (total >= 60) return `${Math.floor(total / 60)}m`;
  return `${total}s`;
}

/** Collapse raw job signals into an explicit Brawn orb state. */
export function orbState(status: string | null | undefined, options: OrbOptions = {}): string {
  const normalized = toStr(status).trim().toLowerCase().replace(/-/g, "_");
  const { idleState = null, stage = null, phase = null, role = null, loopHealth = null } = options;
  if (loopHealth === "tripped") {
    return "failed";
  }
  if (normalized === "completed") {
    return "completed";
  }
  if (ORB_FAILED_STATUSES.has(normalized)) {
    return "failed";
  }
  if (ORB_QUEUED_STATUSES.has(normalized)) {
    return "queued";
  }
  if (normalized !== "running") {
    return "queued";
  }

  if (loopHealth === "warning") {
    return "slow_warn";
  }
  if (idleState === "warn") {
    return "slow_warn";
  }
  if (idleState === "stalled") {
    return "stalled";
  }

  const markers = new Set([toStr(stage).trim().toLowerCase(), toStr(phase).trim().toLowerCase()]);
  const normalizedRole = toStr(role).trim().toLowerCase();
  if (hasIntersection(markers, ORB_THINKING_STAGES) || normalizedRole === "explorer") {
    return "thinking";
  }
  if (
    hasIntersection(markers, ORB_VERIFYING_STAGES) ||
    normalizedRole === "reviewer" ||
    normalizedRole === "tester"
  ) {
    return "verifying";
  }
  return "executing";
}

/** Produce a crisp, human-facing label for an orb state. */
export function orbStatusText(state: string, options: OrbOptions = {}): string {
  const { status = null, idleSec = null, stage = null, phase = null, loopHealth = null } = options;
  if (loopHealth === "tripped") {
    return "循环熔断";
  }
  if (state === "queued") {
    return "Queued";
  }
  if (state === "slow_warn") {
    if (loopHealth === "warning") {
      return "循环预警";
    }
    return `Slow · ${durationLabel(idleSec)}`;
  }
  if (state === "stalled") {
    return `Stalled · ${durationLabel(idleSec)}`;
  }
  if (state === "thinking") {
    const markers = new Set([toStr(stage).trim().toLowerCase(), toStr(phase).trim().toLowerCase()]);
    if (hasIntersection(markers, ORB_SEARCH_STAGES)) {
      return "Searching...";
    }
    return "Reasoning...";
  }
  if (state === "verifying") {
    return "Verifying...";
  }
  if (state === "executing") {
    return "Editing...";
  }
  if (state === "completed") {
    return "Done";
  }

  const normalized = toStr(status).trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "timed_out" || normalized === "timeout") {
    return "Timed Out";
  }
  if (normalized === "canceled" || normalized === "cancelled") {
    return "Canceled";
  }
  if (normalized === "interrupted") {
    return "Interrupted";
  }
  return "Failed";
}
