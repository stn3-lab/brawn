/**
 * User interactions: job actions, drawer, retry, cross-review.
 */

import { refreshTelemetryAndDashboard } from "./session";
import { asString, client, describeError, first, requestRefresh, root } from "./shell";
import type { ActionName } from "./shell";
import { disarmAction, setNotice, state } from "./state";
import { fetchDashboard, schedulePolling } from "./transport";
import { t } from "../i18n";
import { jobTitle, statusKind, vendorLabel } from "../labels";
import type { Job } from "../model";

export function requestJobAction(action: ActionName, job: Job): void {
  const key = `${job.id}:${action}`;
  if (state.busyActions.has(key)) return;
  if (state.armedAction !== key) {
    if (state.armTimer !== undefined) window.clearTimeout(state.armTimer);
    state.armedAction = key;
    requestRefresh();
    state.armTimer = window.setTimeout(() => {
      if (state.armedAction === key) {
        state.armedAction = null;
        state.armTimer = undefined;
        requestRefresh();
      }
    }, 4500);
    return;
  }
  disarmAction(false);
  void runJobAction(action, job);
}

export async function runJobAction(action: ActionName, job: Job): Promise<void> {
  const key = `${job.id}:${action}`;
  if (state.busyActions.has(key)) return;
  state.busyActions.add(key);
  requestRefresh();
  try {
    const payload = await client.taskAction(
      action,
      job.id,
      action === "cancel" ? {} : { cleanup: false },
    );
    if (payload.error || payload.ok === false || payload.applied === false || payload.cleaned === false) {
      setNotice(
      asString(first(payload.error, payload.message), t("main.actionNotApplied")),
      "danger",
    );
    } else {
      const label =
      action === "cancel"
        ? t("main.cancelled")
        : action === "merge_worktree"
          ? t("main.merged")
          : t("main.cleaned");
      setNotice(label, "success");
    }
    await fetchDashboard({ manual: true });
  } catch (error) {
    setNotice(t("main.actionFailed", { error: describeError(error) }), "danger");
  } finally {
    state.busyActions.delete(key);
    requestRefresh();
  }
}

export function openDrawer(jobId: string): void {
  const changedJob = state.selectedJobId !== jobId;
  state.selectedJobId = jobId;
  if (changedJob) state.sideTab = "overview";
  if (state.surface === "side_panel") {
    state.drawerOpen = false;
    state.sideDetailOpen = true;
    requestRefresh();
    void fetchDashboard({ manual: true }).then(() => schedulePolling());
    return;
  }
  state.drawerOpen = true;
  // Pin the visible batch so live polling cannot swap the stage out from under the
  // drawer the user is reading.
  if (state.activeBatchId && state.batchScope === "current") state.batchPinned = true;
  requestRefresh();
  window.setTimeout(() => root.querySelector<HTMLElement>(".drawer-close")?.focus({ preventScroll: true }), 0);
}

export function closeDrawer(): void {
  if (!state.drawerOpen) return;
  const jobId = state.selectedJobId;
  state.drawerOpen = false;
  disarmAction(false);
  requestRefresh();
  root.querySelector<HTMLElement>(`[data-job-id="${CSS.escape(jobId)}"]`)?.focus({ preventScroll: true });
}

export async function runRetry(job: Job): Promise<void> {
  const key = `${job.id}:retry`;
  if (state.busyActions.has(key) || !state.hostCapabilities?.message) return;
  state.busyActions.add(key);
  requestRefresh();
  try {
    const text = t("main.retryPrompt", { title: jobTitle(job) });
    const result = await client.sendInstruction(text);
    if (!result.delivered) {
      setNotice(
        result.copied ? t("toast.instructionCopied") : t("toast.copyInstruction", { text }),
        "info",
      );
      return;
    }
    setNotice(t("main.retryRequested"), "success");
  } catch (error) {
    setNotice(t("main.retryFailed", { error: describeError(error) }), "danger");
  } finally {
    state.busyActions.delete(key);
    requestRefresh();
  }
}

