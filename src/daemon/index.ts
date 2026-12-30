// Executable entry for `dist/daemon.mjs`: the single-instance Brawn Daemon.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  HostAdapterRegistry,
  createDefaultHostRegistry,
  getDefaultHostAdapter,
} from "../adapters";
import {
  getHostCapabilities,
  type HostAdapter,
} from "../adapters/types";
import {
  readAllBrainHookStates,
} from "../cockpit/brain_state";
import { buildCockpitState } from "../cockpit/bridge/state_builder";
import { ContextMonitor } from "../cockpit/context/monitor";
import { clearWarmWorktreePool } from "../jobs/git_ops";
import { ensureStateDir } from "../jobs/helpers";
import { JobManager } from "../jobs/manager";
import { getBackendBuildInfo } from "../shared/build_info";
import {
  migrateLegacyStateDirIfNeeded,
  resolveStateDir,
  SERVER_VERSION,
} from "../shared/constants";
import {
  checkNodeSqliteSupport,
  maybeReexecWithCompatibleNode,
} from "../shared/node_runtime";
import {
  checkpointStateDb,
  closeStateDb,
  setStateDbDiagnosticReporter,
  stateDbRevision,
} from "../shared/state_db";
import { normalizeBooleanSetting } from "../shared/settings";
import {
  CRITICAL_CHECK_INTERVAL_SEC,
  checkForUpdate,
  isTestEnvironment,
} from "../shared/updater";
import { buildUpdaterOptions, type DaemonUpdaterHooks } from "./routes/shared";
import {
  DAEMON_DATA_DIR_ENV,
  DAEMON_MODE_ENV,
  DAEMON_TOKEN_ENV,
  acquireSingletonDaemon,
  createDaemonToken,
  daemonVersion,
  removeDaemonMetadata,
  releaseDaemonLock,
  writeDaemonMetadata,
} from "./lifecycle";
import {
  openDiagnosticsLog,
  type DiagnosticsLogOptions,
  type DiagnosticsLogger,
  type LogsDirOpener,
} from "./diagnostics_log";
import { createDaemonServer, type DaemonServer } from "./server";
import { conversationTitleStates, syncConversationTitles } from "./sidebar_titles";
import type { DaemonMetadata, DaemonMode } from "./types";
import {
  DEFAULT_WAKE_MCP_SETTLE_SEC,
  DEFAULT_WAKE_STARTUP_GRACE_SEC,
  startNotifier,
  type NotifierHandle,
  type NotifierOptions,
} from "../wake/tick";

export { JobManager } from "../jobs/manager";
export { resolveStateDir } from "../shared/constants";

export interface StartDaemonOptions {
  env?: Record<string, string | undefined>;
  dataDir?: string;
  port?: number;
  mode?: DaemonMode;
  token?: string;
  adapter?: HostAdapter;
  /** Multi-host lookup seam; defaults to a registry containing the active adapter. */
  registry?: HostAdapterRegistry;
  manager?: JobManager;
  monitor?: ContextMonitor;
  uiDir?: string;
  preloadPath?: string | null;
  handoff?: DaemonMetadata | null;
  startedAt?: number;
  /** Deterministic test seam; replaces the platform browser opener. */
  openBrowser?: (url: string) => void;
  /** Deterministic test seam for `POST /api/actions/open-logs`. */
  openLogsDir?: LogsDirOpener;
  /** Test/embedding seam for local black-box diagnostics logging. */
  diagnosticsLog?: Partial<Omit<DiagnosticsLogOptions, "stateDir">>;
  /** Test/embedding seam for the terminal-job wake watcher. */
  notifier?: NotifierOptions & { intervalMs?: number };
  /** Test/embedding seam for the background event-bridge polling interval. */
  eventBridge?: { intervalMs?: number };
  /** Test/embedding seam for background update checks and upgrade actions. */
  updater?: DaemonUpdaterHooks & { initialDelayMs?: number; intervalMs?: number };
  /** Test/embedding seam for wake-safe self-drain timing. */
  drainPollMs?: number;
  drainIdleSettleMs?: number;
  drainMaxWakeWaitMs?: number;
  /** Optional callback invoked after daemon shutdown completes. */
  onShutdown?: () => void;
}

