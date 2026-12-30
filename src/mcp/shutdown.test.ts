import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { afterAll, beforeAll, describe, test } from "vitest";

import { writeDaemonMetadata } from "../daemon/lifecycle";
import type { DaemonMetadata } from "../daemon/types";
import { DaemonClient, DaemonUnavailableError, type FetchLike } from "./daemon_client";
import { attachMcpReadyNotifier, createBrawnServer, installShutdownHandlers } from "./server";
import { rmWithRetry } from "../shared/utils";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function fakeMeta(port: number, token = "shutdown-test-token"): DaemonMetadata {
  return {
    pid: process.pid,
    port,
    token,
    mode: "standalone",
    version: "0.2.3-beta",
    started_at: new Date().toISOString(),
    host_adapter: "test",
  };
}

class FakeStdin extends EventEmitter {
  readableEnded = false;
  destroyed = false;
  paused = false;
  unrefed = false;

  pause(): this {
    this.paused = true;
    return this;
  }

  unref(): this {
    this.unrefed = true;
    return this;
  }
}

class FakeProcessEvents extends EventEmitter {
  override on(event: "SIGTERM" | "SIGINT", listener: () => void): this {
    return super.on(event, listener);
  }

  override off(event: "SIGTERM" | "SIGINT", listener: () => void): this {
    return super.off(event, listener);
  }
}

describe("DaemonClient abort and shutdown", () => {
  test("close() immediately aborts an in-flight GET without retrying", async () => {
    let calls = 0;
    let observedSignal: AbortSignal | undefined;
    let resolveFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      resolveFetchStarted = resolve;
    });

    const fetchImpl: FetchLike = (_url, init) => {
      calls += 1;
      observedSignal = init?.signal;
      resolveFetchStarted();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted by shutdown")),
          { once: true },
        );
      });
    };

    const client = new DaemonClient({
      dataDir: "/tmp/brawn-shutdown-abort",
      env: {},
      fetchImpl,
      ensureDaemon: async () => fakeMeta(41001),
    });

    const pending = client.get("/api/tasks");
    await fetchStarted;

    const startedAt = Date.now();
    client.close("test shutdown");
    await assert.rejects(pending, DaemonUnavailableError);
    assert.ok(Date.now() - startedAt < 250, "aborted request must reject promptly");
    assert.equal(observedSignal?.aborted, true);
    assert.equal(calls, 1, "aborted GET must not retry");
    assert.equal(client.closed, true);

    await assert.rejects(client.get("/api/tasks"), DaemonUnavailableError);
    assert.equal(calls, 1, "closed client must not start new requests");
  });

  test("close() aborts a pending ensureDaemon discovery immediately", async () => {
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const client = new DaemonClient({
      dataDir: "/tmp/brawn-shutdown-ensure",
      env: {},
      ensureDaemon: () => {
        resolveStarted();
        return new Promise<DaemonMetadata>(() => {});
      },
    });

    const pending = client.ensure();
    await started;
    const startedAt = Date.now();
    client.close("test shutdown");
    await assert.rejects(pending, DaemonUnavailableError);
    assert.ok(Date.now() - startedAt < 250);
  });
});

