// In-memory Daemon event bus and WebSocket hub with bounded replay.

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer } from "ws";

import type { DaemonEvent, DaemonEventInput } from "./types";

const EVENT_RING_CAPACITY = 200;
const EVENT_HEARTBEAT_MS = 25_000;
export const EVENT_MAX_CLIENTS = 200;
const MAX_PAYLOAD_BYTES = 64 * 1024;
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
}

interface DaemonEventBusOptions {
  capacity?: number;
  heartbeatMs?: number;
  maxClients?: number;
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
  private readonly wss: WebSocketServer;
  private readonly capacity: number;
  private readonly heartbeatMs: number;
  private readonly maxClients: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private nextId = 1;

  constructor(options: DaemonEventBusOptions = {}) {
    this.capacity = Math.max(1, Math.trunc(options.capacity ?? EVENT_RING_CAPACITY));
    this.heartbeatMs = Math.max(1, Math.trunc(options.heartbeatMs ?? EVENT_HEARTBEAT_MS));
    this.maxClients = Math.max(1, Math.trunc(options.maxClients ?? EVENT_MAX_CLIENTS));
    this.wss = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      maxPayload: MAX_PAYLOAD_BYTES,
    });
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
    const clients = [...this.clients.keys()];
    this.clients.clear();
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
    };
    this.clients.set(client, state);
    this.ensureHeartbeat();

    client.on("pong", () => {
      state.alive = true;
    });
    client.on("message", () => {
      state.alive = true;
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
        if (!state.alive) {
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
    this.clients.delete(client);
    if (this.clients.size === 0 && this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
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
