import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  createProbeCommandRunner,
  findFileOwnerPids,
  normalizeLoopbackUrl,
  resolveAntigravityAppDataDir,
  resolveAntigravityDaemonDir,
  resolveAntigravityDataDir,
  resolveFileOwnerPids,
  type ProbeCommandResult,
} from "../adapters/agy/platform_discovery";
import { rmWithRetry } from "../shared/utils";

function cmd(partial: Partial<ProbeCommandResult> = {}): ProbeCommandResult {
  return {
    ok: false,
    status: null,
    stdout: "",
    stderr: "",
    error: null,
    code: null,
    ...partial,
  };
}

function tmp(prefix = "brawn-discovery-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      rmWithRetry(dir);
    } catch {
      // ignore
    }
  }
}

test("Antigravity paths resolve per platform without relative home fallbacks", () => {
  assert.equal(
    resolveAntigravityAppDataDir({
      platform: "darwin",
      homedir: "/Users/san",
      env: {},
    }),
    "/Users/san/Library/Application Support/Antigravity",
  );
  assert.equal(
    resolveAntigravityAppDataDir({
      platform: "win32",
      homedir: "C:\\Users\\san",
      env: { APPDATA: "C:\\Users\\san\\AppData\\Roaming" },
    }),
    "C:\\Users\\san\\AppData\\Roaming\\Antigravity",
  );
  assert.equal(
    resolveAntigravityAppDataDir({
      platform: "win32",
      homedir: "C:\\Users\\san",
      env: {},
    }),
    "C:\\Users\\san\\AppData\\Roaming\\Antigravity",
  );
  assert.equal(
    resolveAntigravityAppDataDir({
      platform: "linux",
      homedir: "/home/san",
      env: { XDG_CONFIG_HOME: "/home/san/.config-custom" },
    }),
    "/home/san/.config-custom/Antigravity",
  );
  assert.equal(
    resolveAntigravityAppDataDir({
      platform: "linux",
      homedir: "/home/san",
      env: {},
    }),
    "/home/san/.config/Antigravity",
  );
  assert.equal(
    resolveAntigravityDataDir({ platform: "win32", homedir: "C:\\Users\\san" }),
    "C:\\Users\\san\\.gemini\\antigravity",
  );
  assert.equal(
    resolveAntigravityDaemonDir({ platform: "linux", homedir: "/home/san" }),
    "/home/san/.gemini/antigravity/daemon",
  );
});

test("HTTP localhost normalizes while HTTPS and explicit IPv6 loopback survive", () => {
  assert.equal(
    normalizeLoopbackUrl("http://localhost:1234/product"),
    "http://127.0.0.1:1234/product",
  );
  assert.equal(normalizeLoopbackUrl("https://LOCALHOST"), "https://LOCALHOST");
  assert.equal(
    normalizeLoopbackUrl("https://localhost:1234/product"),
    "https://localhost:1234/product",
  );
  assert.equal(normalizeLoopbackUrl("localhost:5432"), "127.0.0.1:5432");
  assert.equal(normalizeLoopbackUrl("http://[::1]:9000"), "http://[::1]:9000");
  assert.equal(normalizeLoopbackUrl("[::1]:9000"), "[::1]:9000");
  assert.equal(normalizeLoopbackUrl("http://127.0.0.1:1/x"), "http://127.0.0.1:1/x");
  assert.equal(normalizeLoopbackUrl("  localhost:1  "), "127.0.0.1:1");
});

test("probe commands always run with windowsHide enabled", () => {
  const calls: Array<Record<string, unknown>> = [];
  const runner = createProbeCommandRunner((_command, _args, options) => {
    calls.push(options);
    return { status: 0, stdout: "ok", stderr: "" };
  });
  const result = runner("ps", ["-axo", "pid=,command="], { timeoutMs: 250 });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].windowsHide, true);
  assert.equal(calls[0].timeout, 250);
});

test("an unreadable proc fd table keeps lock ownership indeterminate", () => {
  const base = tmp();
  const procRoot = path.join(base, "proc");
  const lockFile = path.join(base, "conversation.lock");
  try {
    fs.mkdirSync(path.join(procRoot, "123"), { recursive: true });
    fs.writeFileSync(lockFile, "");
    const denied = (): string[] => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    };
    assert.equal(
      findFileOwnerPids(lockFile, { procRoot, readFdDir: denied }),
      null,
    );
    const probe = resolveFileOwnerPids(lockFile, {
      platform: "linux",
      procRoot,
      readFdDir: denied,
      commandRunner: () =>
        cmd({ code: "ENOENT", error: "spawn lsof ENOENT" }),
    });
    assert.equal(probe.ok, false);
    assert.equal(probe.degraded, false);

    const readable = resolveFileOwnerPids(lockFile, {
      platform: "linux",
      procRoot,
      readFdDir: () => [],
      commandRunner: () =>
        cmd({ code: "ENOENT", error: "spawn lsof ENOENT" }),
    });
    assert.equal(readable.ok, true);
    assert.deepEqual(readable.pids, []);
  } finally {
    cleanup(base);
  }
});

test("lock owner probing uses lsof and reports a clean empty result", () => {
  const empty = resolveFileOwnerPids("/tmp/example.lock", {
    platform: "darwin",
    commandRunner: () => cmd({ status: 1, stdout: "" }),
  });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.pids, []);

  const owners = resolveFileOwnerPids("/tmp/example.lock", {
    platform: "linux",
    commandRunner: () => cmd({ ok: true, status: 0, stdout: "111\n222\n" }),
  });
  assert.equal(owners.ok, true);
  assert.deepEqual(owners.pids, [111, 222]);

  const unavailable = resolveFileOwnerPids("/tmp/example.lock", {
    platform: "darwin",
    commandRunner: () => cmd({ code: "ENOENT", error: "spawn lsof ENOENT" }),
  });
  assert.equal(unavailable.ok, false);
  assert.match(String(unavailable.error), /lsof/);

  const windows = resolveFileOwnerPids("C:\\tmp\\example.lock", {
    platform: "win32",
    commandRunner: () => cmd({ code: "ENOENT", error: "spawn lsof ENOENT" }),
  });
  assert.equal(windows.ok, true);
  assert.deepEqual(windows.pids, []);
  assert.equal(windows.degraded, true);
});