describe("installShutdownHandlers", () => {
  test("stdin end, stdin close, SIGTERM, SIGINT, and stdout EPIPE trigger idempotent cleanup", async () => {
    for (const trigger of ["stdin-end", "stdin-close", "SIGTERM", "SIGINT", "stdout-epipe"] as const) {
      const stdin = new FakeStdin();
      const stdout = new EventEmitter();
      const processEvents = new FakeProcessEvents();
      let clientClosed = 0;
      let serverClosed = 0;
      const exits: number[] = [];

      const handle = installShutdownHandlers(
        {
          close: async () => {
            serverClosed += 1;
          },
        },
        {
          close: () => {
            clientClosed += 1;
          },
        },
        {
          stdin,
          stdout,
          processEvents,
          exit: (code) => exits.push(code),
          hardExitMs: 50,
        },
      );

      assert.equal(handle.triggered, false);

      if (trigger === "stdin-end") stdin.emit("end");
      else if (trigger === "stdin-close") stdin.emit("close");
      else if (trigger === "SIGTERM") processEvents.emit("SIGTERM");
      else if (trigger === "SIGINT") processEvents.emit("SIGINT");
      else stdout.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));

      // Duplicate shutdown signals must be ignored once teardown has started.
      stdin.emit("close");
      processEvents.emit("SIGTERM");

      await handle.shutdown("duplicate");

      assert.equal(handle.triggered, true, trigger);
      assert.equal(clientClosed, 1, trigger);
      assert.equal(serverClosed, 1, trigger);
      assert.equal(stdin.paused, true, trigger);
      assert.equal(stdin.unrefed, true, trigger);
      assert.deepEqual(exits, [0], trigger);
      assert.equal(stdin.listenerCount("end"), 0, trigger);
      assert.equal(stdin.listenerCount("close"), 0, trigger);
      assert.equal(stdout.listenerCount("error"), 0, trigger);
      assert.equal(processEvents.listenerCount("SIGTERM"), 0, trigger);
      assert.equal(processEvents.listenerCount("SIGINT"), 0, trigger);
    }
  });

  test("hard-exit safeguard fires when server.close() hangs", async () => {
    const stdin = new FakeStdin();
    const stdout = new EventEmitter();
    const processEvents = new FakeProcessEvents();
    let clientClosed = 0;
    const exits: number[] = [];
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const handle = installShutdownHandlers(
      {
        close: () => new Promise<void>(() => {}),
      },
      {
        close: () => {
          clientClosed += 1;
        },
      },
      {
        stdin,
        stdout,
        processEvents,
        exit: (code) => {
          exits.push(code);
          resolveExit();
        },
        hardExitMs: 25,
      },
    );

    const startedAt = Date.now();
    processEvents.emit("SIGTERM");
    await exited;
    const elapsed = Date.now() - startedAt;

    assert.equal(clientClosed, 1);
    assert.deepEqual(exits, [0]);
    assert.ok(elapsed < 300, `hard-exit safeguard took ${elapsed}ms`);
    handle.dispose();
  });
});

