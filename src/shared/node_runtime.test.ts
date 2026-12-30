import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { PLUGIN_ROOT } from "../../tests/helpers/pluginRoot";
import { runCodexCli } from "../codex_cli/index";
import { DaemonClient } from "../mcp/daemon_client";
import { createBrawnServer } from "../mcp/server";
import {
  MIN_NODE_VERSION,
  NODE_REEXEC_ENV,
  SIMULATE_UNSUPPORTED_NODE_ENV,
  checkNodeSqliteSupport,
  formatUnsupportedNodeMessage,
  isNodeVersionSupported,
  maybeReexecWithCompatibleNode,
  parseNodeVersion,
} from "./node_runtime";
import { rmWithRetry } from "./utils";

describe("node_runtime version & sqlite checks", () => {
  test("parses and compares Node versions against >= 22.13.0", () => {
    assert.deepEqual(parseNodeVersion("v22.13.0"), [22, 13, 0]);
    assert.deepEqual(parseNodeVersion("20.11.0-rc.1"), [20, 11, 0]);
    assert.equal(parseNodeVersion("not-a-version"), null);

    assert.equal(isNodeVersionSupported("v20.11.0"), false);
    assert.equal(isNodeVersionSupported("22.12.9"), false);
    assert.equal(isNodeVersionSupported("22.13.0"), true);
    assert.equal(isNodeVersionSupported("v22.14.1"), true);
    assert.equal(isNodeVersionSupported("23.0.0"), true);
  });

  test("formats actionable unsupported Node message and supports deterministic simulation", () => {
    const msg = formatUnsupportedNodeMessage("/usr/bin/node", "v20.11.0");
    assert.equal(
      msg,
      `Brawn requires Node.js >= ${MIN_NODE_VERSION} (with built-in node:sqlite), ` +
        "but the host launched Node v20.11.0 (/usr/bin/node). " +
        "Upgrade Node.js to 22.13+ (or ensure your >= 22.13 node binary is first on PATH) and reload Brawn.",
    );

    const sim = checkNodeSqliteSupport({
      env: { [SIMULATE_UNSUPPORTED_NODE_ENV]: "v20.11.0" },
      execPath: "/usr/bin/node",
    });
    assert.equal(sim.supported, false);
    assert.equal(sim.reason, "simulated");
    assert.equal(sim.version, "20.11.0");
    assert.equal(sim.message, msg);

    const tooOld = checkNodeSqliteSupport({
      env: {},
      version: "20.11.0",
      execPath: "/usr/bin/node",
    });
    assert.equal(tooOld.supported, false);
    assert.equal(tooOld.reason, "version_too_old");
    assert.equal(tooOld.message, msg);

    const missingSqlite = checkNodeSqliteSupport({
      env: {},
      version: "22.15.0",
      execPath: "/opt/node/bin/node",
      loader: () => null,
    });
    assert.equal(missingSqlite.supported, false);
    assert.equal(missingSqlite.reason, "missing_sqlite");
    assert.match(missingSqlite.message ?? "", /v22\.15\.0.*\/opt\/node\/bin\/node/);

    const ok = checkNodeSqliteSupport({ env: {} });
    assert.equal(ok.supported, true);
    assert.equal(ok.reason, "ok");
    assert.equal(ok.message, null);
  });

  test("maybeReexecWithCompatibleNode is one-hop zero-loop and sets BRAWN_NODE_REEXEC=1", () => {
    // Already re-execed -> never loops.
    const looped = maybeReexecWithCompatibleNode({
      env: { [NODE_REEXEC_ENV]: "1" },
      version: "20.11.0",
      allowInVitest: true,
      candidates: ["/opt/homebrew/bin/node"],
      existsSync: () => true,
      probeVersion: () => "v22.14.0",
    });
    assert.deepEqual(looped, { reexeced: false });

    // Under VITEST without explicit override -> no-op.
    const vitestSkipped = maybeReexecWithCompatibleNode({
      env: { VITEST: "true" },
      version: "20.11.0",
      candidates: ["/opt/homebrew/bin/node"],
      existsSync: () => true,
      probeVersion: () => "v22.14.0",
    });
    assert.deepEqual(vitestSkipped, { reexeced: false });

    // Sync re-exec picks the first >= 22.13 binary and propagates BRAWN_NODE_REEXEC=1.
    let spawnedCmd = "";
    let spawnedEnv: NodeJS.ProcessEnv | undefined;
    const reexeced = maybeReexecWithCompatibleNode({
      mode: "sync",
      env: {},
      version: "20.11.0",
      execPath: "/usr/bin/node",
      argv: ["dist/hook-guard.mjs"],
      allowInVitest: true,
      setExitCode: false,
      candidates: ["/usr/local/bin/node", "/opt/homebrew/bin/node"],
      existsSync: () => true,
      probeVersion: (candidate) =>
        candidate === "/opt/homebrew/bin/node" ? "v22.14.0" : "v20.11.0",
      spawnSyncImpl: ((cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
        spawnedCmd = cmd;
        spawnedEnv = opts.env;
        return { status: 0, signal: null, error: undefined };
      }) as unknown as typeof spawnSync,
    });
    assert.equal(reexeced.reexeced, true);
    assert.equal(reexeced.nodePath, "/opt/homebrew/bin/node");
    assert.equal(reexeced.exitCode, 0);
    assert.equal(spawnedCmd, "/opt/homebrew/bin/node");
    assert.equal(spawnedEnv?.[NODE_REEXEC_ENV], "1");
  });

  test("maybeReexecWithCompatibleNode propagates signal termination and cleans up custom stdin", () => {
    const syncSignals: NodeJS.Signals[] = [];
    const syncRes = maybeReexecWithCompatibleNode({
      mode: "sync",
      env: {},
      version: "20.11.0",
      execPath: "/usr/bin/node",
      argv: ["dist/hook-guard.mjs"],
      allowInVitest: true,
      candidates: ["/opt/homebrew/bin/node"],
      existsSync: () => true,
      probeVersion: () => "v22.14.0",
      killSelf: (sig) => { syncSignals.push(sig); },
      spawnSyncImpl: (() => ({
        status: null,
        signal: "SIGTERM" as NodeJS.Signals,
        error: undefined,
      })) as unknown as typeof spawnSync,
    });
    assert.equal(syncRes.reexeced, true);
    assert.equal(syncRes.signal, "SIGTERM");
    assert.deepEqual(syncSignals, ["SIGTERM"]);

    // Async mode with custom test streams unpipes, pauses, and unrefs stdin, and propagates signal.
    const asyncSignals: NodeJS.Signals[] = [];
    const fakeChild = new EventEmitter() as unknown as {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
      on: EventEmitter["on"];
      emit: EventEmitter["emit"];
    };
    fakeChild.stdin = new PassThrough();
    fakeChild.stdout = new PassThrough();
    fakeChild.stderr = new PassThrough();
    fakeChild.kill = () => true;

    const customStdin = new PassThrough() as PassThrough & {
      pause: () => PassThrough;
      unref: () => void;
    };
    let paused = false;
    let unrefed = false;
    const origPause = customStdin.pause.bind(customStdin);
    customStdin.pause = () => {
      paused = true;
      return origPause();
    };
    customStdin.unref = () => {
      unrefed = true;
    };

    let spawnStdio: unknown;
    const asyncRes = maybeReexecWithCompatibleNode({
      mode: "async",
      env: {},
      version: "20.11.0",
      execPath: "/usr/bin/node",
      argv: ["dist/server.mjs"],
      allowInVitest: true,
      candidates: ["/opt/homebrew/bin/node"],
      existsSync: () => true,
      probeVersion: () => "v22.14.0",
      stdin: customStdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      killSelf: (sig) => { asyncSignals.push(sig); },
      spawnImpl: ((_cmd: string, _args: readonly string[], opts: { stdio?: unknown }) => {
        spawnStdio = opts.stdio;
        return fakeChild;
      }) as unknown as typeof spawn,
    });
    assert.equal(asyncRes.reexeced, true);
    assert.deepEqual(spawnStdio, ["pipe", "pipe", "pipe"]);
    fakeChild.emit("close", null, "SIGINT");
    assert.deepEqual(asyncSignals, ["SIGINT"]);
    assert.equal(paused, true);
    assert.equal(unrefed, true);
  });

  test("async re-exec uses stdio inherit so an open host stdin pipe never hangs wrapper exit", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-reexec-stdin-"));
    try {
      const bundledRuntime = path.join(tmpDir, "node_runtime.mjs");
      await esbuild({
        entryPoints: [path.resolve(import.meta.dirname, "node_runtime.ts")],
        outfile: bundledRuntime,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        logLevel: "silent",
      });

      const wrapperScript = `
        import { maybeReexecWithCompatibleNode } from ${JSON.stringify(pathToFileURL(bundledRuntime).href)};
        const res = maybeReexecWithCompatibleNode({
          mode: "async",
          env: {},
          version: "20.11.0",
          execPath: "/nonexistent/old-node",
          currentExecPath: "/nonexistent/old-node",
          argv: ["-e", "process.stdout.write('child-exited'); process.exit(0);"],
          allowInVitest: true,
          candidates: [process.execPath],
          existsSync: () => true,
          probeVersion: () => "v22.14.0",
        });
        if (!res.reexeced) {
          process.stderr.write("expected reexec");
          process.exit(2);
        }
      `;

      const result = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>(
        (resolve) => {
          // Keep wrapper stdin intentionally OPEN (never call child.stdin.end()).
          const wrapper = spawn(
            process.execPath,
            ["--input-type=module", "-e", wrapperScript],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          let stdout = "";
          let stderr = "";
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            wrapper.kill("SIGKILL");
            resolve({ code: null, stdout, stderr, timedOut: true });
          }, 5_000);
          wrapper.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
          wrapper.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
          wrapper.on("close", (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ code, stdout, stderr, timedOut: false });
          });
        },
      );

      assert.equal(result.timedOut, false, `wrapper hung with open stdin pipe (stderr: ${result.stderr})`);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, "child-exited");
    } finally {
      rmWithRetry(tmpDir);
    }
  });
});

