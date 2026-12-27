/** @jsxImportSource preact */
/**
 * Preact components for the Execution Graph (谱系): compact task rows, inline
 * accordions, failure diagnostics, changed-file list, attempt switcher, and
 * task actions (2-step cancel, split native open/copy, dismiss alert).
 *
 * The left SVG commit-graph / swimlane track is drawn from measured row metrics
 * by `GitGraphView` so expanding an accordion stretches lane segments cleanly.
 */

import type { VNode } from "preact";
import { getLanguage, t } from "../i18n";
import { modelDisplayName } from "../orbFamily";
import {
  attentionReasonText,
  failureReasonText,
} from "../cockpit/failureDiagnostics";
import { statusLabel } from "../cockpit/statusLabel";
import type {
  CockpitBrainState,
  CockpitNode,
  CockpitState,
} from "../cockpit/cockpitContract";
import type { GraphLaneAssignment, GraphLaneNode } from "../cockpit/gitGraph";

const BRAIN_GRAPH_KEYS: Record<CockpitBrainState, string> = {
  idle: "graph.brainIdle",
  working: "graph.brainWorking",
  warning: "graph.brainWarning",
  error: "graph.brainError",
};

const BRAIN_GRAPH_CLASSES: Record<CockpitBrainState, string> = {
  idle: "",
  working: " is-run",
  warning: " is-warn",
  error: " is-fail",
};

/**
 * Keep the trunk badge in lockstep with the Brain Orb's top-level state.
 *
 * Idle + running subagents is its own delegated state: it must not borrow
 * "工作中" (the Main Brain is explicitly not working).
 */
export function brainGraphStatus(
  stateOrBrain:
    | CockpitBrainState
    | {
        state: CockpitBrainState;
        active_subagents?: number;
        activeSubagents?: number;
      },
  activeSubagents = 0,
): { label: string; className: string } {
  const state =
    typeof stateOrBrain === "string" ? stateOrBrain : stateOrBrain.state;
  const delegatedCount =
    typeof stateOrBrain === "string"
      ? activeSubagents
      : (stateOrBrain.active_subagents ??
          stateOrBrain.activeSubagents ??
          activeSubagents);
  if (state === "idle" && Math.max(0, Number(delegatedCount) || 0) > 0) {
    return { label: t("graph.brainDelegated"), className: " is-delegated" };
  }
  return {
    label: t(BRAIN_GRAPH_KEYS[state] ?? "graph.brainIdle"),
    className: BRAIN_GRAPH_CLASSES[state] ?? "",
  };
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total >= 3600) {
    return `${Math.floor(total / 3600)}h${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}m`;
  }
  if (total >= 60) {
    return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
  }
  return `${total}s`;
}

/**
 * Compact local datetime used by the per-task timestamp tooltip.
 * `YYYY-MM-DD HH:mm:ss`, local time (never UTC-shifted).
 */
