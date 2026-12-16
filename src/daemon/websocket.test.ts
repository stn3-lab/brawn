import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import WebSocket from "ws";

import { DaemonEventBus, upgradeLastEventId } from "./websocket";

interface Tracker {
  ws: WebSocket;
  frames: Array<Record<string, unknown>>;
  next: (
    predicate?: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
}

const resources: Array<{
  bus: DaemonEventBus;
  server: http.Server;
  sockets: Set<WebSocket>;
}> = [];

afterEach(async () => {
  for (const resource of resources.splice(0)) {
    for (const socket of resource.sockets) socket.terminate();
    resource.bus.closeAll();
    resource.server.closeAllConnections?.();
    await new Promise<void>((resolve) => resource.server.close(() => resolve()));
  }
});

async function startHub(
  options: ConstructorParameters<typeof DaemonEventBus>[0] = {},
): Promise<{ bus: DaemonEventBus; url: string; sockets: Set<WebSocket> }> {
  const bus = new DaemonEventBus(options);
  const server = http.createServer((_req, res) => {
    res.writeHead(426, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "WebSocket upgrade required" }));
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    bus.handleUpgrade(
      req,
      socket,
      head,
      {
        conversationId: url.searchParams.get("conversation_id"),
        projectRoot: url.searchParams.get("project_root"),
      },
      upgradeLastEventId(req, url),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const sockets = new Set<WebSocket>();
  resources.push({ bus, server, sockets });
  return { bus, url: `ws://127.0.0.1:${address.port}`, sockets };
}

function track(ws: WebSocket): Tracker {
  const frames: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    predicate: (frame: Record<string, unknown>) => boolean;
    resolve: (frame: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  let cursor = 0;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
    frames.push(frame);
    for (let index = 0; index < waiters.length; index += 1) {
      const waiter = waiters[index];
      if (!waiter.predicate(frame)) continue;
      waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      cursor = frames.length;
      waiter.resolve(frame);
      break;
    }
  });
  const next = (
    predicate: (frame: Record<string, unknown>) => boolean = () => true,
    timeoutMs = 2_000,
  ): Promise<Record<string, unknown>> => {
    for (let index = cursor; index < frames.length; index += 1) {
      if (!predicate(frames[index])) continue;
      cursor = index + 1;
      return Promise.resolve(frames[index]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((entry) => entry.resolve === resolve);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`timed out waiting for a WebSocket frame; saw ${JSON.stringify(frames)}`));
      }, timeoutMs);
      timer.unref?.();
      waiters.push({ predicate, resolve, reject, timer });
    });
  };
  return { ws, frames, next, closed };
}

async function connect(
  url: string,
  sockets: Set<WebSocket>,
  options: WebSocket.ClientOptions = {},
): Promise<Tracker> {
  const ws = new WebSocket(url, options);
  sockets.add(ws);
  const tracked = track(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return tracked;
}

test("sends connected and broadcasts only matching JSON event frames", async () => {
  const hub = await startHub();
  const first = await connect(`${hub.url}/?conversation_id=c-1`, hub.sockets);
  const second = await connect(`${hub.url}/?conversation_id=c-2`, hub.sockets);

  assert.deepEqual(await first.next((frame) => frame.type === "connected"), {
    type: "connected",
    data: { ok: true },
  });

  hub.bus.publish({ type: "snapshot", data: { global: true } });
  hub.bus.publish({ type: "task", conversation_id: "c-2", data: { job_id: "other" } });
  hub.bus.publish({ type: "task", conversation_id: "c-1", data: { job_id: "mine" } });

  const task = await first.next((frame) => frame.type === "task");
  assert.equal(typeof task.id, "number");
  assert.deepEqual({ type: task.type, data: task.data }, {
    type: "task",
    data: { job_id: "mine" },
  });
  const other = await second.next((frame) => frame.type === "task");
  assert.deepEqual({ type: other.type, data: other.data }, {
    type: "task",
    data: { job_id: "other" },
  });
  assert.deepEqual(
    first.frames.filter((frame) => frame.type === "task").map((frame) => frame.data),
    [{ job_id: "mine" }],
  );
});

test("replays the bounded ring after the supplied event id", async () => {
  const hub = await startHub({ capacity: 3 });
  for (let index = 0; index < 5; index += 1) {
    hub.bus.publish({ type: "task", data: { index } });
  }
  assert.equal(hub.bus.size, 3);

  const replayed = await connect(`${hub.url}/?last_event_id=3`, hub.sockets);
  await replayed.next((frame) => frame.type === "connected");
  const first = await replayed.next((frame) => frame.type === "task");
  const second = await replayed.next((frame) => frame.type === "task");
  assert.deepEqual([first.id, second.id], [4, 5]);
  assert.deepEqual([first.data, second.data], [{ index: 3 }, { index: 4 }]);
});

test("terminates clients that miss the pong heartbeat", async () => {
  const hub = await startHub({ heartbeatMs: 25 });
  const live = await connect(hub.url, hub.sockets);
  const dead = await connect(hub.url, hub.sockets, { autoPong: false });
  assert.equal(hub.bus.subscriberCount, 2);

  const closed = await Promise.race([
    dead.closed,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error("dead socket was not terminated")), 2_000),
    ),
  ]);
  assert.equal(closed.code, 1006);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (hub.bus.subscriberCount < 2) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(hub.bus.subscriberCount, 1);
  assert.equal(live.ws.readyState, WebSocket.OPEN);
});

