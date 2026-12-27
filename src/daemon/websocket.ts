// In-memory Daemon event bus and WebSocket hub with bounded replay.

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer } from "ws";

import { normalizeConversationId } from "../shared/conversation_id";
import type { PanelPresenceSnapshot } from "../shared/panel_pill";
import type { DaemonEvent, DaemonEventInput } from "./types";

const EVENT_RING_CAPACITY = 200;
export const EVENT_HEARTBEAT_MS = 15_000;
export const EVENT_MAX_CLIENTS = 200;
export const DEFAULT_HTTP_PRESENCE_TTL_MS = 60_000;
const UNBOUND_PRESENCE_KEY = "__unbound__";
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_CLIENT_BUFFERED_BYTES = MAX_PAYLOAD_BYTES * 4;
const SHUTDOWN_GRACE_MS = 25;

export interface DaemonEventFilter {
  conversationId?: string | null;
  projectRoot?: string | null;
  conversation_id?: string | null;
  project_root?: string | null;
}

interface ClientState {
  filter: DaemonEventFilter;
  alive: boolean;
  lastSeenAt: number;
}

interface DaemonEventBusOptions {
  capacity?: number;
  heartbeatMs?: number;
  maxClients?: number;
  httpPresenceTtlMs?: number;
  onPresenceChange?: (snapshot: PanelPresenceSnapshot) => void;
}