export function formatTaskTimestampTitle(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return "";
  const date = new Date(epochSec * 1000);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Human relative time for a task row.
 *
 * `< 60s` → just now, `< 1h` → minutes, `< 24h` → hours, otherwise a compact
 * local date/time (year omitted when it matches `nowSec`). This is a pure
 * function of its inputs so both languages can be unit-tested without a DOM.
 */
export function formatTaskTimestamp(
  epochSec: number,
  nowSec: number,
  lang: string,
): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return "";
  const now = Number.isFinite(nowSec) && nowSec > 0 ? nowSec : Date.now() / 1000;
  const zh = String(lang).toLowerCase().startsWith("zh");
  const delta = Math.max(0, now - epochSec);
  if (delta < 60) return zh ? "刚刚" : "just now";
  if (delta < 3600) {
    const minutes = Math.floor(delta / 60);
    return zh ? `${minutes}分钟前` : `${minutes}m ago`;
  }
  if (delta < 86400) {
    const hours = Math.floor(delta / 3600);
    return zh ? `${hours}小时前` : `${hours}h ago`;
  }
  const date = new Date(epochSec * 1000);
  const nowDate = new Date(now * 1000);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.getFullYear() === nowDate.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

function isSettledNode(node: CockpitNode): boolean {
  if (node.attention?.resolved === true) return true;
  const status = (node.status || "").toLowerCase();
  if (/^(completed|succeeded|success|done|cancelled|canceled|archived)$/.test(status)) {
    return true;
  }
  return node.tone === "pass" && !node.attention?.active;
}

function isActiveNode(node: CockpitNode): boolean {
  if (node.attention?.active === true) return false;
  const status = (node.status || "").toLowerCase();
  if (/^(running|queued|pending|starting|in_progress|verifying)$/.test(status)) {
    return true;
  }
  return node.tone === "run" || node.tone === "verify" || node.tone === "queued";
}

/** Exact row timestamp: settled tasks end, live tasks start. */
export function taskTimestamp(
  node: Pick<
    CockpitNode,
    "endedAt" | "finishedAt" | "startedAt" | "createdAt" | "status" | "tone" | "attention"
  >,
): number {
  if (isSettledNode(node as CockpitNode)) {
    return node.endedAt ?? node.finishedAt ?? node.startedAt ?? node.createdAt ?? 0;
  }
  if (isActiveNode(node as CockpitNode)) {
    return node.startedAt ?? node.createdAt ?? 0;
  }
  return node.endedAt ?? node.finishedAt ?? node.startedAt ?? node.createdAt ?? 0;
}

function diffTotals(
  files: readonly { additions: number; deletions: number }[],
): { add: number; del: number } {
  return files.reduce(
    (total, file) => ({
      add: total.add + file.additions,
      del: total.del + file.deletions,
    }),
    { add: 0, del: 0 },
  );
}

function attemptView(
  node: CockpitNode,
  attempts: ReadonlyMap<string, number>,
): { node: CockpitNode; index: number } {
  if (node.attempts.length <= 1) return { node, index: 0 };
  const fallback = node.attempts.length - 1;
  const index = Math.min(Math.max(0, attempts.get(node.id) ?? fallback), fallback);
  const attempt = node.attempts[index];
  if (!attempt) return { node, index: fallback };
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
      sessionId: attempt.sessionId ?? node.sessionId,
      failure_code: attempt.failure_code,
      failure_duration_sec: attempt.failure_duration_sec,
      failure_touched_files: attempt.failure_touched_files,
      failure_detail: attempt.failure_detail,
    },
    index,
  };
}

function nativeExecutorLabel(vendor: string, subtitle?: string): string {
  switch (vendor.trim().toLowerCase()) {
    case "dsh":
      return "DSH";
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "agy":
      return "AGY";
    default:
      return subtitle?.trim() || vendor || "CLI";
  }
}

function isNativeOpenSupported(
  node: CockpitNode,
  state: CockpitState | null,
): boolean {
  if (typeof node.nativeOpenSupported === "boolean") {
    return node.nativeOpenSupported;
  }
  if (node.vendor.trim().toLowerCase() === "dsh") {
    if (typeof state?.capabilities?.dshTuiAvailable === "boolean") {
      return state.capabilities.dshTuiAvailable;
    }
    const dshExecutor = state?.executors?.find(
      (entry) => entry.name.trim().toLowerCase() === "dsh",
    );
    if (typeof dshExecutor?.nativeOpenSupported === "boolean") {
      return dshExecutor.nativeOpenSupported;
    }
  }
  return true;
}

function CopyIcon(): VNode {
  return (
    <svg
      class="gi-graph-copy-icon"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2" />
    </svg>
  );
}

function ResolutionNote({
  node,
  onRevealTask,
}: {
  node: CockpitNode;
  onRevealTask?: (taskId: string) => void;
}): VNode | null {
  const attention = node.attention;
  if (!attention?.resolved) return null;
  const kind = attention.resolvedBy;
  const label =
    kind === "resumed"
      ? t("status.resumed")
      : kind === "superseded"
        ? t("status.superseded")
        : kind === "dismissed"
          ? t("status.archived")
          : kind === "retry"
            ? t("status.retry")
            : kind === "downstream"
              ? t("status.brainFixed")
              : kind === "brain"
                ? t("status.brainResolved")
                : t("status.resolved");
  const byTask = attention.resolvedByJobId;
  return (
    <div
      class="gi-resolution-note"
      data-resolution-kind={kind || "resolved"}
      role="status"
    >
      <span class="gi-resolution-pill">{label}</span>
      {byTask ? (
        <>
          {" "}
          <button
            class="gi-resolution-link"
            type="button"
            data-graph-reveal={byTask}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onRevealTask?.(byTask);
            }}
          >
            {t("status.resolutionTask", { id: byTask })}
          </button>
        </>
      ) : null}
      {node.failure_detail ? (
        <div class="gi-failure-detail">{node.failure_detail}</div>
      ) : null}
    </div>
  );
}