export interface RunningDaemon {
  manager: JobManager;
  monitor: ContextMonitor;
  adapter: HostAdapter;
  server: DaemonServer;
  diagnosticsLog: DiagnosticsLogger;
  mode: DaemonMode;
  meta: DaemonMetadata | null;
  close: () => Promise<void>;
}

export type StartDaemonResult =
  | { status: "started"; daemon: RunningDaemon }
  | { status: "already-running"; meta: DaemonMetadata }
  | { status: "handoff-deferred"; daemon: RunningDaemon };

function parseNonNegSec(raw: string | undefined): number | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function resolveMode(
  env: Record<string, string | undefined>,
  adapter: HostAdapter,
): DaemonMode {
  const forced = env[DAEMON_MODE_ENV];
  if (forced === "sidecar" || forced === "standalone") return forced;
  const sidecarPort = String(adapter.resolveSidecarConfig?.(env).webPort ?? "").trim();
  return sidecarPort ? "sidecar" : "standalone";
}

function resolvePort(
  env: Record<string, string | undefined>,
  mode: DaemonMode,
  adapter: HostAdapter,
): number {
  const raw =
    mode === "sidecar"
      ? String(adapter.resolveSidecarConfig?.(env).webPort ?? env.BRAWN_DAEMON_PORT ?? "").trim()
      : String(env.BRAWN_DAEMON_PORT ?? "").trim();
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`invalid daemon port: ${raw}`);
  }
  return parsed;
}

