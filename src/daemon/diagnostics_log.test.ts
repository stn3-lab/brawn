import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { GenericHostAdapter } from "../adapters/generic_adapter";
import type { HubTargetResolution } from "../adapters/agy/ls_hub";
import { safeRealpath } from "../shared/utils";
import { startDaemon } from "./index";
import {
  ensureLogsDir,
  formatDiagnosticsBundle,
  logsDirPath,
  logsOpenCommand,
  openDiagnosticsLog,
  openDirectoryInFileManager,
  readDiagnosticsLogTail,
  scrubDiagnosticLine,
} from "./diagnostics_log";

function tmp(prefix = "brawn-diag-log-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("scrubDiagnosticLine redacts home paths, auth headers, API keys, hex tokens, and URL secrets", () => {
  const hex64 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const authScrubbed = scrubDiagnosticLine(
    "Authorization: Bearer super_secret_jwt_12345",
    { homeDir: "/Users/alice", platform: "darwin" },
  );
  assert.doesNotMatch(authScrubbed, /super_secret_jwt_12345/);
  assert.match(authScrubbed, /Authorization: Bearer <redacted>/);

  const headerScrubbed = scrubDiagnosticLine(
    "x-brawn-token: my-header-token",
    { homeDir: "/Users/alice", platform: "darwin" },
  );
  assert.doesNotMatch(headerScrubbed, /my-header-token/);

  const line = [
    "path=/Users/alice/projects/brawn",
    "bearer=Bearer inline_secret_token_999",
    "openai=sk-proj1234567890abcdef",
    "github=ghp_1234567890abcdef1234",
    "google=AIzaSyD1234567890abcdef",
    `daemon_token=${hex64}`,
    `raw_hex ${hex64}`,
    "url=http://127.0.0.1:4321/?token=abc123&csrf=xyz789&ok=1",
    "conv=aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
    "sha=abc1234",
  ].join(" | ");

  const scrubbed = scrubDiagnosticLine(line, {
    homeDir: "/Users/alice",
    platform: "darwin",
  });

  assert.doesNotMatch(scrubbed, /\/Users\/alice/);
  assert.match(scrubbed, /~\/projects\/brawn/);
  assert.doesNotMatch(scrubbed, /inline_secret_token_999/);
  assert.doesNotMatch(scrubbed, /sk-proj1234567890abcdef/);
  assert.doesNotMatch(scrubbed, /ghp_1234567890abcdef1234/);
  assert.doesNotMatch(scrubbed, /AIzaSyD1234567890abcdef/);
  assert.doesNotMatch(scrubbed, new RegExp(hex64));
  assert.doesNotMatch(scrubbed, /token=abc123/);
  assert.doesNotMatch(scrubbed, /csrf=xyz789/);
  assert.match(scrubbed, /token=<redacted>/);
  assert.match(scrubbed, /csrf=<redacted>/);
  assert.match(scrubbed, /ok=1/);
  // Legitimate hyphenated UUIDs and short git SHAs remain intact.
  assert.match(scrubbed, /aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa/);
  assert.match(scrubbed, /sha=abc1234/);

  // Newlines are collapsed so log entries stay single-line.
  assert.equal(
    scrubDiagnosticLine("first\nsecond\r\nthird", { homeDir: "/Users/alice", platform: "darwin" }),
    "first second third",
  );
});

test("scrubDiagnosticLine redacts quoted cookie headers and JSON-embedded auth without breaking JSON", () => {
  const options = { homeDir: "/Users/alice", platform: "darwin" as const };
  const cookieJson = scrubDiagnosticLine(
    '{"cookie":"session=abc123","set-cookie":"sid=xyz789"}',
    options,
  );
  assert.equal(cookieJson, '{"cookie":"<redacted>","set-cookie":"<redacted>"}');
  assert.doesNotMatch(cookieJson, /abc123|xyz789/);

  const singleQuoted = scrubDiagnosticLine("{'set-cookie': 'sid=xyz789'}", options);
  assert.equal(singleQuoted, "{'set-cookie': '<redacted>'}");

  const quotedExtra = scrubDiagnosticLine(
    '{"x-api-key":"secret-key-123","x-brawn-token":"tok-456"}',
    options,
  );
  assert.equal(
    quotedExtra,
    '{"x-api-key":"<redacted>","x-brawn-token":"<redacted>"}',
  );
  assert.doesNotMatch(quotedExtra, /secret-key-123|tok-456/);

  const plain = scrubDiagnosticLine("Cookie: a=b; Path=/; HttpOnly", options);
  assert.match(plain, /Cookie: <redacted>; Path=\/; HttpOnly/);

  // Embedded headers inside JSON strings stop before the closing quote.
  assert.equal(
    scrubDiagnosticLine('{"error":"Cookie: session=abc123"}', options),
    '{"error":"Cookie: <redacted>"}',
  );
  assert.equal(
    scrubDiagnosticLine('{"error":"X-Brawn-Token: secret123"}', options),
    '{"error":"X-Brawn-Token: <redacted>"}',
  );

  const embedded = scrubDiagnosticLine(
    '2026-12-24T00:00:00Z [job_abnormal_exit] {"stderr_tail":"Authorization: Digest username=\\"u\\", response=\\"xyz\\"","job_id":"j"}',
    options,
  );
  assert.doesNotMatch(embedded, /username|response|xyz/);
  assert.match(embedded, /"stderr_tail":"Authorization: Digest <redacted>","job_id":"j"/);
  const parsed = JSON.parse(embedded.slice(embedded.indexOf("{")));
  assert.equal(parsed.job_id, "j");
  assert.equal(parsed.stderr_tail, "Authorization: Digest <redacted>");

  // A Digest header outside a JSON property string is not captured by the
  // JSON-embedded path; it falls through to the full line-level header scrubber.
  assert.equal(
    scrubDiagnosticLine('level="warn" Authorization: Digest username="u", response="xyz", nonce="n"', options),
    'level="warn" Authorization: Digest <redacted>',
  );
  assert.equal(
    scrubDiagnosticLine('{"msg":"failed"} Authorization: Digest username="u", response="xyz"', options),
    '{"msg":"failed"} Authorization: Digest <redacted>',
  );
});