function FailureBanner({ node }: { node: CockpitNode }): VNode | null {
  const code = node.failure_code;
  const reason = code
    ? failureReasonText(node)
    : node.attention?.active
      ? attentionReasonText(node)
      : "";
  if (!reason) return null;
  const bannerCode = code || node.attention?.code || "attention";
  return (
    <div
      class={`gi-failure-banner is-${bannerCode}`}
      data-failure-code={bannerCode}
      role="status"
    >
      <div class="gi-failure-head">
        <span class="gi-failure-icon" aria-hidden="true">!</span>
        <strong>{reason}</strong>
      </div>
      <div class="gi-failure-hint">{t("failure.graphHint")}</div>
      {node.failure_detail ? (
        <div class="gi-failure-detail">{node.failure_detail}</div>
      ) : null}
    </div>
  );
}

interface GitGraphActionHandlers {
  onToggleRow?: (nodeId: string) => void;
  onToggleFiles?: (nodeId: string) => void;
  onSelectAttempt?: (nodeId: string, index: number) => void;
  onOpenFile?: (nodeId: string, filePath: string) => void;
  onRevealTask?: (taskId: string) => void;
  onCancelTask?: (nodeId: string, jobId: string) => void;
  onOpenNative?: (nodeId: string, jobId: string) => void;
  onCopyCommand?: (nodeId: string, jobId: string) => void;
  onDismissAttention?: (nodeId: string, jobId: string) => void;
  onDisarmCancel?: () => void;
}

interface AccordionActionsProps {
  rowId: string;
  node: CockpitNode;
  armedCancelJobId: string | null;
  busyActions: ReadonlySet<string>;
  nativeOpenSupported: boolean;
  handlers: GitGraphActionHandlers;
}

function AccordionActions({
  rowId,
  node,
  armedCancelJobId,
  busyActions,
  nativeOpenSupported,
  handlers,
}: AccordionActionsProps): VNode | null {
  if (node.id === "brain" || !node.jobId) return null;
  const jobId = node.jobId;
  const running = isActiveNode(node);
  const actions: VNode[] = [];

  if (running) {
    const isArmed = armedCancelJobId === jobId;
    const isBusy = busyActions.has(`cancel:${jobId}`);
    const label = isBusy
      ? t("side.detail.processing")
      : isArmed
        ? t("graph.cancelConfirm")
        : t("graph.cancelTask");
    actions.push(
      <button
        key="cancel"
        class={`gi-btn is-danger gi-graph-cancel-btn${isArmed ? " is-armed" : ""}`}
        type="button"
        data-graph-cancel={jobId}
        disabled={isBusy}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          handlers.onCancelTask?.(rowId, jobId);
        }}
      >
        {label}
      </button>,
    );
  } else if (nativeOpenSupported && (node.sessionId ?? "").trim()) {
    const execLabel = nativeExecutorLabel(node.vendor, node.subtitle);
    const openLabel = t("graph.openInExecutor", { executor: execLabel });
    const copyLabel = t("native.copyCommand");
    const isBusy = busyActions.has(`native:${jobId}`);
    actions.push(
      <span key="native" class="gi-graph-split-btn" data-graph-native-group="">
        <button
          class="gi-btn gi-graph-native-open"
          type="button"
          data-graph-open-native={jobId}
          title={openLabel}
          disabled={isBusy}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            handlers.onDisarmCancel?.();
            handlers.onOpenNative?.(rowId, jobId);
          }}
        >
          {openLabel}
        </button>
        <button
          class="gi-btn gi-graph-native-copy"
          type="button"
          data-graph-copy-command={jobId}
          title={copyLabel}
          aria-label={copyLabel}
          disabled={isBusy}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            handlers.onDisarmCancel?.();
            handlers.onCopyCommand?.(rowId, jobId);
          }}
        >
          <CopyIcon />
        </button>
      </span>,
    );
  }

  if (node.attention.active) {
    const isBusy = busyActions.has(`dismiss:${jobId}`);
    actions.push(
      <button
        key="dismiss"
        class="gi-btn quiet gi-graph-dismiss-btn"
        type="button"
        data-graph-dismiss={jobId}
        disabled={isBusy}
        onClick={(event) => {
          event.stopPropagation();
          handlers.onDisarmCancel?.();
          handlers.onDismissAttention?.(rowId, jobId);
        }}
      >
        {t("graph.dismissAlert")}
      </button>,
    );
  } else if (node.attention.resolved) {
    actions.push(
      <span key="resolved" class="gi-graph-resolved">
        {statusLabel(node)}
      </span>,
    );
  }

  if (actions.length === 0) return null;
  return <div class="gi-graph-actions">{actions}</div>;
}

