/**
 * Cockpit adapter backed by the Daemon's HTTP REST API.
 *
 * Every action maps to a real endpoint; there is no MCP tool transport and no
 * host RPC fallback. Host-only affordances (opening an aux pane) degrade to a
 * clear toast and clipboard copy when the page runs in a standalone browser.
 */

import type {
  CockpitAdapter,
  CockpitExecutorLoginResult,
  CockpitExecutorStatus,
  CockpitGranularity,
  CockpitJobDetails,
  CockpitMarketplaceMigrationResult,
  CockpitNativeOpenMode,
  CockpitNativeOpenResult,
  CockpitNode,
  CockpitRetryTaskResult,
  CockpitSelfUpgradeResult,
  CockpitSettingsSaveResult,
  CockpitState,
  CockpitStorageCleanupResult,
  CockpitUpdate,
} from "./cockpitContract";
import {
  normalizeCockpitState,
  normalizeExecutorStatuses,
  normalizeSettingsPatch,
  normalizeUpdate,
  resolveHostCapabilities,
  resolveHostId,
  sessionPausedToastKey,
  upgradeSuccessToastKey,
} from "./cockpitContract";
import type { HttpDaemonClient } from "./httpClient";
import { copyText } from "./httpClient";
import type { SessionRequestToken } from "./sessionState";
import { formatNativeLaunchTarget, t } from "../i18n";
import { buildFileUri } from "./fileUri";

type Json = Record<string, unknown>;