describe("graceful degradation under unsupported Node simulation", () => {
  test("MCP server starts cleanly and every tool returns isError with clear Node diagnosis", async () => {
    const env = { [SIMULATE_UNSUPPORTED_NODE_ENV]: "v20.11.0" };
    let daemonTouched = false;
    const daemonClient = new DaemonClient({
      dataDir: path.join(PLUGIN_ROOT, ".nonexistent-test-dir"),
      env,
      ensureDaemon: async () => {
        daemonTouched = true;
        throw new Error("daemon must not be contacted on unsupported Node");
      },
    });
    const server = createBrawnServer(daemonClient, { env, host: "codex" });
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);

    try {
      const expectedMessage = formatUnsupportedNodeMessage(process.execPath, "20.11.0");
      const listRes = await mcpClient.callTool({ name: "list_tasks", arguments: {} });
      assert.equal(listRes.isError, true);
      assert.deepEqual(listRes.content, [{ type: "text", text: expectedMessage }]);

      const dispatchRes = await mcpClient.callTool({
        name: "dispatch_task",
        arguments: { prompt: "hello", cwd: PLUGIN_ROOT },
      });
      assert.equal(dispatchRes.isError, true);
      assert.deepEqual(dispatchRes.content, [{ type: "text", text: expectedMessage }]);

      const cockpitRes = await mcpClient.callTool({
        name: "open_cockpit",
        arguments: { open_browser: false },
      });
      assert.equal(cockpitRes.isError, true);
      assert.deepEqual(cockpitRes.content, [{ type: "text", text: expectedMessage }]);

      assert.equal(daemonTouched, false);
    } finally {
      await mcpClient.close();
      await server.close();
      daemonClient.close();
    }
  });

  test("codex CLI and daemon exit cleanly with code 1 and no raw stack dump", async () => {
    let stdout = "";
    let stderr = "";
    const code = await runCodexCli(["status"], {
      stdout: (text) => { stdout += text; },
      stderr: (text) => { stderr += text; },
      env: { [SIMULATE_UNSUPPORTED_NODE_ENV]: "v20.11.0" },
    });
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /Brawn requires Node\.js >= 22\.13\.0/);
    assert.match(stderr, /Node v20\.11\.0/);
    assert.doesNotMatch(stderr, /\n\s+at\s+/);

    const daemonBundle = path.join(PLUGIN_ROOT, "dist", "daemon.mjs");
    assert.equal(fs.existsSync(daemonBundle), true, "dist/daemon.mjs must be built before tests");
    const daemonProc = spawnSync(process.execPath, [daemonBundle], {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        [SIMULATE_UNSUPPORTED_NODE_ENV]: "v20.11.0",
      },
    });
    assert.equal(daemonProc.status, 1);
    assert.match(daemonProc.stderr, /Brawn requires Node\.js >= 22\.13\.0/);
    assert.match(daemonProc.stderr, /Node v20\.11\.0/);
    assert.doesNotMatch(daemonProc.stderr, /\n\s+at\s+/);
  });

  test("built dist/*.mjs bundles contain no static ESM import from node:sqlite", () => {
    const distDir = path.join(PLUGIN_ROOT, "dist");
    const bundles = [
      "hook-guard.mjs",
      "server.mjs",
      "daemon.mjs",
      "codex-cli.mjs",
    ];
    const staticSqliteImportRe = /\bimport\b[^;\n]*["']node:sqlite["']/;
    for (const file of bundles) {
      const bundlePath = path.join(distDir, file);
      assert.equal(fs.existsSync(bundlePath), true, `missing built bundle: ${file}`);
      const content = fs.readFileSync(bundlePath, "utf8");
      assert.doesNotMatch(
        content,
        staticSqliteImportRe,
        `${file} must not contain a top-level static ESM import from "node:sqlite"`,
      );
    }

    // Verify dynamic runtime resolution is present in bundles that touch state_db.
    for (const file of ["hook-guard.mjs", "daemon.mjs"]) {
      const content = fs.readFileSync(path.join(distDir, file), "utf8");
      assert.match(
        content,
        /["']node:sqlite["']/,
        `${file} should still load node:sqlite dynamically at runtime`,
      );
    }
  });
});