describe("MCP stdio bridge subprocess shutdown", () => {
  let tempRoot = "";
  let bundledServerPath = "";

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-mcp-shutdown-"));
    bundledServerPath = path.join(tempRoot, "server.mjs");

    // Mirror scripts/build.mjs ajv shim so the test works without a prior `npm run build`.
    const ajvShimPlugin = {
      name: "ajv-shim",
      setup(buildApi: {
        onResolve: (
          options: { filter: RegExp },
          cb: (args: { path: string }) => { path: string; namespace: string },
        ) => void;
        onLoad: (
          options: { filter: RegExp; namespace: string },
          cb: (args: { path: string }) => { loader: "js"; contents: string },
        ) => void;
      }) {
        buildApi.onResolve({ filter: /^ajv(-formats)?$/ }, (args) => ({
          path: args.path,
          namespace: "ajv-shim",
        }));
        buildApi.onLoad({ filter: /.*/, namespace: "ajv-shim" }, (args) => ({
          loader: "js",
          contents:
            args.path === "ajv-formats"
              ? "export default function addFormats() {}"
              : `export default class Ajv {
  constructor() {}
  addSchema() { return this; }
  getSchema() { return undefined; }
  compile() { return () => true; }
  errorsText() { return "invalid"; }
}`,
        }));
      },
    };

    await build({
      entryPoints: [path.join(REPO_ROOT, "src", "mcp", "server.ts")],
      outfile: bundledServerPath,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      banner: {
        js:
          'import { createRequire as __brawnCreateRequire } from "node:module";\n' +
          "const require = __brawnCreateRequire(import.meta.url);",
      },
      plugins: [ajvShimPlugin],
      logLevel: "warning",
    });
  });

  afterAll(() => {
    if (tempRoot) {
      rmWithRetry(tempRoot);
    }
  });

  function spawnBridge(stateDir: string): {
    child: ChildProcessWithoutNullStreams;
    send: (msg: Record<string, unknown>) => void;
    nextMessage: (timeoutMs?: number) => Promise<Record<string, unknown>>;
    waitForExit: (timeoutMs?: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  } {
    const child = spawn(process.execPath, [bundledServerPath], {
      env: { ...process.env, PLUGIN_DATA: stateDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<(msg: Record<string, unknown>) => void> = [];
    let buffer = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const idx = buffer.indexOf("\n");
        if (idx === -1) break;
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const waiter = waiters.shift();
        if (waiter) waiter(parsed);
        else queue.push(parsed);
      }
    });

    const send = (msg: Record<string, unknown>): void => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    const nextMessage = (timeoutMs = 5_000): Promise<Record<string, unknown>> => {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.indexOf(onMessage);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`Timed out waiting for MCP response after ${timeoutMs}ms`));
        }, timeoutMs);
        const onMessage = (msg: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(msg);
        };
        waiters.push(onMessage);
      });
    };

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );

    const waitForExit = (timeoutMs = 3_000) =>
      Promise.race([
        exitPromise,
        new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`MCP bridge did not exit within ${timeoutMs}ms`));
          }, timeoutMs);
          exitPromise.finally(() => clearTimeout(timer));
        }),
      ]);

    return { child, send, nextMessage, waitForExit };
  }

  async function initializeBridge(
    send: (msg: Record<string, unknown>) => void,
    nextMessage: () => Promise<Record<string, unknown>>,
  ): Promise<void> {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "shutdown-test", version: "1.0.0" },
      },
    });
    const initResp = await nextMessage();
    assert.equal(initResp.id, 1);
    assert.ok(initResp.result, "initialize must succeed");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  test("serves normal stdio responses and exits promptly on stdin close", async () => {
    const stateDir = fs.mkdtempSync(path.join(tempRoot, "stdin-close-"));
    const { child, send, nextMessage, waitForExit } = spawnBridge(stateDir);
    try {
      await initializeBridge(send, nextMessage);

      // Normal in-flight request completes cleanly while stdin stays open.
      send({ jsonrpc: "2.0", id: 2, method: "ping" });
      const pong = await nextMessage();
      assert.equal(pong.id, 2);
      assert.deepEqual(pong.result, {});

      const startedAt = Date.now();
      child.stdin.end();
      const result = await waitForExit(1_000);
      const elapsed = Date.now() - startedAt;

      assert.equal(result.code, 0);
      assert.equal(result.signal, null);
      assert.ok(elapsed < 500, `bridge took ${elapsed}ms to exit after stdin close`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  test("aborts an in-flight daemon HTTP request and exits promptly on stdin close", async () => {
    const stateDir = fs.mkdtempSync(path.join(tempRoot, "inflight-stdin-"));
    let resolveTasksReceived!: () => void;
    const tasksReceived = new Promise<void>((resolve) => {
      resolveTasksReceived = resolve;
    });
    let resolveTasksClosed!: () => void;
    const tasksClosed = new Promise<void>((resolve) => {
      resolveTasksClosed = resolve;
    });

    const pendingResponses: http.ServerResponse[] = [];
    const daemonServer = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url?.startsWith("/api/tasks")) {
        pendingResponses.push(res);
        req.on("close", () => resolveTasksClosed());
        resolveTasksReceived();
        // Intentionally hang without responding to simulate a slow daemon call.
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => daemonServer.listen(0, "127.0.0.1", resolve));
    const address = daemonServer.address();
    assert.ok(address && typeof address === "object");
    writeDaemonMetadata(stateDir, fakeMeta(address.port));

    const { child, send, nextMessage, waitForExit } = spawnBridge(stateDir);
    try {
      await initializeBridge(send, nextMessage);

      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_tasks", arguments: {} },
      });
      await tasksReceived;

      const startedAt = Date.now();
      child.stdin.end();
      const result = await waitForExit(1_000);
      const elapsed = Date.now() - startedAt;

      assert.equal(result.code, 0);
      assert.equal(result.signal, null);
      assert.ok(elapsed < 500, `bridge with in-flight HTTP took ${elapsed}ms to exit`);
      let tasksClosedTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        tasksClosed,
        new Promise<never>((_resolve, reject) => {
          tasksClosedTimer = setTimeout(
            () => reject(new Error("in-flight daemon HTTP request was not closed")),
            1_000,
          );
          tasksClosedTimer.unref?.();
        }),
      ]).finally(() => {
        if (tasksClosedTimer !== null) clearTimeout(tasksClosedTimer);
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      for (const res of pendingResponses) res.destroy();
      await new Promise<void>((resolve) => daemonServer.close(() => resolve()));
    }
  });

  test("exits promptly with code 0 on SIGTERM", async () => {
    const stateDir = fs.mkdtempSync(path.join(tempRoot, "sigterm-"));
    const { child, send, nextMessage, waitForExit } = spawnBridge(stateDir);
    try {
      await initializeBridge(send, nextMessage);

      const startedAt = Date.now();
      child.kill("SIGTERM");
      const result = await waitForExit(1_000);
      const elapsed = Date.now() - startedAt;

      if (process.platform === "win32") {
        // Windows has no catchable POSIX SIGTERM: child.kill("SIGTERM") calls
        // TerminateProcess and Node reports code=null, signal="SIGTERM".
        assert.ok(
          result.signal === "SIGTERM" || (result.code === 0 && result.signal === null),
          `expected SIGTERM termination or clean exit on win32, got ${JSON.stringify(result)}`,
        );
      } else {
        assert.equal(result.code, 0);
        assert.equal(result.signal, null);
      }
      assert.ok(elapsed < 500, `bridge took ${elapsed}ms to exit after SIGTERM`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  test("signals authenticated POST /api/v1/host/mcp-ready to a running daemon on initialize", async () => {
    const stateDir = fs.mkdtempSync(path.join(tempRoot, "mcp-ready-"));
    let receivedAuth = "";
    let resolveReady!: (body: Record<string, unknown>) => void;
    const readyReceived = new Promise<Record<string, unknown>>((resolve) => {
      resolveReady = resolve;
    });

    const daemonServer = http.createServer((req, res) => {
      if (req.url === "/api/v1/host/mcp-ready" && req.method === "POST") {
        receivedAuth = String(req.headers.authorization ?? "");
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            body = {};
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          resolveReady(body);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => daemonServer.listen(0, "127.0.0.1", resolve));
    const address = daemonServer.address();
    assert.ok(address && typeof address === "object");
    writeDaemonMetadata(stateDir, fakeMeta(address.port, "mcp-ready-subproc-token"));

    const { child, send, nextMessage, waitForExit } = spawnBridge(stateDir);
    try {
      await initializeBridge(send, nextMessage);
      const receivedBody = await Promise.race([
        readyReceived,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("timed out waiting for mcp-ready ping")), 2_000);
        }),
      ]);
      assert.equal(receivedAuth, "Bearer mcp-ready-subproc-token");
      assert.equal(receivedBody.source, "mcp_initialized");
      assert.equal(typeof receivedBody.pid, "number");

      child.stdin.end();
      const result = await waitForExit(1_000);
      assert.equal(result.code, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await new Promise<void>((resolve) => daemonServer.close(() => resolve()));
    }
  });
});

describe("attachMcpReadyNotifier", () => {
  test("fires on oninitialized, falls back after connect, and aborts cleanly on client.close()", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const makeClient = () =>
      new DaemonClient({
        dataDir: "/tmp/brawn-mcp-ready-unit",
        env: {},
        ensureDaemon: async () => fakeMeta(41002, "unit-ready-token"),
        fetchImpl: async (url, init) => {
          calls.push({ url, body: init?.body ? JSON.parse(init.body) : {} });
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true }),
            json: async () => ({ ok: true }),
          };
        },
      });

    // 1) oninitialized triggers once and suppresses fallback.
    const c1 = makeClient();
    const s1 = createBrawnServer(c1);
    const n1 = attachMcpReadyNotifier(s1, c1, { fallbackDelayMs: 30 });
    n1.armFallback();
    s1.server.oninitialized?.();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/api\/v1\/host\/mcp-ready$/);
    assert.equal(calls[0].body.source, "mcp_initialized");
    n1.dispose();

    // 2) Fallback fires if oninitialized never arrives.
    const c2 = makeClient();
    const s2 = createBrawnServer(c2);
    const n2 = attachMcpReadyNotifier(s2, c2, { fallbackDelayMs: 25 });
    n2.armFallback();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.source, "mcp_connected");
    n2.dispose();

    // 3) Closing the client cancels pending fallback before it fires.
    const c3 = makeClient();
    const s3 = createBrawnServer(c3);
    const n3 = attachMcpReadyNotifier(s3, c3, { fallbackDelayMs: 30 });
    n3.armFallback();
    c3.close("shutdown");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(calls.length, 2);
    n3.dispose();
  });
});