export interface HttpCockpitHost {
  /** Daemon REST client shared with the shell. */
  client: HttpDaemonClient;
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

const GRANULARITY_MAP: Record<CockpitGranularity, CockpitGranularity> = {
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

function snapshotFrom(
  payload: unknown,
  hostCapabilities?: CockpitState["hostCapabilities"],
): CockpitState | null {
  const structured = asRecord(payload);
  const nested = asRecord(
    structured.cockpit_state ?? structured.cockpit ?? structured.state,
  );
  const source = Object.keys(nested).length > 0 ? nested : structured;
  const looksLikeSnapshot =
    "priority_state" in source ||
    "scorecard" in source ||
    ("nodes" in source && "context" in source);
  if (!looksLikeSnapshot) return null;
  const normalized = normalizeCockpitState(source);
  return !normalized.hostCapabilities && hostCapabilities
    ? { ...normalized, hostCapabilities }
    : normalized;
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
      const normalized = snapshotFrom(payload, this.host.client.hostCapabilities);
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
    const normalized = snapshotFrom(summary, this.host.client.hostCapabilities);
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
    const normalized = snapshotFrom(summary, this.host.client.hostCapabilities);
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
    const normalized = snapshotFrom(summary, this.host.client.hostCapabilities);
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

  async fetchDiagnostics(): Promise<string | null> {
    const client = this.host.client;
    const payload =
      typeof client.diagnostics === "function"
        ? await client.diagnostics()
        : await client.json<Json>("/api/diagnostics");
    return typeof payload.text === "string" && payload.text.trim().length > 0
      ? payload.text
      : null;
  }

  async openLogs(): Promise<{ ok: boolean; opened: boolean; logDir: string }> {
    const client = this.host.client;
    const payload =
      typeof client.openLogs === "function"
        ? await client.openLogs()
        : await client.taskActionList("open-logs", {});
    return {
      ok: payload.ok !== false,
      opened: payload.opened === true,
      logDir: typeof payload.log_dir === "string" ? payload.log_dir : "",
    };
  }

  async dismissAttention(jobId: string): Promise<void> {
    // Route through `/api/actions/dismiss-attention` so both terminal failures
    // (failed/interrupted/timed_out) and completed `changes_requested` review
    // alerts record a dismissal, update the job, and resync sidebar titles.
    const conversationId = this.conversationIdForJob(jobId);
    const body: Json = {
      job_id: jobId,
      node_id: this.foldedNodeId(jobId),
      reason: "dismissed in cockpit",
      ...(conversationId ? { conversation_id: conversationId } : {}),
    };
    const payload = await this.host.client.taskActionList(
      "dismiss-attention",
      body,
    );
    if (payload.ok === false) throw new Error(describeError(payload));
    this.host.notify(t("toast.attentionResolved"), "success");
    await this.host.refresh();
  }

  async setSessionOrchestrationMode(
    conversationId: string,
    enabled: boolean,
  ): Promise<void> {
    const client = this.host.client;
    let payload: Json;
    try {
      payload =
        typeof client.setSessionOrchestrationMode === "function"
          ? await client.setSessionOrchestrationMode(conversationId, enabled)
          : await client.taskActionList("session-mode", {
              conversation_id: conversationId,
              enabled,
            });
    } catch (error) {
      const detail = describeError(error);
      if (detail.includes("no_enabled_agents")) {
        this.host.notify(t("session.mode.noEnabledAgentsToast"), "info");
        const err = new Error("no_enabled_agents") as Error & {
          code?: string;
          notified?: boolean;
        };
        err.code = "no_enabled_agents";
        err.notified = true;
        throw err;
      }
      throw error;
    }
    if (payload.ok === false) {
      if (payload.error === "no_enabled_agents") {
        this.host.notify(t("session.mode.noEnabledAgentsToast"), "info");
        const err = new Error("no_enabled_agents") as Error & {
          code?: string;
          notified?: boolean;
        };
        err.code = "no_enabled_agents";
        err.notified = true;
        throw err;
      }
      throw new Error(describeError(payload));
    }
    const activeJobs = Math.max(0, Number(payload.active_jobs_count) || 0);
    const activeSameCwd = Math.max(
      0,
      Number(payload.active_same_cwd_count) || 0,
    );
    const hostId = resolveHostId(this.host.cockpitState?.());
    const message = enabled
      ? t("session.mode.enabledToast")
      : activeSameCwd > 0
        ? t("session.mode.pausedWithActiveSameCwdToast", { n: activeJobs })
        : activeJobs > 0
          ? t("session.mode.pausedWithActiveToast", { n: activeJobs })
          : t(sessionPausedToastKey(hostId));
    this.host.notify(message, "success");
    await this.host.refresh();
  }

  async dismissOnboarding(kind: "onboarding" = "onboarding"): Promise<void> {
    const client = this.host.client;
    const payload =
      typeof client.dismissOnboarding === "function"
        ? await client.dismissOnboarding(kind)
        : await client.taskActionList("onboarding-dismiss", { kind });
    if (payload.ok === false) {
      throw new Error(describeError(payload));
    }
    const cached = this.host.cockpitState?.();
    if (cached) {
      const current = cached.onboarding ?? {
        needed: false,
        completedAt: null,
      };
      const nextOnboarding = {
        ...current,
        needed: false,
        completedAt: Math.floor(Date.now() / 1000),
      };
      this.host.applyCockpitState?.(
        { ...cached, onboarding: nextOnboarding },
        this.host.sessionRequestToken?.(),
      );
    }
    await this.host.refresh();
  }

  async checkUpdate(force = true): Promise<CockpitUpdate | null> {
    const client = this.host.client;
    const payload =
      typeof client.checkUpdate === "function"
        ? await client.checkUpdate(force)
        : await client.taskActionList("check-update", { force });
    const update = normalizeUpdate(payload.update);
    const cached = this.host.cockpitState?.();
    if (cached && update) {
      this.host.applyCockpitState?.(
        { ...cached, update },
        this.host.sessionRequestToken?.(),
      );
    }
    void Promise.resolve(this.host.refresh()).catch(() => undefined);
    return update;
  }

  async selfUpgrade(): Promise<CockpitSelfUpgradeResult> {
    const client = this.host.client;
    let payload: Json;
    try {
      payload =
        typeof client.selfUpgrade === "function"
          ? await client.selfUpgrade()
          : await client.taskActionList("self-upgrade", {});
    } catch (error) {
      const detail = describeError(error);
      this.host.notify(t("update.upgradeFailed", { error: detail }), "danger");
      return { ok: false, error: detail };
    }
    if (payload.ok === false) {
      const detail = describeError(payload);
      this.host.notify(t("update.upgradeFailed", { error: detail }), "danger");
      return { ok: false, error: detail };
    }
    const version = typeof payload.version === "string" ? payload.version : "";
    const requiresReload = payload.requires_reload !== false;
    const currentState = this.host.cockpitState?.();
    const hostId = resolveHostId(currentState);
    const hostCaps = resolveHostCapabilities(
      currentState?.hostCapabilities ?? this.host.client.hostCapabilities,
      hostId,
    );
    this.host.notify(
      t(upgradeSuccessToastKey(hostId, hostCaps.supportsSidecar), {
        version: version || "",
      }),
      "success",
    );
    void Promise.resolve(this.host.refresh()).catch(() => undefined);
    return { ok: true, version, requiresReload };
  }

  async dismissUpdate(version: string): Promise<void> {
    const client = this.host.client;
    const payload =
      typeof client.dismissUpdate === "function"
        ? await client.dismissUpdate(version)
        : await client.taskActionList("dismiss-update", { version });
    if (payload.ok === false) {
      throw new Error(describeError(payload));
    }
    const update = normalizeUpdate(payload.update);
    const cached = this.host.cockpitState?.();
    if (cached) {
      const nextUpdate =
        update ??
        (cached.update ? { ...cached.update, dismissed: true } : null);
      this.host.applyCockpitState?.(
        { ...cached, update: nextUpdate },
        this.host.sessionRequestToken?.(),
      );
    }
    await this.host.refresh();
  }

  async prepareMarketplaceMigration(
    marketplaceId?: string | null,
  ): Promise<CockpitMarketplaceMigrationResult> {
    const client = this.host.client;
    let payload: Json;
    try {
      payload =
        typeof client.prepareMarketplaceMigration === "function"
          ? await client.prepareMarketplaceMigration(marketplaceId)
          : await client.taskActionList("prepare-marketplace-migration", {
              ...(marketplaceId ? { marketplace_id: marketplaceId } : {}),
            });
    } catch (error) {
      const detail = describeError(error);
      this.host.notify(t("update.migrationFailed", { error: detail }), "danger");
      return { ok: false, error: detail };
    }
    if (payload.ok === false) {
      const detail = describeError(payload);
      this.host.notify(t("update.migrationFailed", { error: detail }), "danger");
      return { ok: false, error: detail };
    }
    const deepLink = typeof payload.deep_link === "string" ? payload.deep_link : "";
    const cliCommand = typeof payload.cli_command === "string" ? payload.cli_command : "";
    this.host.notify(t("update.migrationReadyToast"), "success");
    return { ok: true, deepLink, cliCommand };
  }

  private findNodeByJob(jobId: string): CockpitNode | undefined {
    return this.host.cockpitState?.()?.nodes.find(
      (candidate) =>
        candidate.id === jobId ||
        candidate.jobId === jobId ||
        candidate.attention?.sourceJobId === jobId ||
        (candidate.attempts ?? []).some((attempt) => attempt.jobId === jobId),
    );
  }

  private foldedNodeId(jobId: string): string {
    return this.findNodeByJob(jobId)?.id || jobId;
  }

  private conversationIdForJob(jobId: string): string | undefined {
    const state = this.host.cockpitState?.();
    if (!state || state.session.unbound === true || state.session.scoped === false) {
      return undefined;
    }
    if (!this.findNodeByJob(jobId)) return undefined;
    const conversationId = (
      state.session.conversationId ||
      state.context.conversationId ||
      ""
    ).trim();
    return conversationId || undefined;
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

  async openTaskNative(
    jobId: string,
    mode: CockpitNativeOpenMode = "open",
  ): Promise<CockpitNativeOpenResult> {
    const payload = asRecord(await this.host.client.openTaskNative(jobId, mode));
    const resolvedMode: CockpitNativeOpenMode =
      payload.mode === "command" || mode === "command" ? "command" : "open";
    const executor = typeof payload.executor === "string" ? payload.executor : "";
    const command = typeof payload.command === "string" ? payload.command : "";
    const launchTarget =
      typeof payload.launch_target === "string" ? payload.launch_target : "";
    const launched = payload.launched === true;
    const result: CockpitNativeOpenResult = {
      ok: payload.ok !== false,
      launched,
      mode: resolvedMode,
      executor,
      session_id: typeof payload.session_id === "string" ? payload.session_id : "",
      cwd: typeof payload.cwd === "string" ? payload.cwd : "",
      worktree_fallback: payload.worktree_fallback === true,
      command,
      launch_target: launchTarget,
    };
    const targetLower = launchTarget.toLowerCase();
    const isDshDesktop =
      executor.toLowerCase() === "dsh" &&
      (targetLower.includes("desktop") || targetLower.includes("app") || !launched);
    const shouldCopy =
      Boolean(command) && (resolvedMode === "command" || !launched || isDshDesktop);

    if (shouldCopy) {
      const copied = await copyText(command);
      if (resolvedMode === "command") {
        this.host.notify(
          copied ? t("toast.nativeCommandCopied") : t("toast.copyInstruction", { text: command }),
          copied ? "success" : "info",
        );
      } else if (launched && isDshDesktop) {
        const targetLabel = formatNativeLaunchTarget(launchTarget, executor || "DSH");
        this.host.notify(
          copied
            ? t("toast.nativeOpenedAndCopied", { target: targetLabel })
            : t("toast.nativeOpened", { target: targetLabel }),
          "success",
        );
      } else {
        this.host.notify(
          copied ? t("toast.nativeFallbackCopied") : t("toast.copyInstruction", { text: command }),
          "info",
        );
      }
    } else if (launched) {
      const targetLabel = formatNativeLaunchTarget(
        launchTarget,
        executor || t("native.target.terminal"),
      );
      this.host.notify(
        t("toast.nativeOpened", { target: targetLabel }),
        "success",
      );
    } else if (!result.ok) {
      this.host.notify(describeError(payload) || t("toast.nativeOpenFailed"), "danger");
    }
    return result;
  }

  async openExecutorLogin(
    executor: string,
    mode: CockpitNativeOpenMode = "open",
  ): Promise<CockpitExecutorLoginResult> {
    const payload = asRecord(
      await this.host.client.openExecutorLogin(executor, mode),
    );
    const resolvedMode: CockpitNativeOpenMode =
      payload.mode === "command" || mode === "command" ? "command" : "open";
    const resolvedExecutor =
      typeof payload.executor === "string" && payload.executor
        ? payload.executor
        : executor;
    const command = typeof payload.command === "string" ? payload.command : "";
    const launchTarget =
      typeof payload.launch_target === "string" ? payload.launch_target : "";
    const launched = payload.launched === true;
    const result: CockpitExecutorLoginResult = {
      ok: payload.ok !== false,
      launched,
      mode: resolvedMode,
      executor: resolvedExecutor,
      command,
      launch_target: launchTarget,
    };
    if (result.ok) {
      void Promise.resolve(this.host.refresh()).catch(() => undefined);
    }
    return result;
  }

  async retryTask(jobId: string): Promise<CockpitRetryTaskResult> {
    const conversationId = this.conversationIdForJob(jobId);
    const payload = asRecord(
      await this.host.client.retryTask(
        jobId,
        conversationId ? { conversation_id: conversationId } : {},
      ),
    );
    if (payload.ok === false) throw new Error(describeError(payload));
    const newJobId =
      typeof payload.job_id === "string"
        ? payload.job_id
        : typeof payload.jobId === "string"
          ? payload.jobId
          : "";
    const retriedFrom =
      typeof payload.retried_from === "string" && payload.retried_from
        ? payload.retried_from
        : jobId;
    const result: CockpitRetryTaskResult = {
      ok: true,
      jobId: newJobId,
      retriedFrom,
    };
    void Promise.resolve(this.host.refresh()).catch(() => undefined);
    return result;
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
