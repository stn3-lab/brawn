// Executable entry for `dist/daemon.mjs`: the single-instance GeminIron Daemon.

import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { createHostAdapter } from "../adapters";
import type { HostAdapter } from "../adapters/types";
import { buildCockpitState } from "../cockpit/cockpit_bridge";
import { ContextMonitor } from "../cockpit/context_monitor";
import { ensureStateDir, JobManager } from "../jobs/jobs";
import { resolveStateDir, SERVER_VERSION } from "../shared/constants";
import { normalizeBooleanSetting } from "../shared/settings";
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
import { createDaemonServer, type DaemonServer } from "./server";
import type { DaemonMetadata, DaemonMode } from "./types";
import {
  startNotifier,
  type NotifierHandle,
  type NotifierOptions,
} from "../wake/notifier";

export { JobManager } from "../jobs/jobs";
export { resolveStateDir } from "../shared/constants";

export interface StartDaemonOptions {
  env?: Record<string, string | undefined>;
  dataDir?: string;
  port?: number;
  mode?: DaemonMode;
  token?: string;
  adapter?: HostAdapter;
  manager?: JobManager;
  monitor?: ContextMonitor;
  uiDir?: string;
  preloadPath?: string | null;
  handoff?: DaemonMetadata | null;
  startedAt?: number;
  /** Test/embedding seam for the terminal-job wake watcher. */
  notifier?: NotifierOptions & { intervalMs?: number };
}

export interface RunningDaemon {
  manager: JobManager;
  monitor: ContextMonitor;
  adapter: HostAdapter;
  server: DaemonServer;
  mode: DaemonMode;
  meta: DaemonMetadata | null;
  close: () => Promise<void>;
}

export type StartDaemonResult =
  | { status: "started"; daemon: RunningDaemon }
  | { status: "already-running"; meta: DaemonMetadata }
  | { status: "handoff-deferred"; daemon: RunningDaemon };

function resolveMode(env: Record<string, string | undefined>): DaemonMode {
  const forced = env[DAEMON_MODE_ENV];
  if (forced === "sidecar" || forced === "standalone") return forced;
  const sidecarPort = String(env.ANTIGRAVITY_SIDECAR_WEB_PORT ?? "").trim();
  return sidecarPort ? "sidecar" : "standalone";
}

function resolvePort(env: Record<string, string | undefined>, mode: DaemonMode): number {
  const raw =
    mode === "sidecar"
      ? String(env.ANTIGRAVITY_SIDECAR_WEB_PORT ?? "").trim()
      : String(env.GEMINIRON_DAEMON_PORT ?? "").trim();
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`invalid daemon port: ${raw}`);
  }
  return parsed;
}

function conversationTitleStates(
  metas: Record<string, unknown>[],
): Map<string, { running: number; failed: number }> {
  const counts = new Map<string, { running: number; failed: number }>();
  for (const meta of metas) {
    const conversationId = String(meta.origin_conversation_id ?? "").trim();
    if (!conversationId) continue;
    const status = String(meta.status ?? "").trim().toLowerCase();
    const bucket = counts.get(conversationId) ?? { running: 0, failed: 0 };
    if (status === "running" || status === "queued" || status === "pending") {
      bucket.running += 1;
    }
    if (
      status === "failed" ||
      status === "timed_out" ||
      status === "interrupted"
    ) {
      bucket.failed += 1;
    }
    counts.set(conversationId, bucket);
  }
  return counts;
}