interface GitGraphRowProps {
  node: CockpitNode;
  lane: number;
  marker: GraphLaneNode | undefined;
  brainState: CockpitBrainState;
  activeSubagents: number;
  state: CockpitState | null;
  lang: string;
  nowSec: number;
  isOpen: boolean;
  isRevealed: boolean;
  filesOpen: boolean;
  selectedAttempts: ReadonlyMap<string, number>;
  armedCancelJobId: string | null;
  busyActions: ReadonlySet<string>;
  handlers: GitGraphActionHandlers;
}

function GitGraphRow({
  node,
  lane,
  marker,
  brainState,
  activeSubagents,
  state,
  lang,
  nowSec,
  isOpen,
  isRevealed,
  filesOpen,
  selectedAttempts,
  armedCancelJobId,
  busyActions,
  handlers,
}: GitGraphRowProps): VNode {
  const view = attemptView(node, selectedAttempts);
  const shown = view.node;
  const add = diffTotals(shown.files);
  const isBrain = node.id === "brain";
  const timestamp = taskTimestamp(shown);
  const timestampLabel =
    timestamp > 0 ? formatTaskTimestamp(timestamp, nowSec, lang) : "";
  const timestampTitle = timestamp > 0 ? formatTaskTimestampTitle(timestamp) : "";
  // The trunk is the Brain, not a task: never surface a red/amber attention
  // badge there. Mirror the same top-level brain state that drives the Orb.
  const brainStatus = isBrain ? brainGraphStatus(brainState, activeSubagents) : null;
  const status = brainStatus?.label ?? statusLabel(shown);
  const statusClasses = brainStatus
    ? `gi-graph-status is-brain${brainStatus.className}`
    : `gi-graph-status ${node.attention.resolved ? "is-resolved" : `is-${shown.tone}`}${node.attention.active ? " is-alert" : ""}`;
  const rowClasses = [
    "gi-graph-row",
    isOpen ? "is-open" : "",
    isRevealed ? "is-revealed" : "",
    isBrain ? "is-brain" : "",
    marker?.active ? "is-active" : "",
    marker?.alert && !isBrain ? "is-alert" : "",
    marker?.resolvedFailure ? "is-resolved-failure" : "",
    marker?.settled ? "is-settled" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const execLabel = isBrain
    ? node.subtitle || modelDisplayName(shown.provider)
    : node.subtitle ||
      nativeExecutorLabel(shown.vendor, node.subtitle) ||
      modelDisplayName(shown.provider);
  const resolvedModel = !isBrain ? (shown.model || "").trim() : "";
  const engineTitle = resolvedModel
    ? `${execLabel} · ${resolvedModel}`
    : modelDisplayName(shown.provider) || execLabel;
  const nativeOpenSupported = isNativeOpenSupported(shown, state);

  return (
    <div
      class={rowClasses}
      data-graph-row={node.id}
      data-graph-lane={String(lane)}
      style={`--graph-lane:${lane}`}
    >
      <button
        class="gi-graph-row-head"
        type="button"
        data-graph-row-head=""
        data-graph-toggle={node.id}
        aria-expanded={isOpen ? "true" : "false"}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          handlers.onToggleRow?.(node.id);
        }}
      >
        <span class="gi-graph-title" title={node.title}>
          {isBrain ? t("graph.trunk") : node.title}
        </span>
        <span class="gi-graph-chevron" aria-hidden="true">
          {isOpen ? "▴" : "▾"}
        </span>
        <span class="gi-graph-meta">
          <span
            class="gi-graph-engine"
            data-provider={shown.provider}
            title={engineTitle}
          >
            {resolvedModel ? (
              <>
                <span class="gi-graph-engine-exec">{execLabel}</span>
                <span class="gi-graph-engine-sep" aria-hidden="true">
                  {" · "}
                </span>
                <span class="gi-graph-engine-model mono" data-graph-model="">
                  {resolvedModel}
                </span>
              </>
            ) : (
              execLabel
            )}
          </span>
          <span class={statusClasses}>{status}</span>
          <span class="gi-graph-elapsed mono">
            {formatDuration(shown.elapsedSec)}
          </span>
          {timestampLabel ? (
            <span class="gi-graph-time mono" title={timestampTitle}>
              {timestampLabel}
            </span>
          ) : null}
          <span class="gi-graph-diff mono">
            {`+${add.add} `}
            <em>{`-${add.del}`}</em>
          </span>
          {node.attemptCount > 1 ? (
            <span
              class="gi-graph-retry mono"
              title={t("graph.runsTitle", { n: node.attemptCount })}
            >
              {t("graph.runs", { n: node.attemptCount })}
            </span>
          ) : null}
        </span>
      </button>
      <div
        class="gi-graph-accordion"
        data-graph-accordion=""
        hidden={!isOpen}
      >
        {shown.attention.resolved ? (
          <ResolutionNote node={shown} onRevealTask={handlers.onRevealTask} />
        ) : (
          <FailureBanner node={shown} />
        )}
        <p class="gi-graph-summary">
          {shown.summary || shown.activity || t("popover.noSummary")}
        </p>
        {shown.attempts.length > 1 ? (
          <div class="gi-graph-attempts">
            <span>{t("popover.attempts")}</span>
            {shown.attempts.map((attempt, index) => (
              <button
                key={`${attempt.jobId}-${index}`}
                class={`gi-graph-attempt${index === view.index ? " is-active" : ""}`}
                type="button"
                data-graph-attempt={String(index)}
                data-graph-attempt-job={attempt.jobId}
                title={attempt.pill || attempt.status}
                onClick={(event) => {
                  event.stopPropagation();
                  handlers.onSelectAttempt?.(node.id, index);
                }}
              >
                {t("graph.runLabel", { n: index + 1 })}
              </button>
            ))}
          </div>
        ) : null}
        <div class="gi-graph-section-title">
          {`${t("graph.files")} `}
          <span class="mono">{`+${add.add} -${add.del}`}</span>
        </div>
        {shown.files.length === 0 ? (
          <div class="gi-graph-muted">{t("popover.noFiles")}</div>
        ) : (
          <>
            <button
              class="gi-graph-files-toggle"
              type="button"
              data-graph-files-toggle={shown.id}
              aria-expanded={filesOpen ? "true" : "false"}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                handlers.onToggleFiles?.(node.id);
              }}
            >
              <span>
                {shown.files.length === 1
                  ? t("graph.filesToggleOne")
                  : t("graph.filesToggle", { n: shown.files.length })}
              </span>
              <span aria-hidden="true">{filesOpen ? "▾" : "▸"}</span>
            </button>
            {filesOpen ? (
              <div class="gi-graph-files">
                {shown.files.map((file) => (
                  <button
                    key={file.path}
                    class="gi-graph-file"
                    type="button"
                    data-graph-file={file.path}
                    title={t("popover.openFile")}
                    onClick={(event) => {
                      event.stopPropagation();
                      handlers.onOpenFile?.(node.id, file.path);
                    }}
                  >
                    <span class="gi-graph-fpath">{file.path}</span>
                    <span class="diff-add">{`+${file.additions}`}</span>
                    <span class="diff-del">{`-${file.deletions}`}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </>
        )}
        <AccordionActions
          rowId={node.id}
          node={shown}
          armedCancelJobId={armedCancelJobId}
          busyActions={busyActions}
          nativeOpenSupported={nativeOpenSupported}
          handlers={handlers}
        />
      </div>
    </div>
  );
}

export interface GitGraphPanelProps extends GitGraphActionHandlers {
  nodes: readonly CockpitNode[];
  assignment: GraphLaneAssignment | null;
  brainState: CockpitBrainState;
  activeSubagents?: number;
  state?: CockpitState | null;
  lang?: string;
  nowSec?: number;
  openIds: ReadonlySet<string>;
  filesOpenIds: ReadonlySet<string>;
  selectedAttempts: ReadonlyMap<string, number>;
  armedCancelJobId: string | null;
  busyActions: ReadonlySet<string>;
  revealedNodeId?: string | null;
  /** Number of active errored/attention nodes in the graph. */
  errorCount?: number;
  /** Current 0-based cycle index for the "Jump to error" toolbar button (-1 before first click). */
  errorCycleIndex?: number;
  onJumpToError?: () => void;
}

export function GitGraphPanel({
  nodes,
  assignment,
  brainState,
  activeSubagents = 0,
  state = null,
  lang = getLanguage(),
  nowSec = Date.now() / 1000,
  openIds,
  filesOpenIds,
  selectedAttempts,
  armedCancelJobId,
  busyActions,
  revealedNodeId = null,
  errorCount = 0,
  errorCycleIndex = -1,
  onJumpToError,
  onToggleRow,
  onToggleFiles,
  onSelectAttempt,
  onOpenFile,
  onRevealTask,
  onCancelTask,
  onOpenNative,
  onCopyCommand,
  onDismissAttention,
  onDisarmCancel,
}: GitGraphPanelProps): VNode {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const ordered = (assignment?.nodes ?? [])
    .map((entry) => byId.get(entry.id))
    .filter((node): node is CockpitNode => Boolean(node));
  const orderedNodes = ordered.length > 0 ? ordered : nodes;
  const isEmpty = nodes.length === 0;
  const handlers: GitGraphActionHandlers = {
    onToggleRow,
    onToggleFiles,
    onSelectAttempt,
    onOpenFile,
    onRevealTask,
    onCancelTask,
    onOpenNative,
    onCopyCommand,
    onDismissAttention,
    onDisarmCancel,
  };

  return (
    <>
      {!isEmpty && errorCount > 0 ? (
        <div
          class="gi-graph-toolbar"
          data-graph-toolbar=""
          role="region"
          aria-label={t("attention.banner.aria")}
        >
          <span class="gi-graph-toolbar-status">
            <span class="gi-graph-toolbar-dot" aria-hidden="true" />
            <span>
              {errorCount === 1
                ? t("graph.errorSummaryOne")
                : t("graph.errorSummaryMany", { n: errorCount })}
            </span>
          </span>
          <button
            class="gi-btn gi-graph-jump-error"
            type="button"
            data-graph-jump-error=""
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onJumpToError?.();
            }}
          >
            {errorCount > 1 && errorCycleIndex >= 0
              ? t("graph.jumpToErrorCycle", {
                  current: (errorCycleIndex % errorCount) + 1,
                  total: errorCount,
                })
              : t("graph.jumpToError")}
          </button>
        </div>
      ) : null}
      <div class="gi-graph-body" data-graph-body="" hidden={isEmpty}>
        <svg class="gi-graph-svg" data-graph-svg="" aria-hidden="true" />
        <div
          class="gi-graph-rows"
          data-graph-rows=""
          onClick={() => {
            onDisarmCancel?.();
          }}
        >
          {orderedNodes.map((node) => {
            const marker = assignment?.byId.get(node.id);
            return (
              <GitGraphRow
                key={node.id}
                node={node}
                lane={marker?.lane ?? 0}
                marker={marker}
                brainState={brainState}
                activeSubagents={activeSubagents}
                state={state}
                lang={lang}
                nowSec={nowSec}
                isOpen={openIds.has(node.id)}
                isRevealed={revealedNodeId === node.id}
                filesOpen={filesOpenIds.has(node.id)}
                selectedAttempts={selectedAttempts}
                armedCancelJobId={armedCancelJobId}
                busyActions={busyActions}
                handlers={handlers}
              />
            );
          })}
        </div>
      </div>
      <div class="gi-graph-empty" data-graph-empty="" hidden={!isEmpty}>
        {t("graph.empty")}
      </div>
    </>
  );
}
