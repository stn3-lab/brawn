import { test } from "vitest";
import assert from "node:assert/strict";

import { HttpDaemonClient } from "./httpClient";

interface Call {
  path: string;
  init: RequestInit;
}

function response(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fakeFetch(calls: Call[], payloads: unknown[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = typeof input === "string" ? input : input.toString();
    calls.push({ path, init });
    const payload = payloads.length > 0 ? payloads.shift() : { ok: true };
    return response(payload);
  }) as typeof fetch;
}

test("standalone client bootstraps the cookie and maps REST endpoints", async () => {
  const calls: Call[] = [];
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: fakeFetch(calls, [
      { ok: true },
      { ok: true, dashboard: { jobs: [] } },
      { ok: true },
      { turns: 1 },
    ]),
  });
  await client.connect();
  assert.equal(calls[0]?.path, "/api/auth/session");
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal(calls[0]?.init.credentials, "same-origin");

  await client.state({ conversation_id: "conv-a", scope: "session" });
  assert.equal(
    calls[1]?.path,
    "/api/state/cockpit?conversation_id=conv-a&scope=session",
  );

  await client.taskAction("merge_worktree", "job-1", { cleanup: false });
  assert.equal(calls[2]?.path, "/api/tasks/job-1/merge");

  const stats = await client.stats({ action: "refresh" });
  assert.equal(calls[3]?.path, "/api/stats");
  assert.deepEqual(stats, { stats: { turns: 1 } });
});

test("sidecar client routes fetch through the host bridge and sends messages", async () => {
  const calls: Call[] = [];
  const sent: Array<{ message: string; conversationId: string | null }> = [];
  const client = new HttpDaemonClient({
    sidecar: {
      fetch: fakeFetch(calls, [{ ok: true }, { ok: true }]),
      conversationId: "conv-sidecar",
      agent: {
        sendMessage: (message, conversationId) => {
          sent.push({ message, conversationId: conversationId ?? null });
          return { ok: true };
        },
      },
    },
  });
  await client.connect();
  assert.equal(client.mode, "sidecar");
  assert.equal(client.capabilities.updateModelContext, true);
  assert.equal(client.conversationId, "conv-sidecar");
  const result = await client.sendInstruction("continue");
  assert.deepEqual(result, { delivered: true, copied: false });
  assert.deepEqual(sent, [{ message: "continue", conversationId: "conv-sidecar" }]);
});

test("standalone failures surface the daemon error detail", async () => {
  let call = 0;
  const client = new HttpDaemonClient({
    sidecar: null,
    fetchImpl: (async () => {
      call += 1;
      return call === 1
        ? response({ ok: true })
        : response({ ok: false, error: "task not found" }, 404);
    }) as typeof fetch,
  });
  await client.connect();
  await assert.rejects(
    () => client.taskAction("cancel", "missing"),
    /task not found/,
  );
});