function startEventBridge(
  manager: JobManager,
  adapter: HostAdapter,
  server: DaemonServer,
): () => void {
  const statuses = new Map<string, string>();
  let seeded = false;
  const titlesEnabled = (): boolean => {
    try {
      return manager.getSettings().sidebar_title_status !== false;
    } catch {
      return true;
    }
  };
  let titlesWereEnabled = titlesEnabled();

  const scan = (): void => {
    let metas;
    try {
      metas = manager.loadAllMetas();
    } catch {
      return;
    }
    const counts = conversationTitleStates(metas);
    for (const meta of metas) {
      const jobId = String(meta.job_id ?? "");
      if (!jobId) continue;
      const status = String(meta.status ?? "").trim().toLowerCase();
      const conversationId = String(meta.origin_conversation_id ?? "").trim();
      if (seeded && statuses.get(jobId) !== status) {
        server.eventBus.publish({
          type: "task",
          conversation_id: conversationId || undefined,
          project_root:
            typeof meta.project_root === "string" ? meta.project_root : undefined,
          data: { job_id: jobId, status, meta },
        });
      }
      statuses.set(jobId, status);
    }
    const enabled = titlesEnabled();
    if (titlesWereEnabled && !enabled) {
      void adapter.clearSidebarTitles?.([...counts.keys()]).catch(() => undefined);
    }
    titlesWereEnabled = enabled;
    for (const [conversationId, bucket] of counts) {
      if (!seeded || !enabled) break;
      void adapter
        .updateSidebarTitle(conversationId, {
          runningCount: bucket.running,
          failedCount: bucket.failed,
          needsAttention: bucket.failed > 0,
        })
        .catch(() => undefined);
    }
    seeded = true;
  };

  scan();
  const scanTimer = setInterval(scan, 1_000);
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
  const mode = options.mode ?? resolveMode(env);
  const port = options.port ?? resolvePort(env, mode);
  const acquired = await acquireSingletonDaemon({
    dataDir,
    mode,
    version: SERVER_VERSION,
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
  const adapter = options.adapter ?? createHostAdapter({ env });
  const manager =
    options.manager ?? new JobManager(ensureStateDir(dataDir), { env });
  const monitor =
    options.monitor ?? new ContextMonitor({ stateDir: manager.stateDir, jobManager: manager });
  manager.setCockpitStateBuilder((cockpitOptions) =>
    buildCockpitState(manager, monitor, cockpitOptions),
  );
  const server = createDaemonServer({
    manager,
    monitor,
    adapter,
    mode,
    token,
    sidecarToken: String(env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? "").trim() || null,
    version: SERVER_VERSION,
    dataDir,
    uiDir: options.uiDir,
    preloadPath: options.preloadPath,
    handoff: deferred ? existingMeta : null,
    startedAt: options.startedAt,
  });

  manager.startRetentionSweeper();
  let stopBridge: (() => void) | null = null;
  let notifier: NotifierHandle | null = null;
  let closed = false;
  let meta: DaemonMetadata | null = null;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    notifier?.stop();
    notifier = null;
    stopBridge?.();
    stopBridge = null;
    await server.stop();
    manager.stopRetentionSweeper();
    try {
      const states = conversationTitleStates(manager.loadAllMetas());
      if (manager.getSettings().sidebar_title_status !== false) {
        for (const [conversationId, bucket] of states) {
          await adapter.updateSidebarTitle(conversationId, {
            runningCount: bucket.running,
            failedCount: bucket.failed,
            needsAttention: bucket.failed > 0,
          });
        }
        await adapter.flushSidebarTitles?.();
      } else {
        await adapter.clearSidebarTitles?.([...states.keys()]);
      }
    } catch {
      // Sidebar decoration is cosmetic; shutdown must still complete.
    }
    await Promise.resolve(adapter.dispose()).catch(() => undefined);
    if (!deferred) {
      removeDaemonMetadata(dataDir, process.pid);
      releaseDaemonLock(dataDir, process.pid);
    }
  };

  try {
    const bound = await server.start(port);
    stopBridge = startEventBridge(manager, adapter, server);
    const notifierDisabled =
      normalizeBooleanSetting(env.GEMINIRON_NOTIFIER_DISABLE) === true;
    if (!deferred && !notifierDisabled) {
      notifier = startNotifier({
        stateDir: dataDir,
        appDataDir: manager.appDataDir,
        daemonDir: path.join(manager.appDataDir, "daemon"),
        presenceDir: path.join(manager.appDataDir, "presence"),
        env,
        pluginRoot: manager.pluginRoot,
        log: (line) => process.stderr.write(`${line}\n`),
        ...options.notifier,
      });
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
    await close();
    throw error;
  }

  return {
    status: deferred ? "handoff-deferred" : "started",
    daemon: { manager, monitor, adapter, server, mode, meta, close },
  };
}

function isEntrypoint(): boolean {
  const entry = path.basename(process.argv[1] ?? "");
  return entry === "daemon.mjs" && fileURLToPath(import.meta.url).endsWith("daemon.mjs");
}

export async function main(): Promise<void> {
  const result = await startDaemon();
  if (result.status === "already-running") {
    process.stderr.write(
      `[geminiron] daemon already running on port ${result.meta.port}\n`,
    );
    return;
  }
  const daemon = result.daemon;
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await daemon.close();
  };
  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });
  const bound = daemon.server.address();
  process.stderr.write(
    `[geminiron] daemon ${daemon.mode} listening on ${bound?.url ?? "127.0.0.1"} ` +
      `(version ${daemonVersion()}, adapter ${daemon.adapter.name})\n`,
  );
}

if (isEntrypoint()) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `[geminiron] daemon failed to start: ${
        error instanceof Error ? error.stack ?? error.message : String(error)
      }\n`,
    );
    process.exitCode = 1;
  });
}
