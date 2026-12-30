// Local HTTP Daemon server bound strictly to 127.0.0.1.

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import type { ContextMonitor } from "../cockpit/context/monitor";
import type { JobManager } from "../jobs/manager";
import type { HostAdapter } from "../adapters/types";
import { HostAdapterRegistry } from "../adapters/registry";
import { SERVER_VERSION } from "../shared/constants";
import { writePanelPresence, type PanelPresenceSnapshot } from "../shared/panel_pill";
import { readPendingCompletions } from "../wake/pending_completions";
import type { DaemonMetadata, DaemonMode } from "./types";
import { createDaemonToken } from "./lifecycle";
import {
  DAEMON_TOKEN_HEADER,
  headerValue,
  isLoopbackAddress,
  readSessionCookie,
  SIDECAR_TOKEN_HEADER,
  tokenMatches,
} from "./auth";
import {
  DaemonEventBus,
  EVENT_MAX_CLIENTS,
  isAllowedWebSocketOrigin,
  rejectWebSocketUpgrade,
  upgradeLastEventId,
} from "./websocket";
import {
  DEFAULT_PROXY_TIMEOUT_MS,
  handleDaemonRequest,
  reconciledActiveJobs,
  sendJson,
  type CockpitStateBuilder,
  type DaemonServerDeps,
  type DaemonUpdaterHooks,
  type McpReadyInfo,
  type McpReadyResult,
} from "./routes";
import type { NativeLauncher } from "./native_open";
import type { DiagnosticsLogger, LogsDirOpener } from "./diagnostics_log";
import {
  browserOpenSuppressed,
  daemonPanelUrl,
  openBrowser,
} from "./browser";

export const DAEMON_BIND_HOST = "127.0.0.1";
/** Bound idle HTTP/1.1 keep-alive, header, and full-request lifetimes so
 *  half-open sockets left behind by macOS sleep/wake cannot linger. */
export const DAEMON_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const DAEMON_HEADERS_TIMEOUT_MS = 10_000;
export const DAEMON_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_DRAIN_POLL_MS = 500;
export const DEFAULT_DRAIN_IDLE_SETTLE_MS = 1_500;
export const DEFAULT_DRAIN_MAX_WAKE_WAIT_MS = 20_000;

export interface CreateDaemonServerDeps {
  manager: JobManager;
  monitor: ContextMonitor;
  adapter: HostAdapter;
  registry?: HostAdapterRegistry;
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
  onMcpReady?: (info: McpReadyInfo) => McpReadyResult | void;
  startedAt?: number;
  proxyTimeoutMs?: number;
  /** Wake-safe self-drain poll cadence in milliseconds (default 500). */
  drainPollMs?: number;
  /** Continuous idle settle window before self-drain triggers shutdown (default 1500). */
  drainIdleSettleMs?: number;
  /** Max time to wait for un-held pending wake completions after jobs finish (default 20000). */
  drainMaxWakeWaitMs?: number;
  /** Deterministic test seam; replaces the platform browser opener. */
  openBrowser?: (url: string) => void;
  /** Deterministic test seam for `POST /api/tasks/:id/open-native`. */
  nativeOpenLauncher?: NativeLauncher;
  /** Deterministic test seam for update checks, self-upgrade, and migration. */
  updater?: DaemonUpdaterHooks;
  /** Local-only black-box diagnostics logger for the running daemon. */
  diagnosticsLog?: DiagnosticsLogger;
  /** Deterministic test seam for `POST /api/actions/open-logs`. */
  openLogsDir?: LogsDirOpener;
}

export interface DaemonAddress {
  host: string;
  port: number;
  url: string;
}

/** Bound the per-process conversation dedupe set (FIFO eviction). */
export const OPENED_PANELS_MAX = 500;

export interface PanelOpenerOptions {
  mode: DaemonMode;
  token: string;
  /** Resolved lazily so an unstarted server never consumes a slot. */
  address: () => DaemonAddress | null;
  /** Deterministic test seam; replaces the platform browser opener. */
  openBrowser?: (url: string) => void;
}

/**
 * Build the standalone-cockpit opener.
 *
 * Preconditions (mode, listening address, available opener) are checked before
 * the conversation is remembered, so an early miss can never permanently
 * consume that conversation's one slot.
 */