test("openDiagnosticsLog rotates daemon.log to daemon.old.log at threshold and enforces private perms", () => {
  const dir = tmp();
  try {
    const logger = openDiagnosticsLog({
      stateDir: dir,
      pid: 11111,
      version: "0.2.3",
      mode: "standalone",
      maxBytes: 220,
      isPidAlive: () => false,
    });
    logger.log("daemon", "first-line-" + "x".repeat(80));
    logger.log("daemon", "second-line-" + "y".repeat(80));
    logger.log("daemon", "third-line-" + "z".repeat(80));

    const logFile = path.join(logsDirPath(dir), "daemon.log");
    const oldFile = path.join(logsDirPath(dir), "daemon.old.log");
    assert.equal(fs.existsSync(logFile), true);
    assert.equal(fs.existsSync(oldFile), true);

    const activeContent = fs.readFileSync(logFile, "utf8");
    const oldContent = fs.readFileSync(oldFile, "utf8");
    assert.match(activeContent, /third-line-/);
    assert.match(oldContent, /first-line-|second-line-/);

    if (process.platform !== "win32") {
      const dirMode = fs.statSync(logsDirPath(dir)).mode & 0o777;
      const logMode = fs.statSync(logFile).mode & 0o777;
      const oldMode = fs.statSync(oldFile).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(logMode, 0o600);
      assert.equal(oldMode, 0o600);
    }

    logger.close("test");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("openDiagnosticsLog detects dead-PID run markers, keeps live ones, and removes own marker on close", () => {
  const dir = tmp();
  try {
    const logsDir = ensureLogsDir(dir);
    const deadMarker = path.join(logsDir, "daemon.424242.run");
    const liveMarker = path.join(logsDir, "daemon.515151.run");
    fs.writeFileSync(
      deadMarker,
      `${JSON.stringify({
        pid: 424242,
        started_at: "2026-12-17T10:00:00.000Z",
        version: "0.2.2",
        mode: "standalone",
      })}\n`,
      { mode: 0o600 },
    );
    fs.writeFileSync(
      liveMarker,
      `${JSON.stringify({
        pid: 515151,
        started_at: "2026-12-17T11:00:00.000Z",
        version: "0.2.3",
        mode: "sidecar",
      })}\n`,
      { mode: 0o600 },
    );

    const logger = openDiagnosticsLog({
      stateDir: dir,
      pid: 90001,
      version: "0.2.3",
      mode: "standalone",
      isPidAlive: (candidate) => candidate === 515151,
    });

    assert.equal(logger.abnormalExits.length, 1);
    assert.equal(logger.abnormalExits[0]?.pid, 424242);
    assert.equal(logger.abnormalExits[0]?.version, "0.2.2");
    assert.equal(fs.existsSync(deadMarker), false);
    assert.equal(fs.existsSync(liveMarker), true);

    const ownMarker = path.join(logsDir, "daemon.90001.run");
    assert.equal(fs.existsSync(ownMarker), true);

    const tailBeforeClose = logger.readTail();
    assert.ok(tailBeforeClose.some((line) => line.includes("[abnormal_exit]") && line.includes("pid=424242")));

    logger.close("shutdown");
    assert.equal(fs.existsSync(ownMarker), false);
    const tailAfterClose = readDiagnosticsLogTail(dir);
    assert.ok(tailAfterClose.some((line) => line.includes("[daemon] stop pid=90001")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readDiagnosticsLogTail enforces line and byte bounds and scrubs raw lines on read", () => {
  const dir = tmp();
  try {
    const logsDir = ensureLogsDir(dir);
    const logFile = path.join(logsDir, "daemon.log");
    const lines: string[] = [];
    for (let i = 0; i < 120; i += 1) {
      lines.push(
        `2026-12-17T12:00:00.000Z [test] line-${i} secret=sk-secretkey1234567890 /Users/alice/work`,
      );
    }
    fs.writeFileSync(logFile, `${lines.join("\n")}\n`, { mode: 0o600 });

    const tail = readDiagnosticsLogTail(dir, {
      maxLines: 80,
      maxBytes: 16 * 1024,
      homeDir: "/Users/alice",
      platform: "darwin",
    });
    assert.equal(tail.length, 80);
    assert.match(tail[0]!, /line-40/);
    assert.match(tail.at(-1)!, /line-119/);
    for (const entry of tail) {
      assert.doesNotMatch(entry, /sk-secretkey1234567890/);
      assert.doesNotMatch(entry, /\/Users\/alice/);
    }

    const byteCapped = readDiagnosticsLogTail(dir, {
      maxLines: 80,
      maxBytes: 400,
      homeDir: "/Users/alice",
      platform: "darwin",
    });
    assert.ok(byteCapped.length > 0 && byteCapped.length < 20);
    assert.ok(Buffer.byteLength(byteCapped.join("\n"), "utf8") <= 400);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("logsOpenCommand and openDirectoryInFileManager pick platform openers safely", () => {
  assert.deepEqual(logsOpenCommand("/tmp/logs", "darwin"), {
    command: "open",
    args: ["/tmp/logs"],
  });
  assert.deepEqual(logsOpenCommand("C:\\state\\logs", "win32"), {
    command: "explorer",
    args: ["C:\\state\\logs"],
  });
  assert.deepEqual(logsOpenCommand("/tmp/logs", "linux"), {
    command: "xdg-open",
    args: ["/tmp/logs"],
  });

  const spawned: Array<{ command: string; args: readonly string[]; shell: unknown }> = [];
  const ok = openDirectoryInFileManager(
    "/tmp/brawn-logs",
    "darwin",
    ((command: string, args: readonly string[], options: Record<string, unknown>) => {
      spawned.push({ command, args, shell: options.shell });
      return {
        on: () => undefined,
        unref: () => undefined,
      };
    }) as unknown as typeof import("node:child_process").spawn,
  );
  assert.equal(ok, true);
  assert.deepEqual(spawned, [
    { command: "open", args: ["/tmp/brawn-logs"], shell: false },
  ]);
});

test("formatDiagnosticsBundle combines doctor, abnormal exits, and scrubbed tail", () => {
  const bundle = formatDiagnosticsBundle({
    doctor: null,
    buildInfo: {
      version: "0.2.3",
      git_sha: "abc1234",
      built_at: "2026-12-17T00:00:00.000Z",
      build_id: "b-1",
    },
    abnormalExits: [
      {
        pid: 777,
        started_at: "2026-12-17T01:00:00.000Z",
        version: "0.2.3",
        mode: "standalone",
      },
    ],
    tailLines: [
      "2026-12-17T02:00:00.000Z [wake] http://127.0.0.1:4321/?token=secret123&csrf=abc",
    ],
    homeDir: "/Users/alice",
    platform: "darwin",
  });
  assert.match(bundle, /## Brawn Environment Diagnostics/);
  assert.match(bundle, /### Abnormal Exits/);
  assert.match(bundle, /pid=777/);
  assert.match(bundle, /### Recent Daemon Logs/);
  assert.doesNotMatch(bundle, /secret123/);
  assert.doesNotMatch(bundle, /csrf=abc/);
  assert.match(bundle, /token=<redacted>&csrf=<redacted>/);
});

test("Daemon serves GET /api/diagnostics, POST /api/actions/open-logs, logs wake + probe, and does not leak global listeners", async () => {
  const dir = tmp();
  const openedDirs: string[] = [];
  const wakeLogs: string[] = [];
  const uncaughtBefore = process.listenerCount("uncaughtException");
  const rejectionBefore = process.listenerCount("unhandledRejection");

  try {
    // Seed a stale dead-PID marker before daemon start so abnormal_exits is populated.
    const seededLogsDir = ensureLogsDir(dir);
    fs.writeFileSync(
      path.join(seededLogsDir, "daemon.888888.run"),
      `${JSON.stringify({
        pid: 888888,
        started_at: "2026-12-17T09:00:00.000Z",
        version: "0.2.1",
        mode: "standalone",
      })}\n`,
      { mode: 0o600 },
    );

    const hub = {
      httpPort: 43123,
      csrfToken: "test-csrf",
      pid: 4242,
      httpsPort: null,
      lsVersion: "test",
      hubFile: null,
      projectId: null,
      workspace: null,
    };
    const resolution: HubTargetResolution = {
      hub,
      hubs: [hub],
      target: hub,
      reason: "single_live",
      ownerPid: null,
      lockedByLiveHub: false,
      liveHubCount: 1,
      detail: null,
    };

    const started = await startDaemon({
      dataDir: dir,
      mode: "standalone",
      port: 0,
      token: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
      env: { PATH: "" },
      adapter: new GenericHostAdapter(),
      diagnosticsLog: {
        isPidAlive: () => false,
      },
      openLogsDir: (target) => {
        openedDirs.push(target);
        return true;
      },
      notifier: {
        intervalMs: 20,
        idleGraceSec: 0,
        verifyDelivery: false,
        resolveTarget: () => resolution,
        deliver: async () => ({
          ok: false,
          detail: "auth failed with Bearer sk-leaktest1234567890",
        }),
        log: (line) => wakeLogs.push(line),
      },
    });
    assert.equal(started.status, "started");
    if (started.status !== "started") return;
    const daemon = started.daemon;
    const token = daemon.server.token;
    const base = daemon.server.address()!.url;

    try {
      // startDaemon must never leak global process exception listeners.
      assert.equal(process.listenerCount("uncaughtException"), uncaughtBefore);
      assert.equal(process.listenerCount("unhandledRejection"), rejectionBefore);

      // Unauthenticated request to /api/diagnostics is rejected.
      const unauth = await fetch(`${base}/api/diagnostics`);
      assert.equal(unauth.status, 401);

      // Trigger capability probe logging via POST /api/actions/probe-executors.
      const probeRes = await fetch(`${base}/api/actions/probe-executors`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ force_refresh: true }),
      });
      assert.equal(probeRes.status, 200);

      // Trigger a notifier failure line to confirm wake callback logs to daemon.log + original logger.
      const now = Math.floor(Date.now() / 1000);
      daemon.manager.saveMeta({
        job_id: "wake-diag-1",
        executor: "codex",
        role: "implementer",
        status: "completed",
        exit_code: 0,
        task_title: "Wake diag",
        effective_cwd: dir,
        project_root: dir,
        origin_conversation_id: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb",
        created_at: now - 10,
        finished_at: now - 5,
      });
      const deadline = Date.now() + 2_000;
      while (wakeLogs.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(wakeLogs.length > 0, "expected notifier log callback to be preserved");

      // Inject an un-scrubbed secret directly into daemon.log to verify /api/diagnostics scrubs on read too.
      fs.appendFileSync(
        daemon.diagnosticsLog.logPath,
        `2026-12-17T12:00:00.000Z [raw] leaked=ghp_1234567890abcdef1234 token=${token}\n`,
      );

      // GET /api/diagnostics returns scrubbed bundle + log_dir + abnormal_exits.
      const diagRes = await fetch(`${base}/api/diagnostics`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(diagRes.status, 200);
      const diag = (await diagRes.json()) as {
        ok: boolean;
        text: string;
        log_dir: string;
        abnormal_exits: Array<{ pid: number }>;
      };
      const expectedLogsDir = logsDirPath(safeRealpath(dir));
      assert.equal(diag.ok, true);
      assert.equal(diag.log_dir, expectedLogsDir);
      assert.equal(diag.abnormal_exits.length, 1);
      assert.equal(diag.abnormal_exits[0]?.pid, 888888);
      assert.match(diag.text, /## Brawn Environment Diagnostics/);
      assert.match(diag.text, /### Abnormal Exits/);
      assert.match(diag.text, /pid=888888/);
      assert.match(diag.text, /\[daemon\] start/);
      assert.match(diag.text, /\[capabilities\]/);
      assert.match(diag.text, /\[wake\]/);
      assert.doesNotMatch(diag.text, /sk-leaktest1234567890/);
      assert.doesNotMatch(diag.text, /ghp_1234567890abcdef1234/);
      assert.doesNotMatch(diag.text, new RegExp(token));

      // Remove logs dir to verify POST /api/actions/open-logs recreates it and ignores user-supplied paths.
      fs.rmSync(expectedLogsDir, { recursive: true, force: true });
      const openRes = await fetch(`${base}/api/actions/open-logs`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "/etc/passwd", log_dir: "/tmp/evil" }),
      });
      assert.equal(openRes.status, 200);
      const openPayload = (await openRes.json()) as {
        ok: boolean;
        opened: boolean;
        log_dir: string;
      };
      assert.equal(openPayload.ok, true);
      assert.equal(openPayload.opened, true);
      assert.equal(openPayload.log_dir, expectedLogsDir);
      assert.equal(fs.existsSync(expectedLogsDir), true);
      assert.deepEqual(openedDirs, [expectedLogsDir]);
    } finally {
      await daemon.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
