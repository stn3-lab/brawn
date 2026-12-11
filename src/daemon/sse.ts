// In-memory Daemon event bus with bounded replay and SSE subscriptions.

import type { IncomingMessage, ServerResponse } from "node:http";

import type { DaemonEvent, DaemonEventInput } from "./types";

export const SSE_RING_BUFFER_SIZE = 200;
export const SSE_HEARTBEAT_MS = 20_000;

export interface DaemonEventFilter {
  conversationId?: string | null;
  projectRoot?: string | null;
  conversation_id?: string | null;
  project_root?: string | null;
}

interface Subscription {
  res: ServerResponse;
  filter: DaemonEventFilter;
  timer: NodeJS.Timeout;
  closed: boolean;
}

function optional(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** True when the event is visible to the subscription's filter. */
export function eventMatchesFilter(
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

export class DaemonEventBus {
  private readonly buffer: DaemonEvent[] = [];
  private readonly subscriptions = new Set<Subscription>();
  private nextId = 1;
  private readonly capacity: number;
  private readonly heartbeatMs: number;

  constructor(options: { capacity?: number; heartbeatMs?: number } = {}) {
    this.capacity = Math.max(1, Math.trunc(options.capacity ?? SSE_RING_BUFFER_SIZE));
    this.heartbeatMs = Math.max(1, Math.trunc(options.heartbeatMs ?? SSE_HEARTBEAT_MS));
  }

  get size(): number {
    return this.buffer.length;
  }

  /** Immutable view of the bounded replay ring. */
  get events(): readonly DaemonEvent[] {
    return this.buffer.slice();
  }

  get subscriberCount(): number {
    return this.subscriptions.size;
  }

  /** Publish one event and fan it out to every matching subscription. */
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
    for (const subscription of [...this.subscriptions]) {
      if (eventMatchesFilter(event, subscription.filter)) {
        this.writeEvent(subscription, event);
      }
    }
    return event;
  }

  /** Attach an SSE client, replaying missed events when possible. */
  subscribe(
    req: IncomingMessage,
    res: ServerResponse,
    filter: DaemonEventFilter = {},
  ): void {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    res.write(": connected\n\n");

    const subscription: Subscription = {
      res,
      filter: {
        conversationId: optional(filter.conversationId ?? filter.conversation_id),
        projectRoot: optional(filter.projectRoot ?? filter.project_root),
      },
      timer: setInterval(() => {
        if (subscription.closed) return;
        if (res.writableEnded || res.destroyed) {
          this.unsubscribe(subscription);
          return;
        }
        try {
          res.write(": heartbeat\n\n");
        } catch {
          this.unsubscribe(subscription);
        }
      }, this.heartbeatMs),
      closed: false,
    };
    subscription.timer.unref?.();
    this.subscriptions.add(subscription);

    const lastEventIdHeader =
      req.headers["last-event-id"] ?? req.headers["Last-Event-ID"];
    const lastEventId = Number(Array.isArray(lastEventIdHeader) ? lastEventIdHeader[0] : lastEventIdHeader);
    if (Number.isFinite(lastEventId) && lastEventId > 0) {
      for (const event of this.buffer) {
        if (event.id > lastEventId && eventMatchesFilter(event, subscription.filter)) {
          this.writeEvent(subscription, event);
        }
      }
    }

    const cleanup = (): void => this.unsubscribe(subscription);
    req.on("close", cleanup);
    req.on("aborted", cleanup);
    res.on("close", cleanup);
  }

  /** End every live SSE connection (Daemon shutdown). */
  closeAll(): void {
    for (const subscription of [...this.subscriptions]) {
      subscription.closed = true;
      clearInterval(subscription.timer);
      this.subscriptions.delete(subscription);
      try {
        subscription.res.end();
      } catch {
        // The peer may already have gone away.
      }
    }
  }

  private writeEvent(subscription: Subscription, event: DaemonEvent): void {
    if (subscription.closed) return;
    if (subscription.res.writableEnded || subscription.res.destroyed) {
      this.unsubscribe(subscription);
      return;
    }
    const frame =
      `id: ${event.id}\n` +
      `event: ${event.type}\n` +
      `data: ${JSON.stringify(event)}\n\n`;
    try {
      subscription.res.write(frame);
    } catch {
      this.unsubscribe(subscription);
    }
  }

  private unsubscribe(subscription: Subscription): void {
    if (subscription.closed) return;
    subscription.closed = true;
    clearInterval(subscription.timer);
    this.subscriptions.delete(subscription);
  }
}