export function createPanelOpener(
  options: PanelOpenerOptions,
): (conversationId: string) => void {
  const opened = new Set<string>();
  return (conversationId: string): void => {
    if (options.mode !== "standalone") return;
    const current = options.address();
    if (current === null) return;
    const opener =
      options.openBrowser ?? (browserOpenSuppressed() ? null : openBrowser);
    if (opener === null) return;
    const id = conversationId.trim() || "__session__";
    if (opened.has(id)) return;
    if (opened.size >= OPENED_PANELS_MAX) {
      const oldest = opened.values().next().value;
      if (oldest !== undefined) opened.delete(oldest);
    }
    opened.add(id);
    try {
      opener(daemonPanelUrl(current.port, options.token));
    } catch {
      // Opening a browser is best-effort and never fails a dispatch.
    }
  };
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

interface UpgradeDecision {
  ok: boolean;
  status?: number;
  error?: string;
}

/**
 * WebSocket upgrades accept a valid explicit token (query or header) or the
 * HttpOnly session cookie. Cookie-only upgrades additionally require a
 * same-origin `Origin` so another loopback port cannot open a CSWSH channel.
 */
function authorizeUpgrade(
  req: http.IncomingMessage,
  url: URL,
  token: string,
  sidecarToken: string | null,
): UpgradeDecision {
  const expected = [token, sidecarToken ?? ""];
  const queryToken = url.searchParams.get("token") ?? "";
  const authorization = headerValue(req.headers, "authorization");
  const bearer = /^bearer\s+/i.test(authorization)
    ? authorization.replace(/^bearer\s+/i, "").trim()
    : "";
  const explicit = [
    queryToken,
    bearer,
    headerValue(req.headers, DAEMON_TOKEN_HEADER),
    headerValue(req.headers, SIDECAR_TOKEN_HEADER),
  ];
  if (explicit.some((candidate) => expected.some((value) => tokenMatches(candidate, value)))) {
    return { ok: true };
  }

  const cookieToken = readSessionCookie(req);
  if (!expected.some((value) => tokenMatches(cookieToken, value))) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  const localPort = req.socket.localPort ?? 0;
  if (!isAllowedWebSocketOrigin(req, localPort)) {
    return { ok: false, status: 403, error: "cross-origin WebSocket upgrade rejected" };
  }
  return { ok: true };
}

function writeUpgradeResponse(
  socket: Duplex,
  response: http.IncomingMessage,
): void {
  const lines = [`HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? "Bad Gateway"}`];
  for (let index = 0; index < response.rawHeaders.length; index += 2) {
    lines.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`);
  }
  if (socket.destroyed) return;
  try {
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  } catch {
    socket.destroy();
  }
}

const MAX_HANDOFF_RESPONSE_BYTES = 1024 * 1024;
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
]);

/**
 * Relay a decoded non-101 HTTP response with clean framing.
 *
 * The upstream body has already been de-chunked by Node's HTTP client, so
 * copying `Transfer-Encoding: chunked` would corrupt the client response.
 */
function writeRelayResponse(
  socket: Duplex,
  statusCode: number,
  statusMessage: string,
  headers: http.IncomingHttpHeaders,
  body: Buffer,
): void {
  if (socket.destroyed) return;
  const lines = [`HTTP/1.1 ${statusCode} ${statusMessage || "Error"}`];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
    for (const entry of Array.isArray(value) ? value : [value]) {
      lines.push(`${name}: ${entry}`);
    }
  }
  lines.push(`Content-Length: ${body.length}`, "Connection: close");
  try {
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    socket.end(body);
  } catch {
    socket.destroy();
  }
}

/** Forward a browser WebSocket upgrade to the live handoff daemon. */
function proxyWebSocketUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handoff: DaemonMetadata,
  timeoutMs: number,
): void {
  const headers: http.OutgoingHttpHeaders = {
    ...req.headers,
    host: `127.0.0.1:${handoff.port}`,
    authorization: `Bearer ${handoff.token}`,
  };
  delete headers["x-brawn-token"];
  let settled = false;
  let timer: NodeJS.Timeout | null = null;
  let upstream: http.ClientRequest | null = null;
  let upstreamSocket: Duplex | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const destroyAll = (): void => {
    settled = true;
    clearTimer();
    upstreamSocket?.destroy();
    upstream?.destroy();
    socket.destroy();
  };
  // Attach before the upstream request so an ECONNRESET/abort on the raw
  // upgraded socket can never surface as an unhandled `'error'` event.
  socket.on("error", destroyAll);
  socket.on("close", () => {
    clearTimer();
    if (upstreamSocket !== null) upstreamSocket.destroy();
    else if (!settled) upstream?.destroy();
  });

  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    upstream?.destroy();
    rejectWebSocketUpgrade(socket, 504, "handoff daemon did not open the WebSocket in time");
  }, Math.max(1, timeoutMs));
  timer.unref?.();

  upstream = http.request({
    host: "127.0.0.1",
    port: handoff.port,
    path: req.url ?? "/",
    method: req.method,
    headers,
  });
  const request = upstream;

  const fail = (status: number, message: string): void => {
    if (settled) return;
    settled = true;
    clearTimer();
    request.destroy();
    rejectWebSocketUpgrade(socket, status, message);
  };

  request.on("upgrade", (response, upstreamPeer, upstreamHead) => {
    if (settled) {
      upstreamPeer.destroy();
      return;
    }
    settled = true;
    clearTimer();
    upstreamSocket = upstreamPeer;
    writeUpgradeResponse(socket, response);
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) upstreamPeer.write(head);
    const destroyBoth = (): void => {
      upstreamPeer.destroy();
      socket.destroy();
    };
    upstreamPeer.on("error", destroyBoth);
    upstreamPeer.on("close", () => socket.destroy());
    socket.on("close", () => upstreamPeer.destroy());
    upstreamPeer.pipe(socket);
    socket.pipe(upstreamPeer);
  });
  request.on("response", (response) => {
    if (settled) {
      response.resume();
      return;
    }
    settled = true;
    clearTimer();
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const finish = (status: number, message: string, body: Buffer): void => {
      if (done) return;
      done = true;
      writeRelayResponse(socket, status, message, response.headers, body);
    };
    response.on("data", (chunk: Buffer | string) => {
      if (done) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_HANDOFF_RESPONSE_BYTES) {
        response.destroy();
        finish(502, "Bad Gateway", Buffer.from(
          `${JSON.stringify({ ok: false, error: "handoff response is too large" })}\n`,
        ));
        return;
      }
      chunks.push(buffer);
    });
    response.on("end", () => {
      finish(
        response.statusCode ?? 502,
        response.statusMessage ?? "Bad Gateway",
        Buffer.concat(chunks),
      );
    });
    response.on("error", () => {
      if (done) return;
      finish(502, "Bad Gateway", Buffer.from(
        `${JSON.stringify({ ok: false, error: "handoff response failed" })}\n`,
      ));
    });
  });
  request.on("error", () => fail(502, "handoff daemon is unreachable"));
  request.end();
}

/** Build the Daemon HTTP server without starting it. */
export function createDaemonServer(
  deps: CreateDaemonServerDeps,
): DaemonServer {
  const eventBus = deps.eventBus ?? new DaemonEventBus();
  const presenceStateDir = deps.manager?.stateDir || deps.dataDir || "";
  const persistPresence = (snapshot: PanelPresenceSnapshot): void => {
    if (!presenceStateDir || deps.handoff) return;
    writePanelPresence(presenceStateDir, snapshot);
  };
  if (presenceStateDir && !deps.handoff) {
    eventBus.setPresenceListener(persistPresence);
  }
  const token = deps.token ?? createDaemonToken();
  const sidecarToken = deps.sidecarToken ?? null;
  const startedAt = deps.startedAt ?? Date.now();
  const drainPollMs = Math.max(10, deps.drainPollMs ?? DEFAULT_DRAIN_POLL_MS);
  const drainIdleSettleMs = Math.max(0, deps.drainIdleSettleMs ?? DEFAULT_DRAIN_IDLE_SETTLE_MS);
  const drainMaxWakeWaitMs = Math.max(0, deps.drainMaxWakeWaitMs ?? DEFAULT_DRAIN_MAX_WAKE_WAIT_MS);
  let stopping: Promise<void> | null = null;
  let started = false;
  let draining = false;
  let drainTimer: NodeJS.Timeout | null = null;
  let noActiveSince: number | null = null;
  let idleSince: number | null = null;
  const proxiedUpgrades = new Set<Duplex>();
  // At most one synthetic browser open per conversation for this Daemon process.
  const openPanelOnce = createPanelOpener({
    mode: deps.mode,
    token,
    address,
    openBrowser: deps.openBrowser,
  });

  function clearDrainTimer(): void {
    if (drainTimer !== null) {
      clearInterval(drainTimer);
      drainTimer = null;
    }
  }

  function hasUnheldPendingCompletions(): boolean {
    const stateDir = deps.manager?.stateDir;
    if (!stateDir) return false;
    try {
      return readPendingCompletions(stateDir).some(
        (item) => item.confirmed_at === null && item.hold_manual !== true,
      );
    } catch {
      return false;
    }
  }

  function pollIdleDrain(): void {
    if (!draining || stopping !== null) {
      clearDrainTimer();
      return;
    }
    const now = Date.now();
    if (reconciledActiveJobs(deps.manager).length > 0) {
      noActiveSince = null;
      idleSince = null;
      return;
    }
    if (noActiveSince === null) {
      noActiveSince = now;
    }
    if (hasUnheldPendingCompletions() && now - noActiveSince < drainMaxWakeWaitMs) {
      idleSince = null;
      return;
    }
    if (idleSince === null) {
      idleSince = now;
    }
    if (now - idleSince < drainIdleSettleMs) {
      return;
    }
    // Re-check synchronously right before firing shutdown so a newly dispatched job is never killed.
    if (reconciledActiveJobs(deps.manager).length > 0) {
      noActiveSince = null;
      idleSince = null;
      return;
    }
    clearDrainTimer();
    deps.diagnosticsLog?.log("daemon", "idle_drain_shutdown");
    routeDeps.onShutdown?.();
  }

  function requestIdleDrain(): void {
    if (stopping !== null) return;
    if (draining && drainTimer !== null) return;
    draining = true;
    noActiveSince = null;
    idleSince = null;
    deps.diagnosticsLog?.log("daemon", "idle_drain_armed");
    drainTimer = setInterval(pollIdleDrain, drainPollMs);
    drainTimer.unref?.();
  }

  const routeDeps: DaemonServerDeps = {
    manager: deps.manager,
    monitor: deps.monitor,
    adapter: deps.adapter,
    registry: deps.registry ?? new HostAdapterRegistry(deps.adapter),
    mode: deps.mode,
    token,
    sidecarToken,
    version: deps.version ?? SERVER_VERSION,
    dataDir: deps.dataDir,
    uiDir: deps.uiDir,
    preloadPath: deps.preloadPath,
    handoff: deps.handoff ?? null,
    eventBus,
    cockpitStateBuilder: deps.cockpitStateBuilder,
    startedAt,
    proxyTimeoutMs: deps.proxyTimeoutMs,
    openBrowser: deps.openBrowser,
    openPanelOnce,
    nativeOpenLauncher: deps.nativeOpenLauncher,
    updater: deps.updater,
    diagnosticsLog: deps.diagnosticsLog,
    openLogsDir: deps.openLogsDir,
    onMcpReady: deps.onMcpReady,
    requestIdleDrain,
    isDraining: () => draining,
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
  server.keepAliveTimeout = DAEMON_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = DAEMON_HEADERS_TIMEOUT_MS;
  server.requestTimeout = DAEMON_REQUEST_TIMEOUT_MS;

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.socket.remoteAddress && !isLoopbackAddress(req.socket.remoteAddress)) {
      rejectWebSocketUpgrade(socket, 403, "loopback clients only");
      return;
    }
    if (url.pathname !== "/api/events") {
      rejectWebSocketUpgrade(socket, 404, "not found");
      return;
    }
    const decision = authorizeUpgrade(req, url, token, sidecarToken);
    if (!decision.ok) {
      rejectWebSocketUpgrade(socket, decision.status ?? 401, decision.error ?? "unauthorized");
      return;
    }
    if (deps.handoff) {
      if (eventBus.subscriberCount + proxiedUpgrades.size >= EVENT_MAX_CLIENTS) {
        rejectWebSocketUpgrade(socket, 503, "too many event clients");
        return;
      }
      proxiedUpgrades.add(socket);
      const release = (): void => {
        proxiedUpgrades.delete(socket);
      };
      socket.once("close", release);
      socket.once("error", release);
      proxyWebSocketUpgrade(
        req,
        socket,
        head,
        deps.handoff,
        Math.max(1, deps.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS),
      );
      return;
    }
    eventBus.handleUpgrade(
      req,
      socket,
      head,
      {
        conversationId:
          url.searchParams.get("conversation_id") ??
          url.searchParams.get("conversationId"),
        projectRoot:
          url.searchParams.get("project_root") ??
          url.searchParams.get("projectRoot"),
      },
      upgradeLastEventId(req, url),
    );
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
    persistPresence(eventBus.getPresenceSnapshot());
    const current = address();
    if (!current) throw new Error("daemon failed to resolve its listening address");
    return current;
  }

  function stop(): Promise<void> {
    if (stopping !== null) return stopping;
    clearDrainTimer();
    stopping = (async () => {
      eventBus.closeAll();
      eventBus.setPresenceListener(null);
      for (const upgrade of proxiedUpgrades) {
        try {
          upgrade.destroy();
        } catch {
          // The peer may already be gone.
        }
      }
      proxiedUpgrades.clear();
      if (!server.listening) return;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
        server.closeIdleConnections?.();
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