export async function requestCrossReview(job: Job): Promise<void> {
  const key = `${job.id}:cross_review`;
  if (state.busyActions.has(key) || !state.hostCapabilities?.message) return;
  if (statusKind(job.status) !== "done" || job.role.toLowerCase() !== "implementer") return;
  state.busyActions.add(key);
  requestRefresh();
  try {
    const text = t("main.crossReviewPrompt", {
      vendor: vendorLabel(job.vendor),
      title: jobTitle(job),
      id: job.id,
    });
    const result = await client.sendInstruction(text);
    if (!result.delivered) {
      setNotice(
        result.copied ? t("toast.instructionCopied") : t("toast.copyInstruction", { text }),
        "info",
      );
      return;
    }
    setNotice(t("main.crossReviewRequested"), "success");
  } catch (error) {
    setNotice(t("main.crossReviewFailed", { error: describeError(error) }), "danger");
  } finally {
    state.busyActions.delete(key);
    requestRefresh();
  }
}

/**
 * Route one delegated root click. This is the *only* root click router in the
 * app; `boot.ts` installs it exactly once via `installRootEventHandlers()`.
 */
function handleRootClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.closest("[data-refresh-now]")) {
    void refreshTelemetryAndDashboard();
    return;
  }
  if (target.closest("[data-close-drawer]")) {
    closeDrawer();
    return;
  }
  if (target.closest("[data-back-overview]")) {
    state.sideDetailOpen = false;
    state.sideTab = "overview";
    requestRefresh();
    return;
  }
  if (target.closest("[data-toggle-topology]")) {
    state.topologyCollapsed = !state.topologyCollapsed;
    requestRefresh();
    return;
  }
  const inspectorTab = target.closest<HTMLButtonElement>("[data-inspector-tab]");
  if (inspectorTab?.dataset.inspectorTab) {
    const tab = inspectorTab.dataset.inspectorTab;
    if (tab === "overview" || tab === "files" || tab === "logs") {
      state.sideTab = tab;
      requestRefresh();
    }
    return;
  }
  const action = target.closest<HTMLButtonElement>("[data-action]");
  if (action?.dataset.action && action.dataset.jobId) {
    const job = state.dashboard?.jobs.find((candidate) => candidate.id === action.dataset.jobId);
    if (job) requestJobAction(action.dataset.action as ActionName, job);
    return;
  }
  const review = target.closest<HTMLButtonElement>("[data-request-review]");
  if (review?.dataset.requestReview) {
    const job = state.dashboard?.jobs.find((candidate) => candidate.id === review.dataset.requestReview);
    if (job) void requestCrossReview(job);
    return;
  }
  const retry = target.closest<HTMLButtonElement>("[data-retry-job]");
  if (retry?.dataset.retryJob) {
    const job = state.dashboard?.jobs.find((candidate) => candidate.id === retry.dataset.retryJob);
    if (job) void runRetry(job);
    return;
  }
  const selectJobTarget = target.closest<HTMLElement>("[data-select-job]");
  if (selectJobTarget?.dataset.selectJob) {
    openDrawer(selectJobTarget.dataset.selectJob);
    return;
  }
  const card = target.closest<HTMLElement>("[data-job-id]");
  if (card?.dataset.jobId && !target.closest("[data-drawer-layer]")) {
    openDrawer(card.dataset.jobId);
  }
}

/**
 * Route one delegated root keydown. Owned by the same single installation as
 * `handleRootClick`.
 */
function handleRootKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape" && state.surface === "side_panel" && state.sideDetailOpen) {
    event.preventDefault();
    state.sideDetailOpen = false;
    state.sideTab = "overview";
    requestRefresh();
    return;
  }
  if (event.key === "Escape" && state.drawerOpen) {
    event.preventDefault();
    closeDrawer();
    return;
  }
  if (event.key !== "Enter" && event.key !== " ") return;
  const target = event.target as HTMLElement;
  if (target.matches("button, input, select, textarea, summary, a")) return;
  const card = target.closest<HTMLElement>("[data-job-id]");
  if (card?.dataset.jobId) {
    event.preventDefault();
    openDrawer(card.dataset.jobId);
  }
}

let rootHandlersInstalled = false;

/**
 * Install the single delegated root `click`/`keydown` router.
 *
 * Idempotent on purpose: a second call (double boot, hot reload, a defensive
 * caller) must never bind a duplicate pair, because every duplicate click
 * would arm *and* confirm a destructive action in one gesture.
 */
export function installRootEventHandlers(): void {
  if (rootHandlersInstalled) return;
  rootHandlersInstalled = true;
  root.addEventListener("click", handleRootClick);
  root.addEventListener("keydown", handleRootKeydown);
}
