// Local HTTP Daemon server bound strictly to 127.0.0.1.

import * as http from "node:http";
import type { AddressInfo } from "node:net";

import type { ContextMonitor } from "../cockpit/context_monitor";
import type { JobManager } from "../jobs/jobs";
import type { HostAdapter } from "../adapters/types";
import { SERVER_VERSION } from "../shared/constants";
import type { DaemonMetadata, DaemonMode } from "./types";
import { createDaemonToken } from "./lifecycle";
import { DaemonEventBus } from "./sse";
import {
  handleDaemonRequest,
  sendJson,
  type CockpitStateBuilder,
  type DaemonServerDeps,
} from "./routes";

export const DAEMON_BIND_HOST = "127.0.0.1";

export interface CreateDaemonServerDeps {
  manager: JobManager;
  monitor: ContextMonitor;
  adapter: HostAdapter;
  mode: DaemonMode;
  port?: number;
  token?: string;
  sidecarToken?: string | null;
  version?: string;
  dataDir?: string;
  uiDir?: string;
  preloadPath?: string | null;
  handoff?: DaemonMetadata | null;
  eventBus?: DaemonEventBus;
  cockpitStateBuilder?: CockpitStateBuilder;
  onShutdown?: () => void;
  startedAt?: number;
  proxyTimeoutMs?: number;
  proxySseTimeoutMs?: number;
}

export interface DaemonAddress {
  host: string;
  port: number;
  url: string;
}

export interface DaemonServer {
  readonly server: http.Server;
  readonly eventBus: DaemonEventBus;
  readonly token: string;
  readonly mode: DaemonMode;
  start(port?: number): Promise<DaemonAddress>;
  stop(): Promise<void>;
  address(): DaemonAddress | null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Build the Daemon HTTP server without starting it. */
export function createDaemonServer(
  deps: CreateDaemonServerDeps,
): DaemonServer {
  const eventBus = deps.eventBus ?? new DaemonEventBus();
  const token = deps.token ?? createDaemonToken();
  const startedAt = deps.startedAt ?? Date.now();
  let stopping: Promise<void> | null = null;
  let started = false;

  const routeDeps: DaemonServerDeps = {
    manager: deps.manager,
    monitor: deps.monitor,
    adapter: deps.adapter,
    mode: deps.mode,
    token,
    sidecarToken: deps.sidecarToken ?? null,
    version: deps.version ?? SERVER_VERSION,
    dataDir: deps.dataDir,
    uiDir: deps.uiDir,
    preloadPath: deps.preloadPath,
    handoff: deps.handoff ?? null,
    eventBus,
    cockpitStateBuilder: deps.cockpitStateBuilder,
    startedAt,
    proxyTimeoutMs: deps.proxyTimeoutMs,
    proxySseTimeoutMs: deps.proxySseTimeoutMs,
    onShutdown: () => {
      void stop().finally(() => deps.onShutdown?.());
    },
  };

  const server = http.createServer((req, res) => {
    void handleDaemonRequest(routeDeps, req, res).catch((error: unknown) => {
      const status =
        typeof (error as { status?: unknown }).status === "number"
          ? Number((error as { status?: number }).status)
          : 500;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(res, status, {
        ok: false,
        error: status === 500 ? "internal daemon error" : describe(error),
      });
    });
  });

  function address(): DaemonAddress | null {
    const info = server.address();
    if (info === null || typeof info === "string") return null;
    const typed = info as AddressInfo;
    return {
      host: typed.address,
      port: typed.port,
      url: `http://${typed.address}:${typed.port}`,
    };
  }

  async function start(port = deps.port ?? 0): Promise<DaemonAddress> {
    if (started) {
      const current = address();
      if (current) return current;
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, DAEMON_BIND_HOST);
    });
    started = true;
    const current = address();
    if (!current) throw new Error("daemon failed to resolve its listening address");
    return current;
  }

  function stop(): Promise<void> {
    if (stopping !== null) return stopping;
    stopping = (async () => {
      eventBus.closeAll();
      if (!server.listening) return;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    })();
    return stopping;
  }

  return {
    server,
    eventBus,
    token,
    mode: deps.mode,
    start,
    stop,
    address,
  };
}
