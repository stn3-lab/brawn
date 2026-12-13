/**
 * Cockpit adapter backed by the Daemon's HTTP REST API.
 *
 * Every action maps to a real endpoint; there is no MCP tool transport and no
 * host RPC fallback. Host-only affordances (opening an aux pane) degrade to a
 * clear toast and clipboard copy when the page runs in a standalone browser.
 */

import type { Granularity } from "../contract";
import type { DashboardState } from "../model";
import type {
  CockpitAdapter,
  CockpitExecutorStatus,
  CockpitGranularity,
  CockpitJobDetails,
  CockpitSettingsSaveResult,
  CockpitState,
  CockpitStorageCleanupResult,
} from "./cockpitContract";
import {
  normalizeCockpitState,
  normalizeExecutorStatuses,
  normalizeSettingsPatch,
} from "./cockpitContract";
import type { HttpDaemonClient } from "./httpClient";
import { copyText } from "./httpClient";
import type { SessionRequestToken } from "./sessionState";
import { t } from "../i18n";
import { buildFileUri } from "./fileUri";

type Json = Record<string, unknown>;

export interface HttpCockpitHost {
  /** Daemon REST client shared with the shell. */
  client: HttpDaemonClient;
  dashboard(): DashboardState | null;
  scope?(): {
    projectRoot?: string | null;
    batchId?: string | null;
    selectedJobId?: string | null;
    conversationId?: string | null;
    window?: string | null;
    limit?: number;
    scope?: "session" | "project";
  };
  cockpitState?(): CockpitState | null;
  applyCockpitState?(state: CockpitState, token?: SessionRequestToken): boolean | void;
  sessionRequestToken?(): SessionRequestToken;
  refresh(): Promise<void> | void;
  notify(message: string, kind?: "info" | "success" | "danger"): void;
  openFullPanel(target: "agent_flow"): void;
  refreshDashboard?(): Promise<void> | void;
}

const GRANULARITY_MAP: Record<CockpitGranularity, Granularity> = {
  coarse: "coarse",
  balanced: "balanced",
  fine: "fine",
};

function asRecord(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  const record = asRecord(error);
  const message = record.message ?? record.error ?? record.detail;
  return typeof message === "string" ? message : t("main.requestFailed");
}

function snapshotFrom(payload: unknown): CockpitState | null {
  const structured = asRecord(payload);
  const nested = asRecord(
    structured.cockpit_state ?? structured.cockpit ?? structured.state,
  );
  const source = Object.keys(nested).length > 0 ? nested : structured;
  const looksLikeSnapshot =
    "priority_state" in source ||
    "scorecard" in source ||
    ("nodes" in source && "context" in source);
  return looksLikeSnapshot ? normalizeCockpitState(source) : null;
}

export class HttpCockpitAdapter implements CockpitAdapter {
  constructor(private readonly host: HttpCockpitHost) {}

  private scopedArgs(): Json {
    const scope = this.host.scope?.() ?? {};
    const args: Json = {
      window: scope.window ?? "5h",
      limit: scope.limit ?? 40,
      scope: scope.scope ?? "session",
    };
    const sessionScope = (scope.scope ?? "session") === "session";
    if (scope.conversationId) {
      args.conversation_id = scope.conversationId;
      if (scope.projectRoot) args.project_root = scope.projectRoot;
    } else if (!sessionScope && scope.projectRoot) {
      args.project_root = scope.projectRoot;
    }
    if (!sessionScope && scope.batchId) args.batch_id = scope.batchId;
    if (scope.selectedJobId) args.selected_job_id = scope.selectedJobId;
    return args;
  }

  private async readState(): Promise<Json> {
    return this.host.client.state(this.scopedArgs());
  }

  async fetchState(): Promise<CockpitState | null> {
    const token = this.host.sessionRequestToken?.();
    try {
      const payload = await this.readState();
      const normalized = snapshotFrom(payload);
      if (!normalized) return this.host.cockpitState?.() ?? null;
      const accepted = this.host.applyCockpitState?.(normalized, token);
      return accepted === false
        ? (this.host.cockpitState?.() ?? null)
        : normalized;
    } catch {
      return this.host.cockpitState?.() ?? null;
    }
  }