function optional(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizedFilter(filter: DaemonEventFilter): DaemonEventFilter {
  return {
    conversationId: optional(filter.conversationId ?? filter.conversation_id),
    projectRoot: optional(filter.projectRoot ?? filter.project_root),
  };
}

function eventMatchesFilter(
  event: DaemonEvent,
  filter: DaemonEventFilter,
): boolean {
  const conversation = optional(filter.conversationId ?? filter.conversation_id);
  if (conversation && event.conversation_id && event.conversation_id !== conversation) {
    return false;
  }
  const project = optional(filter.projectRoot ?? filter.project_root);
  if (project && event.project_root && event.project_root !== project) {
    return false;
  }
  return true;
}

function parseLastEventId(value: string | string[] | undefined): number {
  const raw = Array.isArray(value) ? value[0] : value;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

const STATUS_TEXT: Record<number, string> = {
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  426: "Upgrade Required",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

/** Reject a raw HTTP upgrade attempt before the WebSocket handshake completes. */
export function rejectWebSocketUpgrade(
  socket: Duplex,
  status: number,
  error: string,
): void {
  if (socket.destroyed) return;
  const body = `${JSON.stringify({ ok: false, error })}\n`;
  const reason = STATUS_TEXT[status] ?? "Error";
  const response =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    "Connection: close\r\n" +
    "Content-Type: application/json; charset=utf-8\r\n" +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    "\r\n" +
    body;
  try {
    socket.write(response, () => socket.destroy());
  } catch {
    socket.destroy();
  }
}

/**
 * Browser upgrades carrying only the session cookie must come from the Daemon
 * page itself. Non-browser clients (and query/header-token clients) may omit
 * `Origin`; an explicit cross-origin browser request is rejected.
 */
export function isAllowedWebSocketOrigin(
  req: IncomingMessage,
  port: number,
): boolean {
  const raw = req.headers.origin;
  const origin = Array.isArray(raw) ? raw[0] : raw;
  if (!origin || !origin.trim()) return true;
  if (!Number.isInteger(port) || port <= 0) return false;
  const normalized = origin.trim().replace(/\/+$/, "");
  return (
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}`
  );
}

export class DaemonEventBus {
  private readonly buffer: DaemonEvent[] = [];
  private readonly clients = new Map<WebSocket, ClientState>();
  private readonly listeners = new Set<(event: DaemonEvent) => void>();
  private readonly httpPollers = new Map<string, number>();
  private readonly wss: WebSocketServer;
  private readonly capacity: number;
  private readonly heartbeatMs: number;
  private readonly maxClients: number;
  private readonly httpPresenceTtlMs: number;
  private onPresenceChange: ((snapshot: PanelPresenceSnapshot) => void) | null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private httpExpiryTimer: NodeJS.Timeout | null = null;
  private lastEmittedSignature = "";
  private nextId = 1;

  constructor(options: DaemonEventBusOptions = {}) {
    this.capacity = Math.max(1, Math.trunc(options.capacity ?? EVENT_RING_CAPACITY));
    this.heartbeatMs = Math.max(1, Math.trunc(options.heartbeatMs ?? EVENT_HEARTBEAT_MS));
    this.maxClients = Math.max(1, Math.trunc(options.maxClients ?? EVENT_MAX_CLIENTS));
    this.httpPresenceTtlMs = Math.max(
      1,
      Math.trunc(options.httpPresenceTtlMs ?? DEFAULT_HTTP_PRESENCE_TTL_MS),
    );
    this.onPresenceChange = options.onPresenceChange ?? null;
    this.wss = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      maxPayload: MAX_PAYLOAD_BYTES,
    });
  }

  /** Register or clear the callback invoked whenever connected UI presence changes. */
  setPresenceListener(
    listener: ((snapshot: PanelPresenceSnapshot) => void) | null,
  ): void {
    this.onPresenceChange = listener;
  }

  /** Record a live HTTP fallback poll (e.g. `GET /api/state/cockpit`) with a short TTL. */
  recordHttpPresence(
    conversationId?: string | null,
    nowMs: number = Date.now(),
  ): void {
    const normalized =
      typeof conversationId === "string"
        ? normalizeConversationId(conversationId)
        : null;
    const key = normalized ?? UNBOUND_PRESENCE_KEY;
    this.pruneExpiredHttpPollers(nowMs);
    this.httpPollers.set(key, nowMs + this.httpPresenceTtlMs);
    this.scheduleHttpExpiryTimer(nowMs);
    this.emitPresenceIfChanged(nowMs);
  }

  /** Current live UI presence snapshot (WebSocket clients + active HTTP fallback pollers). */
  getPresenceSnapshot(nowMs: number = Date.now()): PanelPresenceSnapshot {
    this.pruneExpiredHttpPollers(nowMs);
    const wsBound = new Map<string, number>();
    let wsUnbound = 0;
    for (const state of this.clients.values()) {
      const id = state.filter.conversationId
        ? normalizeConversationId(state.filter.conversationId)
        : null;
      if (id !== null) {
        wsBound.set(id, (wsBound.get(id) ?? 0) + 1);
      } else {
        wsUnbound += 1;
      }
    }

    const clients: Record<string, number> = {};
    let total = 0;
    for (const [id, count] of wsBound) {
      clients[id] = count;
      total += count;
    }
    let unboundTotal = wsUnbound;
    for (const key of this.httpPollers.keys()) {
      if (key === UNBOUND_PRESENCE_KEY) {
        if (unboundTotal === 0) unboundTotal = 1;
      } else if (!(key in clients)) {
        clients[key] = 1;
        total += 1;
      }
    }
    total += unboundTotal;
    return { clients, total_clients: total };
  }

  /** True when at least one cockpit UI client is connected via WS or recent HTTP polling. */
  hasConnectedClients(nowMs: number = Date.now()): boolean {
    return this.getPresenceSnapshot(nowMs).total_clients > 0;
  }

  /** True when at least one live UI client is viewing `conversationId`. */
  isConversationConnected(
    conversationId: string,
    nowMs: number = Date.now(),
  ): boolean {
    const id = normalizeConversationId(conversationId);
    if (id === null) return false;
    return (this.getPresenceSnapshot(nowMs).clients[id] ?? 0) > 0;
  }

  get size(): number {
    return this.buffer.length;
  }

  /** Immutable view of the bounded replay ring. */
  get events(): readonly DaemonEvent[] {
    return this.buffer.slice();
  }

  get subscriberCount(): number {
    return this.clients.size;
  }

  /** Subscribe an in-process listener to published events; returns an unsubscribe callback. */
  subscribe(listener: (event: DaemonEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Publish one event and fan it out to every matching WebSocket client. */
  publish(input: DaemonEventInput): DaemonEvent {
    const event: DaemonEvent = {
      ...input,
      id: this.nextId,
      timestamp: input.timestamp ?? new Date().toISOString(),
    };
    this.nextId += 1;
    this.buffer.push(event);
    if (this.buffer.length > this.capacity) {
      this.buffer.splice(0, this.buffer.length - this.capacity);
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // In-process listeners must never disrupt event publishing.
      }
    }
    for (const [client, state] of [...this.clients]) {
      if (eventMatchesFilter(event, state.filter)) {
        this.sendEvent(client, event);
      }
    }
    return event;
  }

  /**
   * Complete the RFC 6455 handshake and attach the socket to the hub.
   *
   * The caller has already authenticated the upgrade request; this method owns
   * the connection ceiling, the initial `connected` frame, and replay.
   */
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    filter: DaemonEventFilter = {},
    lastEventId = 0,
  ): void {
    if (this.clients.size >= this.maxClients) {
      rejectWebSocketUpgrade(socket, 503, "too many event clients");
      return;
    }
    try {
      this.wss.handleUpgrade(req, socket, head, (client) => {
        this.attach(client, filter, lastEventId);
      });
    } catch {
      socket.destroy();
    }
  }

  /** End every live WebSocket (Daemon shutdown) without leaking sockets. */
  closeAll(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.httpExpiryTimer !== null) {
      clearTimeout(this.httpExpiryTimer);
      this.httpExpiryTimer = null;
    }
    const clients = [...this.clients.keys()];
    this.clients.clear();
    this.listeners.clear();
    this.httpPollers.clear();
    this.emitPresence(Date.now(), true);
    for (const client of clients) {
      try {
        client.close(1001, "daemon shutdown");
      } catch {
        client.terminate();
      }
    }
    if (clients.length === 0) return;
    const timer = setTimeout(() => {
      for (const client of clients) {
        try {
          client.terminate();
        } catch {
          // The socket may already be closed.
        }
      }
    }, SHUTDOWN_GRACE_MS);
    timer.unref?.();
  }

  private attach(
    client: WebSocket,
    filter: DaemonEventFilter,
    lastEventId: number,
  ): void {
    const state: ClientState = {
      filter: normalizedFilter(filter),
      alive: true,
      lastSeenAt: Date.now(),
    };
    this.clients.set(client, state);
    this.ensureHeartbeat();
    this.emitPresence();

    client.on("pong", () => {
      state.alive = true;
      state.lastSeenAt = Date.now();
    });
    client.on("message", (raw) => {
      state.alive = true;
      state.lastSeenAt = Date.now();
      // Respond to lightweight app-level ping probes so browser clients can
      // verify socket liveness immediately after OS sleep/wake.
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8").trim()
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8").trim()
          : Buffer.from(raw).toString("utf8").trim();
      if (text === "ping") {
        this.sendFrame(client, { type: "pong", data: { ok: true } });
        return;
      }
      if (text.startsWith("{")) {
        try {
          const parsed = JSON.parse(text) as { type?: unknown };
          if (parsed && parsed.type === "ping") {
            this.sendFrame(client, { type: "pong", data: { ok: true } });
          }
        } catch {
          // Ignore malformed client frames.
        }
      }
    });
    client.on("error", () => {
      this.detach(client);
      try {
        client.terminate();
      } catch {
        // The peer may already be gone.
      }
    });
    client.on("close", () => {
      this.detach(client);
    });

    this.sendFrame(client, { type: "connected", data: { ok: true } });
    if (lastEventId > 0) {
      for (const event of this.buffer) {
        if (event.id > lastEventId && eventMatchesFilter(event, state.filter)) {
          this.sendEvent(client, event);
        }
      }
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer !== null) return;
    this.heartbeatTimer = setInterval(() => {
      for (const [client, state] of [...this.clients]) {
        if (
          !state.alive ||
          client.readyState !== WebSocket.OPEN ||
          client.bufferedAmount > MAX_CLIENT_BUFFERED_BYTES
        ) {
          this.detach(client);
          try {
            client.terminate();
          } catch {
            // The socket may already be closed.
          }
          continue;
        }
        state.alive = false;
        try {
          client.ping();
        } catch {
          this.detach(client);
          client.terminate();
        }
      }
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  private detach(client: WebSocket): void {
    const existing = this.clients.get(client);
    if (!existing) return;
    this.clients.delete(client);
    // Clear any HTTP fallback entry for the same scope when its last WS socket
    // closes so panel close is reflected immediately instead of waiting for TTL.
    const scopeId = existing.filter.conversationId
      ? normalizeConversationId(existing.filter.conversationId)
      : null;
    const key = scopeId ?? UNBOUND_PRESENCE_KEY;
    let remainingForKey = 0;
    for (const state of this.clients.values()) {
      const otherId = state.filter.conversationId
        ? normalizeConversationId(state.filter.conversationId)
        : null;
      if ((otherId ?? UNBOUND_PRESENCE_KEY) === key) {
        remainingForKey += 1;
      }
    }
    if (remainingForKey === 0) {
      this.httpPollers.delete(key);
      this.scheduleHttpExpiryTimer(Date.now());
    }
    if (this.clients.size === 0 && this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.emitPresence();
  }

  private pruneExpiredHttpPollers(nowMs: number): boolean {
    let removed = false;
    for (const [key, expiresAt] of this.httpPollers) {
      if (expiresAt <= nowMs) {
        this.httpPollers.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  private scheduleHttpExpiryTimer(nowMs: number): void {
    if (this.httpExpiryTimer !== null) {
      clearTimeout(this.httpExpiryTimer);
      this.httpExpiryTimer = null;
    }
    if (this.httpPollers.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const expiresAt of this.httpPollers.values()) {
      if (expiresAt < earliest) earliest = expiresAt;
    }
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(1, Math.trunc(earliest - nowMs));
    this.httpExpiryTimer = setTimeout(() => {
      this.httpExpiryTimer = null;
      const now = Date.now();
      const removed = this.pruneExpiredHttpPollers(now);
      this.scheduleHttpExpiryTimer(now);
      if (removed) {
        this.emitPresenceIfChanged(now);
      }
    }, delayMs);
    this.httpExpiryTimer.unref?.();
  }

  private emitPresence(nowMs: number = Date.now(), force = false): void {
    const snapshot = this.getPresenceSnapshot(nowMs);
    const signature = JSON.stringify(snapshot);
    if (!force && signature === this.lastEmittedSignature) return;
    this.lastEmittedSignature = signature;
    try {
      this.onPresenceChange?.(snapshot);
    } catch {
      // Presence persistence is best-effort and never breaks event delivery.
    }
  }

  private emitPresenceIfChanged(nowMs: number = Date.now()): void {
    this.emitPresence(nowMs, false);
  }

  private sendEvent(client: WebSocket, event: DaemonEvent): void {
    this.sendFrame(client, { id: event.id, type: event.type, data: event.data });
  }

  private sendFrame(
    client: WebSocket,
    frame: { id?: number; type: string; data: unknown },
  ): void {
    if (client.readyState !== WebSocket.OPEN) {
      this.detach(client);
      return;
    }
    try {
      client.send(JSON.stringify(frame));
    } catch {
      this.detach(client);
      try {
        client.terminate();
      } catch {
        // The socket may already be closed.
      }
    }
  }
}

/** Read `Last-Event-ID` from an upgrade request or its query string. */
export function upgradeLastEventId(
  req: IncomingMessage,
  url: URL,
): number {
  return (
    parseLastEventId(req.headers["last-event-id"]) ||
    parseLastEventId(url.searchParams.get("last_event_id") ?? undefined)
  );
}