test("closeAll ends every live client without hanging", async () => {
  const hub = await startHub();
  const first = await connect(hub.url, hub.sockets);
  const second = await connect(hub.url, hub.sockets);
  const subscribers = (): number => hub.bus.subscriberCount;
  assert.equal(subscribers(), 2);
  hub.bus.closeAll();
  const [closedFirst, closedSecond] = await Promise.all([first.closed, second.closed]);
  assert.equal(closedFirst.code, 1001);
  assert.equal(closedSecond.code, 1001);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (subscribers() === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(subscribers(), 0);
});

test("rejects clients above the configured connection ceiling", async () => {
  const hub = await startHub({ maxClients: 1 });
  const first = await connect(hub.url, hub.sockets);
  assert.equal(hub.bus.subscriberCount, 1);

  const second = new WebSocket(hub.url);
  hub.sockets.add(second);
  const failure = await new Promise<Error>((resolve) => {
    second.once("error", resolve);
  });
  assert.match(failure.message, /503/);
  assert.equal(hub.bus.subscriberCount, 1);
  first.ws.terminate();
});

test("tracks per-conversation WS presence, HTTP fallback TTL, and clears on closeAll", async () => {
  const snapshots: Array<{ clients: Record<string, number>; total_clients: number }> = [];
  const hub = await startHub({
    httpPresenceTtlMs: 60,
    onPresenceChange: (snapshot) => snapshots.push(snapshot),
  });

  const c1 = await connect(`${hub.url}/?conversation_id=conv-1`, hub.sockets);
  const c1b = await connect(`${hub.url}/?conversation_id=conv-1`, hub.sockets);
  const unbound = await connect(hub.url, hub.sockets);

  assert.deepEqual(hub.bus.getPresenceSnapshot(), {
    clients: { "conv-1": 2 },
    total_clients: 3,
  });
  assert.equal(hub.bus.isConversationConnected("conv-1"), true);
  assert.equal(hub.bus.isConversationConnected("conv-2"), false);
  assert.equal(hub.bus.hasConnectedClients(), true);

  // HTTP fallback polling adds conv-2 with a short TTL.
  hub.bus.recordHttpPresence("conv-2");
  assert.deepEqual(hub.bus.getPresenceSnapshot(), {
    clients: { "conv-1": 2, "conv-2": 1 },
    total_clients: 4,
  });
  assert.equal(hub.bus.isConversationConnected("conv-2"), true);

  // HTTP poll on an already WS-connected conversation does not double-count,
  // and closing all WS sockets for conv-1 immediately clears conv-1 presence.
  hub.bus.recordHttpPresence("conv-1");
  assert.equal(hub.bus.getPresenceSnapshot().clients["conv-1"], 2);
  c1.ws.close();
  c1b.ws.close();
  await Promise.all([c1.closed, c1b.closed]);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (!hub.bus.isConversationConnected("conv-1")) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(hub.bus.isConversationConnected("conv-1"), false);

  // HTTP fallback entry expires automatically after TTL.
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (!hub.bus.isConversationConnected("conv-2")) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(hub.bus.isConversationConnected("conv-2"), false);
  assert.deepEqual(hub.bus.getPresenceSnapshot(), {
    clients: {},
    total_clients: 1,
  });

  // closeAll clears remaining WS clients and emits an empty snapshot.
  hub.bus.closeAll();
  await unbound.closed;
  assert.deepEqual(hub.bus.getPresenceSnapshot(), {
    clients: {},
    total_clients: 0,
  });
  assert.equal(hub.bus.hasConnectedClients(), false);
  assert.deepEqual(snapshots[snapshots.length - 1], {
    clients: {},
    total_clients: 0,
  });
});