  async setGranularity(granularity: CockpitGranularity): Promise<void> {
    try {
      await this.host.client.settings({
        delegation_granularity: GRANULARITY_MAP[granularity],
      });
      this.host.notify(t("toast.granularityUpdated"), "success");
      await this.host.refresh();
    } catch {
      this.host.notify(t("toast.granularityFailed"), "info");
    }
  }

  async refreshDashboard(): Promise<void> {
    await this.host.refreshDashboard?.();
  }

  async cancelJob(jobId: string): Promise<void> {
    const result = await this.host.client.taskAction("cancel", jobId);
    if (result.ok === false || result.error) {
      throw new Error(describeError(result));
    }
    this.host.notify(t("toast.jobCancelled"), "success");
    await this.host.refresh();
  }

  async getJobDetails(jobId: string): Promise<CockpitJobDetails | null> {
    try {
      const payload = await this.host.client.taskDetails(jobId, {
        log_tail_lines: 12,
      });
      const source = asRecord(payload.details ?? payload.task ?? payload);
      const verification = asRecord(source.verification);
      const diffScope = asRecord(verification.diff_scope ?? verification.diffScope);
      const files = asArray(
        source.changed_files ?? source.changedFiles ?? diffScope.changed_files,
      )
        .map((entry) => (typeof entry === "string" ? entry : String(asRecord(entry).path ?? "")))
        .filter(Boolean);
      return {
        summary:
          typeof source.last_message === "string"
            ? source.last_message
            : typeof source.summary === "string"
              ? source.summary
              : undefined,
        stdout_tail:
          typeof source.stdout_tail === "string" ? source.stdout_tail : undefined,
        stderr_tail:
          typeof source.stderr_tail === "string" ? source.stderr_tail : undefined,
        changed_files: files.length ? files : undefined,
      };
    } catch {
      return null;
    }
  }

  async reportPending(ids: readonly string[]): Promise<void> {
    await this.pendingAction("report-pending", ids);
  }

  async dismissPending(ids: readonly string[]): Promise<void> {
    await this.pendingAction("dismiss-pending", ids);
  }

  async holdPending(ids: readonly string[]): Promise<void> {
    await this.pendingAction("hold-pending", ids);
  }

  private async pendingAction(action: string, ids: readonly string[]): Promise<void> {
    const scope = this.host.scope?.() ?? {};
    const body: Json = {};
    if (scope.conversationId) body.conversation_id = scope.conversationId;
    if (ids.length > 0) body.pending_ids = ids.map(String).filter(Boolean);
    const result = await this.host.client.taskActionList(action, body);
    if (result.ok === false) {
      throw new Error(describeError(result));
    }
    this.host.notify(
      action === "report-pending"
        ? t("toast.reported")
        : action === "hold-pending"
          ? t("toast.held")
          : t("toast.dismissed"),
      "success",
    );
    await this.host.refresh();
  }

  async updateMonitorSettings(patch: Record<string, unknown>): Promise<void> {
    await this.host.client.settings(patch);
    await this.host.refresh();
  }

  async updateSettings(
    patch: Record<string, unknown>,
  ): Promise<CockpitSettingsSaveResult> {
    const summary = asRecord(await this.host.client.settings(patch));
    const normalized = snapshotFrom(summary);
    if (normalized) {
      this.host.applyCockpitState?.(normalized, this.host.sessionRequestToken?.());
    }
    void Promise.resolve(this.host.refresh()).catch(() => undefined);
    const settings =
      normalized?.settings ??
      normalizeSettingsPatch(asRecord(summary.settings ?? summary));
    return { settings, state: normalized };
  }

  async resetSettings(): Promise<CockpitSettingsSaveResult> {
    const summary = asRecord(await this.host.client.resetSettings());
    const normalized = snapshotFrom(summary);
    if (normalized) {
      this.host.applyCockpitState?.(normalized, this.host.sessionRequestToken?.());
    }
    void Promise.resolve(this.host.refresh()).catch(() => undefined);
    const settings =
      normalized?.settings ??
      normalizeSettingsPatch(asRecord(summary.settings ?? summary));
    return { settings, state: normalized };
  }

  async probeExecutors(): Promise<CockpitExecutorStatus[]> {
    const payload = await this.host.client.taskActionList("probe-executors", {
      force_refresh: true,
    });
    const executors = normalizeExecutorStatuses(
      payload.executors,
      this.host.cockpitState?.()?.settings.defaultExecutor ?? "dsh",
    );
    const cached = this.host.cockpitState?.();
    if (cached) {
      this.host.applyCockpitState?.(
        { ...cached, executors },
        this.host.sessionRequestToken?.(),
      );
    }
    void Promise.resolve(this.host.refresh()).catch(() => undefined);
    return executors;
  }