function startEventBridge(
  manager: JobManager,
  adapter: HostAdapter,
  server: DaemonServer,
  intervalMs = 1_000,
): () => void {
  const statuses = new Map<string, string>();
  const configPath = path.join(manager.stateDir, "config.json");
  let lastBrainRev = "";
  const brainEntries = new Map<string, { status: string; updated_at: number }>();
  let seeded = false;
  let syncInFlight = false;
  let titleSyncPending = false;
  let disabledClearDone = false;
  let lastFingerprint = "";
  let lastTitleSnapshotKey = "";
  let lastFullScanAt = 0;
  let lastSeenEventId = server.eventBus.events.at(-1)?.id ?? 0;
  const effectiveIntervalMs = Math.max(10, intervalMs);
  const safetyPollMs = Math.max(effectiveIntervalMs * 10, 250);

  const statKey = (target: string): string => {
    try {
      const stat = fs.statSync(target, { bigint: true });
      return `${stat.mtimeNs}:${stat.size}`;
    } catch {
      return "";
    }
  };

  const computeFingerprint = (): string =>
    `${stateDbRevision(manager.stateDir)}|${statKey(configPath)}`;

  const consumeExternalEventBusDirty = (): boolean => {
    const events = server.eventBus.events;
    if (events.length === 0) return false;
    const latestId = events[events.length - 1]!.id;
    if (latestId <= lastSeenEventId) return false;
    let dirty = false;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i]!;
      if (event.id <= lastSeenEventId) break;
      if (event.type === "task" || event.type === "settings") {
        dirty = true;
        break;
      }
    }
    lastSeenEventId = latestId;
    return dirty;
  };

  const titleSettings = (): { enabled: boolean } => {
    try {
      const settings = manager.getSettings();
      return {
        enabled: settings.sidebar_title_status !== false,
      };
    } catch {
      return { enabled: true };
    }
  };

  const scanBrainState = (): void => {
    const rev = stateDbRevision(manager.stateDir);
    if (!rev) {
      lastBrainRev = "";
      brainEntries.clear();
      return;
    }
    if (rev === lastBrainRev) return;
    lastBrainRev = rev;
    const current = readAllBrainHookStates(manager.stateDir);
    for (const conversationId of brainEntries.keys()) {
      if (!current.has(conversationId)) {
        brainEntries.delete(conversationId);
      }
    }
    for (const [conversationId, entry] of current) {
      const previous = brainEntries.get(conversationId);
      const changed =
        previous === undefined ||
        previous.status !== entry.status ||
        previous.updated_at !== entry.updated_at;
      brainEntries.set(conversationId, {
        status: entry.status,
        updated_at: entry.updated_at,
      });
      if (seeded && changed) {
        const active = entry.status === "running";
        const updatedAtIso =
          Number.isFinite(entry.updated_at) && entry.updated_at > 0
            ? new Date(entry.updated_at * 1000).toISOString()
            : new Date().toISOString();
        server.eventBus.publish({
          type: "brain",
          conversation_id: conversationId,
          data: {
            conversation_id: conversationId,
            brain_active: active,
            status: entry.status,
            source: "hook",
            reason: active ? "brain_active" : "brain_idle",
            updated_at: updatedAtIso,
          },
        });
      }
    }
  };
  const scan = (): void => {
    scanBrainState();
    const nowMs = Date.now();
    const eventBusDirty = consumeExternalEventBusDirty();
    const fingerprint = computeFingerprint();
    const safetyDue = nowMs - lastFullScanAt >= safetyPollMs;
    if (
      seeded &&
      !eventBusDirty &&
      !titleSyncPending &&
      fingerprint === lastFingerprint &&
      !safetyDue
    ) {
      return;
    }

    let metas;
    try {
      metas = manager.loadAllMetas();
    } catch {
      return;
    }
    lastFullScanAt = nowMs;
    const seenJobIds = new Set<string>();
    const states = conversationTitleStates(metas, { stateDir: manager.stateDir });
    for (const meta of metas) {
      const jobId = String(meta.job_id ?? "");
      if (!jobId) continue;
      seenJobIds.add(jobId);
      const status = String(meta.status ?? "").trim().toLowerCase();
      const conversationId = String(meta.origin_conversation_id ?? "").trim();
      if (seeded && statuses.get(jobId) !== status) {
        const published = server.eventBus.publish({
          type: "task",
          conversation_id: conversationId || undefined,
          project_root:
            typeof meta.project_root === "string" ? meta.project_root : undefined,
          data: { job_id: jobId, status, meta },
        });
        lastSeenEventId = Math.max(lastSeenEventId, published.id);
      }
      statuses.set(jobId, status);
    }
    for (const jobId of statuses.keys()) {
      if (!seenJobIds.has(jobId)) {
        statuses.delete(jobId);
      }
    }
    lastFingerprint = computeFingerprint();

    const { enabled } = titleSettings();
    if (!enabled) {
      lastTitleSnapshotKey = "";
      titleSyncPending = false;
      // Titles may start disabled. Clear once across known history plus any
      // adapter-known decorated conversation so a prior process's ⚡/🔴/🔔
      // prefix cannot survive forever.
      if (!disabledClearDone) {
        disabledClearDone = true;
        const ids = new Set<string>(states.keys());
        for (const id of adapter.listDecoratedConversations?.() ?? []) {
          if (String(id).trim()) ids.add(String(id));
        }
        void adapter.clearSidebarTitles?.([...ids]).catch(() => undefined);
      }
    } else {
      disabledClearDone = false;
      const titleSnapshotKey = [...states.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, b]) => `${id}:${b.running}:${b.failed}:${b.pending}:${b.failedJobIds.join(",")}`)
        .join(";");
      // Reconcile on startup and whenever title-relevant state changes so
      // stale red lights clear without re-scanning on every idle tick.
      if (!seeded || titleSnapshotKey !== lastTitleSnapshotKey) {
        if (!syncInFlight) {
          syncInFlight = true;
          titleSyncPending = false;
          lastTitleSnapshotKey = titleSnapshotKey;
          void syncConversationTitles(manager, adapter, { gapMs: 20 })
            .catch(() => undefined)
            .finally(() => {
              syncInFlight = false;
            });
        } else {
          titleSyncPending = true;
        }
      } else {
        titleSyncPending = false;
      }
    }
    seeded = true;
  };

  scan();
  const scanTimer = setInterval(scan, effectiveIntervalMs);
  scanTimer.unref?.();
  const heartbeatTimer = setInterval(() => {
    server.eventBus.publish({
      type: "heartbeat",
      data: { pid: process.pid, mode: server.mode },
    });
  }, 20_000);
  heartbeatTimer.unref?.();

  return () => {
    clearInterval(scanTimer);
    clearInterval(heartbeatTimer);
  };
}

