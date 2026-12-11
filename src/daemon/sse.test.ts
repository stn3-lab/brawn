import { test } from "vitest";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";

import { DaemonEventBus } from "./sse";

class FakeRequest extends EventEmitter {
  headers: Record<string, string> = {};
  url = "/api/events";
  method = "GET";
}

class FakeResponse extends EventEmitter {
  statusCode = 200;
  readonly headers: Record<string, string> = {};
  readonly writes: string[] = [];
  ended = false;
  writableEnded = false;
  destroyed = false;
  flushHeaders(): void {}
  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }
  write(chunk: string): boolean {
    this.writes.push(chunk);
    return true;
  }
  end(): void {
    this.ended = true;
  }
}

function connect(
  bus: DaemonEventBus,
  filter: { conversationId?: string; projectRoot?: string } = {},
  lastEventId?: number,
): { req: FakeRequest; res: FakeResponse; response: ServerResponse } {
  const req = new FakeRequest();
  if (lastEventId !== undefined) req.headers["last-event-id"] = String(lastEventId);
  const res = new FakeResponse();
  bus.subscribe(
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
    filter,
  );
  return { req, res, response: res as unknown as ServerResponse };
}

function publishedEvents(res: FakeResponse): Array<Record<string, unknown>> {
  return res.writes
    .filter((chunk) => chunk.startsWith("id: "))
    .map((chunk) => {
      const line = chunk.split("\n").find((entry) => entry.startsWith("data: "));
      return JSON.parse(String(line).slice("data: ".length)) as Record<string, unknown>;
    });
}

test("writes SSE headers and broadcasts global events", () => {
  const bus = new DaemonEventBus();
  const { res } = connect(bus);
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers["content-type"]), /text\/event-stream/);
  assert.match(String(res.headers["cache-control"]), /no-cache/);

  const event = bus.publish({ type: "task", data: { job_id: "job-1" } });
  assert.equal(event.id, 1);
  assert.equal(typeof event.timestamp, "string");
  const received = publishedEvents(res);
  assert.equal(received.length, 1);
  assert.equal(received[0].type, "task");
  assert.deepEqual(received[0].data, { job_id: "job-1" });
  bus.closeAll();
});

test("filters conversation and project scopes while broadcasting globals", () => {
  const bus = new DaemonEventBus();
  const conversation = connect(bus, { conversationId: "c-1" });
  const project = connect(bus, { projectRoot: "/tmp/p" });

  bus.publish({ type: "task", conversation_id: "c-2", data: { n: 1 } });
  bus.publish({ type: "task", project_root: "/tmp/other", data: { n: 2 } });
  bus.publish({ type: "task", conversation_id: "c-1", data: { n: 3 } });
  bus.publish({ type: "brain", data: { n: 4 } });

  assert.deepEqual(
    publishedEvents(conversation.res).map((event) => (event.data as { n: number }).n),
    [2, 3, 4],
  );
  assert.deepEqual(
    publishedEvents(project.res).map((event) => (event.data as { n: number }).n),
    [1, 3, 4],
  );
  assert.deepEqual(
    publishedEvents(conversation.res).map((event) => event.conversation_id),
    [undefined, "c-1", undefined],
  );
  bus.closeAll();
});

test("replays events after Last-Event-ID and keeps a bounded ring buffer", () => {
  const bus = new DaemonEventBus({ capacity: 3 });
  for (let index = 0; index < 5; index += 1) {
    bus.publish({ type: "task", data: { index } });
  }
  assert.equal(bus.size, 3);
  const { res } = connect(bus, {}, 3);
  assert.deepEqual(
    publishedEvents(res).map((event) => event.id),
    [4, 5],
  );

  const filtered = connect(bus, { conversationId: "c-1" }, 0);
  bus.publish({ type: "task", conversation_id: "c-2", data: { skip: true } });
  bus.publish({ type: "task", conversation_id: "c-1", data: { keep: true } });
  const replayed = publishedEvents(filtered.res);
  assert.equal(replayed.at(-1)?.conversation_id, "c-1");
  bus.closeAll();
});

test("unregisters on request close and closeAll ends remaining clients", () => {
  const bus = new DaemonEventBus();
  const first = connect(bus, { conversationId: "c-1" });
  const second = connect(bus, { conversationId: "c-2" });
  assert.equal(bus.subscriberCount, 2);

  first.req.emit("close");
  assert.equal(bus.subscriberCount, 1);
  const before = first.res.writes.length;
  bus.publish({ type: "task", conversation_id: "c-1", data: {} });
  assert.equal(first.res.writes.length, before);

  bus.closeAll();
  assert.equal(bus.subscriberCount, 0);
  assert.equal(second.res.ended, true);
  bus.publish({ type: "task", data: {} });
  assert.equal(second.res.writes.filter((chunk) => chunk.includes("event: task")).length, 0);
});

test("emits periodic heartbeat comments and stops them on close", async () => {
  const bus = new DaemonEventBus({ heartbeatMs: 10 });
  const { req, res } = connect(bus, { conversationId: "c-1" });
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.ok(res.writes.some((chunk) => chunk.includes(": heartbeat")));
  req.emit("close");
  const count = res.writes.length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(res.writes.length, count);
  bus.closeAll();
});

test("drops subscriptions whose response has already ended or been destroyed", () => {
  const bus = new DaemonEventBus();
  const ended = connect(bus, { conversationId: "c-1" });
  ended.res.writableEnded = true;
  bus.publish({ type: "task", conversation_id: "c-1", data: {} });
  assert.equal(bus.subscriberCount, 0);
  assert.equal(ended.res.writes.some((chunk) => chunk.includes("event: task")), false);

  const destroyed = connect(bus, { conversationId: "c-2" });
  destroyed.res.destroyed = true;
  bus.publish({ type: "task", conversation_id: "c-2", data: {} });
  assert.equal(bus.subscriberCount, 0);
  bus.closeAll();
});