  async cleanupStorage(): Promise<CockpitStorageCleanupResult> {
    const summary = await this.host.client.taskActionList("cleanup-storage", {
      confirm_cleanup: true,
    });
    if (summary.ok === false && summary.partial !== true) {
      throw new Error(describeError(summary));
    }
    const normalized = snapshotFrom(summary);
    if (normalized) {
      this.host.applyCockpitState?.(normalized, this.host.sessionRequestToken?.());
    }
    void Promise.resolve(this.host.refresh()).catch(() => undefined);
    const errors = asArray(summary.errors).map((entry) => String(entry));
    const skippedWorktrees = asArray(summary.skipped_worktrees).map((entry) =>
      String(entry),
    );
    return {
      removedJobs: Math.max(0, Number(summary.removed_jobs ?? 0) || 0),
      removedWorktrees: Math.max(0, Number(summary.removed_worktrees ?? 0) || 0),
      reclaimedBytes: Math.max(0, Number(summary.reclaimed_bytes ?? 0) || 0),
      partial:
        summary.partial === true ||
        errors.length > 0 ||
        skippedWorktrees.length > 0,
      errors,
      skippedWorktrees,
      state: normalized,
    };
  }

  async dismissAttention(jobId: string): Promise<void> {
    // Dismissing a failed task resolves it on the Daemon so its red badge,
    // counters, and sidebar prefix clear everywhere, not just in this view.
    const payload = await this.host.client.taskAction("resolve", jobId, {
      node_id: this.foldedNodeId(jobId),
      reason: "dismissed in cockpit",
      dismiss: true,
      // A panel action targets a known job id; never attach another session's
      // conversation/project scope to a cross-scope mutation.
      ...this.scopedArgs(),
      conversation_id: undefined,
      origin_conversation_id: undefined,
      project_root: undefined,
    });
    if (payload.ok === false) throw new Error(describeError(payload));
    this.host.notify(t("toast.attentionResolved"), "success");
    await this.host.refresh();
  }

  async setSessionOrchestrationMode(
    conversationId: string,
    enabled: boolean,
  ): Promise<void> {
    const payload = await this.host.client.taskActionList("session-mode", {
      conversation_id: conversationId,
      enabled,
    });
    if (payload.ok === false) throw new Error(describeError(payload));
    this.host.notify(
      enabled ? t("session.mode.enabledToast") : t("session.mode.pausedToast"),
      "success",
    );
    await this.host.refresh();
  }

  private foldedNodeId(jobId: string): string {
    const node = this.host.cockpitState?.()?.nodes.find(
      (candidate) =>
        candidate.id === jobId ||
        candidate.jobId === jobId ||
        candidate.attempts.some((attempt) => attempt.jobId === jobId),
    );
    return node?.id || jobId;
  }

  async openFile(path: string, cwd?: string | null): Promise<void> {
    const scope = this.host.scope?.() ?? {};
    const projectRoot =
      cwd || scope.projectRoot || this.host.cockpitState?.()?.projectRoot || null;
    const uri = buildFileUri(path, projectRoot);
    if (!uri) return;
    await this.openAuxPane({ tabType: "fileView", uri });
  }

  async openFileDiff(path: string): Promise<void> {
    await this.openFile(path);
  }

  private async openAuxPane(params: Json): Promise<void> {
    const opened = await this.host.client.toggleAuxPane(params);
    if (opened) return;
    const uri = typeof params.uri === "string" ? params.uri : "";
    if (uri && (await copyText(uri))) {
      this.host.notify(t("toast.pathCopied"), "info");
      return;
    }
    this.host.notify(t("toast.openFileFailed"), "info");
  }

  async prefillOrSendPrompt(text: string): Promise<void> {
    const result = await this.host.client.sendInstruction(text);
    if (result.delivered) {
      this.host.notify(t("toast.takeoverSent"), "success");
      return;
    }
    this.host.notify(
      result.copied
        ? t("toast.instructionCopied")
        : t("toast.copyInstruction", { text }),
      "info",
    );
  }

  openFullPanel(target: "agent_flow"): void {
    this.host.openFullPanel(target);
  }
}