/** Start the Daemon for an embedding caller or the CLI entrypoint. */
export async function startDaemon(
  options: StartDaemonOptions = {},
): Promise<StartDaemonResult> {
  const env = options.env ?? process.env;
  const configuredDataDir = String(env[DAEMON_DATA_DIR_ENV] ?? "").trim();
  const dataDir = options.dataDir ?? (configuredDataDir || resolveStateDir(env));
  migrateLegacyStateDirIfNeeded(dataDir);
  const probeAdapter =
    options.adapter ??
    (options.registry && options.registry.list().length > 0
      ? options.registry.resolve()
      : getDefaultHostAdapter(env));
  const mode = options.mode ?? resolveMode(env, probeAdapter);
  const port = options.port ?? resolvePort(env, mode, probeAdapter);
  const buildInfo = getBackendBuildInfo();
  const acquired = await acquireSingletonDaemon({
    dataDir,
    mode,
    version: SERVER_VERSION,
    ...(buildInfo.build_id ? { buildId: buildInfo.build_id } : {}),
  });
  if (acquired.alreadyRunning === true && acquired.meta) {
    return { status: "already-running", meta: acquired.meta };
  }
  const deferred = acquired.handoffDeferred === true;
  const existingMeta = acquired.existingMeta ?? acquired.meta ?? null;
  if (deferred && existingMeta === null) {
    throw new Error(
      "daemon handoff was deferred but no existing daemon metadata is available to proxy",
    );
  }
  if (deferred && existingMeta !== null && port !== 0 && port === existingMeta.port) {
    throw new Error(
      `cannot bind daemon on port ${port}: the existing daemon already owns it; ` +
        "choose a different sidecar port",
    );
  }
  const configuredToken = String(env[DAEMON_TOKEN_ENV] ?? "").trim();
  const token = options.token ?? (configuredToken || createDaemonToken());
  const ensuredStateDir = ensureStateDir(dataDir);
  const registry =
    options.registry ??
    createDefaultHostRegistry({ env, stateDir: ensuredStateDir });
  const adapter = options.adapter ?? registry.resolve();
  if (options.adapter || registry.get(adapter.name) !== adapter) {
    registry.register(adapter, { active: true });
  }
  const hostDataDir = adapter.resolveDataDir?.({ env }) ?? null;
  const manager =
    options.manager ??
    new JobManager(ensuredStateDir, {
      env,
      hostAdapter: adapter,
      hostRegistry: registry,
      ...(hostDataDir ? { appDataDir: hostDataDir } : {}),
    });
  const diagnosticsLog = openDiagnosticsLog({
    stateDir: manager.stateDir,
    pid: process.pid,
    version: SERVER_VERSION,
    mode,
    ...options.diagnosticsLog,
  });
  setStateDbDiagnosticReporter((event) => {
    diagnosticsLog.log("sqlite", `${event.op}: ${event.message}`);
  });
  manager.setDiagnosticsLog(diagnosticsLog);
  const anyContextTelemetry =
    getHostCapabilities(adapter).supportsContextTelemetry ||
    registry.list().some((item) => getHostCapabilities(item).supportsContextTelemetry);
  const monitor =
    options.monitor ??
    new ContextMonitor({
      stateDir: manager.stateDir,
      jobManager: manager,
      hostAdapter: adapter,
      hostRegistry: registry,
      ...(hostDataDir && !options.manager ? { antigravityDir: hostDataDir } : {}),
      supportsContextTelemetry: anyContextTelemetry,
    });
  manager.setCockpitStateBuilder((cockpitOptions) =>
    buildCockpitState(manager, monitor, {
      hostRegistry: registry,
      ...cockpitOptions,
    }),
  );
  const daemonStartedAtMs = options.startedAt ?? Date.now();
  const daemonStartedAtSec = daemonStartedAtMs / 1000;
  const inTest =
    isTestEnvironment(env) ||
    (env.NODE_ENV !== "production" && isTestEnvironment(process.env));
  const startupGraceSec =
    options.notifier?.startupGraceSec ??
    parseNonNegSec(env.BRAWN_WAKE_STARTUP_GRACE_SEC) ??
    (inTest ? 0 : DEFAULT_WAKE_STARTUP_GRACE_SEC);
  const mcpSettleSec =
    options.notifier?.mcpSettleSec ??
    parseNonNegSec(env.BRAWN_WAKE_MCP_SETTLE_SEC) ??
    DEFAULT_WAKE_MCP_SETTLE_SEC;

  let stopBridge: (() => void) | null = null;
  let stopUpdater: (() => void) | null = null;
  let stopCheckpoint: (() => void) | null = null;
  let notifier: NotifierHandle | null = null;
  let mcpReadyAtSec: number | null = null;
  let mcpSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let meta: DaemonMetadata | null = null;

  const onMcpReady = (info: {
    pid?: number;
    source?: string;
    clientName?: string;
    clientVersion?: string;
  }) => {
    const nowSec = options.notifier?.now ? options.notifier.now() : Date.now() / 1000;
    const isFirst = mcpReadyAtSec === null;
    if (isFirst) {
      mcpReadyAtSec = nowSec;
    }
    diagnosticsLog.log(
      "wake",
      `mcp_ready source=${info.source ?? "mcp"} pid=${info.pid ?? "?"} first=${isFirst} settle_sec=${mcpSettleSec}`,
    );
    if (isFirst && !closed) {
      if (mcpSettleSec <= 0) {
        notifier?.trigger();
      } else if (mcpSettleTimer === null) {
        mcpSettleTimer = setTimeout(() => {
          mcpSettleTimer = null;
          if (!closed) notifier?.trigger();
        }, Math.ceil(mcpSettleSec * 1000) + 10);
        mcpSettleTimer.unref?.();
      }
    }
    return {
      ready_at: mcpReadyAtSec,
      settle_sec: mcpSettleSec,
      startup_grace_sec: startupGraceSec,
    };
  };

  const server = createDaemonServer({
    manager,
    monitor,
    adapter,
    registry,
    mode,
    token,
    sidecarToken: String(adapter.resolveSidecarConfig?.(env).uiToken ?? "").trim() || null,
    version: SERVER_VERSION,
    dataDir,
    uiDir: options.uiDir,
    preloadPath: options.preloadPath,
    handoff: deferred ? existingMeta : null,
    startedAt: daemonStartedAtMs,
    openBrowser: options.openBrowser,
    openLogsDir: options.openLogsDir,
    diagnosticsLog,
    updater: options.updater,
    onMcpReady,
    drainPollMs: options.drainPollMs,
    drainIdleSettleMs: options.drainIdleSettleMs,
    drainMaxWakeWaitMs: options.drainMaxWakeWaitMs,
    onShutdown: () => {
      void close().finally(() => options.onShutdown?.());
    },
  });

  manager.startRetentionSweeper();

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (mcpSettleTimer !== null) {
      clearTimeout(mcpSettleTimer);
      mcpSettleTimer = null;
    }
    stopUpdater?.();
    stopUpdater = null;
    stopCheckpoint?.();
    stopCheckpoint = null;
    manager.setOnJobFinalized(null);
    notifier?.stop();
    notifier = null;
    stopBridge?.();
    stopBridge = null;
    await server.stop();
    try {
      await syncConversationTitles(manager, adapter, { gapMs: 0, flush: true });
    } catch {
      // Sidebar decoration is cosmetic; shutdown must still complete.
    }
    manager.dispose();
    try {
      await clearWarmWorktreePool(undefined, { timeoutMs: 5_000, background: true });
    } catch {
      // Warm worktree pool cleanup is best-effort; shutdown must never hang or fail.
    }
    await Promise.resolve(adapter.dispose()).catch(() => undefined);
    checkpointStateDb(manager.stateDir, "TRUNCATE");
    closeStateDb(manager.stateDir);
    setStateDbDiagnosticReporter(null);
    if (!deferred) {
      removeDaemonMetadata(dataDir, process.pid);
      releaseDaemonLock(dataDir, process.pid);
    }
    diagnosticsLog.close("shutdown");
  };

  try {
    const bound = await server.start(port);
    diagnosticsLog.log(
      "daemon",
      `start pid=${process.pid} mode=${mode} port=${bound.port} version=${SERVER_VERSION} adapter=${adapter.name}`,
    );
    stopBridge = startEventBridge(manager, adapter, server, options.eventBridge?.intervalMs);
    if (!deferred) {
      const checkpointTimer = setInterval(() => {
        if (!closed) checkpointStateDb(manager.stateDir, "PASSIVE");
      }, 5 * 60 * 1_000);
      checkpointTimer.unref?.();
      stopCheckpoint = () => clearInterval(checkpointTimer);
    }
    const notifierDisabled =
      normalizeBooleanSetting(env.BRAWN_NOTIFIER_DISABLE) === true;
    if (!deferred && !notifierDisabled) {
      const userNotifierLog = options.notifier?.log;
      const notifierDataDir = options.manager
        ? manager.appDataDir
        : (hostDataDir ?? manager.appDataDir);
      notifier = startNotifier({
        adapter,
        registry,
        stateDir: dataDir,
        appDataDir: notifierDataDir,
        daemonDir: path.join(notifierDataDir, "daemon"),
        presenceDir: path.join(notifierDataDir, "presence"),
        env,
        pluginRoot: manager.pluginRoot,
        daemonStartedAtSec,
        startupGraceSec,
        mcpSettleSec,
        getMcpReadyAtSec: () => mcpReadyAtSec,
        ...options.notifier,
        log: (line) => {
          diagnosticsLog.log("wake", line);
          if (userNotifierLog) {
            userNotifierLog(line);
          } else {
            process.stderr.write(`${line}\n`);
          }
        },
      });
      manager.setOnJobFinalized(() => notifier?.trigger());
    }
    const shouldRunBackgroundUpdater =
      !deferred && (!isTestEnvironment(env) || Boolean(options.updater?.fetchImpl));
    if (shouldRunBackgroundUpdater) {
      let updateInFlight = false;
      const runUpdateCheck = (): void => {
        if (closed || updateInFlight) return;
        updateInFlight = true;
        void checkForUpdate({
          ...buildUpdaterOptions(
            manager.stateDir,
            manager.pluginRoot,
            SERVER_VERSION,
            options.updater,
            env,
          ),
          force: false,
        })
          .then((update) => {
            if (!closed && update.available) {
              server.eventBus.publish({ type: "settings", data: { update } });
            }
          })
          .catch(() => undefined)
          .finally(() => {
            updateInFlight = false;
          });
      };
      const initialTimer = setTimeout(
        runUpdateCheck,
        Math.max(0, options.updater?.initialDelayMs ?? 5_000),
      );
      initialTimer.unref?.();
      const periodicTimer = setInterval(
        runUpdateCheck,
        Math.max(1_000, options.updater?.intervalMs ?? CRITICAL_CHECK_INTERVAL_SEC * 1_000),
      );
      periodicTimer.unref?.();
      stopUpdater = () => {
        clearTimeout(initialTimer);
        clearInterval(periodicTimer);
      };
    }
    if (!deferred) {
      meta = {
        pid: process.pid,
        port: bound.port,
        token,
        mode,
        version: SERVER_VERSION,
        started_at: new Date().toISOString(),
        host_adapter: adapter.name,
        ...(buildInfo.build_id ? { build_id: buildInfo.build_id } : {}),
      };
      writeDaemonMetadata(dataDir, meta);
    }
    server.eventBus.publish({
      type: "snapshot",
      data: {
        mode,
        host_adapter: adapter.name,
        port: bound.port,
        version: SERVER_VERSION,
      },
    });
  } catch (error) {
    diagnosticsLog.log(
      "daemon",
      `start_failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    await close();
    throw error;
  }

  return {
    status: deferred ? "handoff-deferred" : "started",
    daemon: { manager, monitor, adapter, server, diagnosticsLog, mode, meta, close },
  };
}

function isEntrypoint(): boolean {
  const entry = path.basename(process.argv[1] ?? "");
  return entry === "daemon.mjs" && fileURLToPath(import.meta.url).endsWith("daemon.mjs");
}

export async function main(): Promise<void> {
  const nodeSupport = checkNodeSqliteSupport();
  if (!nodeSupport.supported) {
    process.stderr.write(`${nodeSupport.message}\n`);
    process.exitCode = 1;
    return;
  }
  let cleanupListeners: (() => void) | null = null;
  const result = await startDaemon({
    onShutdown: () => {
      cleanupListeners?.();
    },
  });
  if (result.status === "already-running") {
    process.stderr.write(
      `[brawn] daemon already running on port ${result.meta.port}\n`,
    );
    return;
  }
  const daemon = result.daemon;
  let shuttingDown = false;
  const onUncaughtException = (error: Error): void => {
    const detail = error?.stack ?? error?.message ?? String(error);
    daemon.diagnosticsLog.log("fatal", `uncaughtException: ${detail}`);
    process.stderr.write(`[brawn] daemon uncaughtException: ${detail}\n`);
    process.exit(1);
  };
  const onUnhandledRejection = (reason: unknown): void => {
    const detail =
      reason instanceof Error ? reason.stack ?? reason.message : String(reason);
    daemon.diagnosticsLog.log("fatal", `unhandledRejection: ${detail}`);
    process.stderr.write(`[brawn] daemon unhandledRejection: ${detail}\n`);
  };
  const onSignal = (): void => {
    void shutdown().finally(() => process.exit(0));
  };
  cleanupListeners = () => {
    process.removeListener("uncaughtException", onUncaughtException);
    process.removeListener("unhandledRejection", onUnhandledRejection);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  };
  process.on("uncaughtException", onUncaughtException);
  process.on("unhandledRejection", onUnhandledRejection);
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    cleanupListeners?.();
    await daemon.close();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const bound = daemon.server.address();
  process.stderr.write(
    `[brawn] daemon ${daemon.mode} listening on ${bound?.url ?? "127.0.0.1"} ` +
      `(version ${daemonVersion()}, adapter ${daemon.adapter.name})\n`,
  );
}

if (isEntrypoint()) {
  if (!maybeReexecWithCompatibleNode({ mode: "async" }).reexeced) {
    const nodeSupport = checkNodeSqliteSupport();
    if (!nodeSupport.supported) {
      process.stderr.write(`${nodeSupport.message}\n`);
      process.exitCode = 1;
    } else {
      main().catch((error: unknown) => {
        process.stderr.write(
          `[brawn] daemon failed to start: ${
            error instanceof Error ? error.stack ?? error.message : String(error)
          }\n`,
        );
        process.exitCode = 1;
      });
    }
  }
}
