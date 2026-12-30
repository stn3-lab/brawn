import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  captureOriginLs,
  conversationServiceUrl,
  inspectPresenceLock,
  listHubs,
  refreshHub,
  resolveConversationOwnerHub,
  resolveLsConnection,
  resolveLsIdentity,
  resolveTargetHubsForConversation,
} from "../../src/adapters/agy/ls_hub";
import type { ProbeCommandResult } from "../../src/adapters/agy/platform_discovery";
import { rmWithRetry } from "../../src/shared/utils";

function tmp(prefix = "brawn-hub-"): string {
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

function writeHub(
  daemonDir: string,
  options: {
    pid: number;
    httpPort: number;
    httpsPort?: number;
    version?: string;
    csrf?: string;
    projectId?: string;
    workspace?: string;
  },
): string {
  fs.mkdirSync(daemonDir, { recursive: true });
  const file = path.join(daemonDir, `hub_${options.httpPort}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      pid: options.pid,
      httpPort: options.httpPort,
      httpsPort: options.httpsPort ?? options.httpPort + 1,
      lsVersion: options.version ?? "2.39.0",
      csrfToken: options.csrf ?? `csrf-${options.httpPort}`,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.workspace ? { workspace: options.workspace } : {}),
    }),
    "utf8",
  );
  return file;
}

function presenceLock(dataDir: string, conversationId: string): string {
  const dir = path.join(dataDir, "presence");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${conversationId}.lock`);
  fs.writeFileSync(file, "");
  return file;
}

function missingLsof(): ProbeCommandResult {
  return {
    ok: false,
    status: null,
    stdout: "",
    stderr: "",
    error: "spawn lsof ENOENT",
    code: "ENOENT",
  };
}

function origin(httpPort: number | null, pid: number | null = null) {
  return {
    pid,
    http_port: httpPort,
    https_port: null,
    hub_file: null,
    ls_version: null,
    project_id: null,
    workspace: null,
    captured_at: 1000,
  };
}

test("listHubs skips dead pids and prefers the newest LS version", () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111, version: "2.10.0" });
    writeHub(daemon, { pid: 222, httpPort: 6222, version: "2.39.0" });
    writeHub(daemon, { pid: 333, httpPort: 6333, version: "3.0.0" });
    const hubs = listHubs({
      daemonDir: daemon,
      isPidAlive: (pid) => pid !== 333,
    });
    assert.deepEqual(
      hubs.map((hub) => hub.httpPort),
      [6222, 6111],
    );
    assert.equal(hubs[0].httpPort, 6222);
    assert.equal(inspectPresenceLock("no-such", { agyDataDir: base }).exists, false);
  } finally {
    cleanup(base);
  }
});

test("a live presence-lock owner beats origin_ls and forbids cross-write", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const conversation = "11111111-1111-4111-8111-111111111111";
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111 });
    writeHub(daemon, { pid: 222, httpPort: 6222 });
    presenceLock(base, conversation);
    const resolution = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      originLs: origin(6222, 222),
      isPidAlive: () => true,
      lockOwnerResolver: () => 111,
    });
    assert.equal(resolution.reason, "presence_lock");
    assert.equal(resolution.hub?.httpPort, 6111);
    assert.equal(resolution.hub?.pid, 111);
    assert.equal(resolution.lockedByLiveHub, true);
    assert.notEqual(resolution.hub?.httpPort, 6222);
  } finally {
    cleanup(base);
  }
});

test("a live lock owner without a hub descriptor defers instead of guessing", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const conversation = "22222222-2222-4222-8222-222222222222";
  try {
    writeHub(daemon, { pid: 222, httpPort: 6222 });
    presenceLock(base, conversation);
    const resolution = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      originLs: origin(6222, 222),
      isPidAlive: () => true,
      lockOwnerResolver: () => 999999,
    });
    assert.equal(resolution.hub, null);
    assert.equal(resolution.reason, "owner_hub_missing");
    assert.equal(resolution.lockedByLiveHub, true);
  } finally {
    cleanup(base);
  }
});

test("a stale lock (dead owner) falls back to the job origin hub", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const conversation = "33333333-3333-4333-8333-333333333333";
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111 });
    writeHub(daemon, { pid: 222, httpPort: 6222 });
    presenceLock(base, conversation);
    const resolution = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      originLs: origin(6222, 222),
      isPidAlive: (pid) => pid !== 111,
      lockOwnerResolver: () => 111,
    });
    assert.equal(resolution.reason, "origin_ls");
    assert.equal(resolution.hub?.httpPort, 6222);
    assert.equal(resolution.lockedByLiveHub, false);
  } finally {
    cleanup(base);
  }
});

test("ambiguous multi-hub ownership returns no target", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const conversation = "44444444-4444-4444-8444-444444444444";
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111 });
    writeHub(daemon, { pid: 222, httpPort: 6222 });
    const resolution = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
    });
    assert.equal(resolution.hub, null);
    assert.equal(resolution.reason, "ambiguous");
    assert.equal(resolution.liveHubCount, 2);
  } finally {
    cleanup(base);
  }
});

test("an unambiguous single live hub is used, and workspace matching picks the owner", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const workspace = path.join(base, "project-b");
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111, workspace: "/tmp/project-a" });
    writeHub(daemon, { pid: 222, httpPort: 6222, workspace });
    const single = await resolveTargetHubsForConversation("no-lock", {
      daemonDir: daemon,
      agyDataDir: base,
      isPidAlive: (pid) => pid === 111,
      lockOwnerResolver: () => null,
    });
    assert.equal(single.reason, "single_live");
    assert.equal(single.hub?.httpPort, 6111);

    const byWorkspace = await resolveTargetHubsForConversation("no-lock", {
      daemonDir: daemon,
      agyDataDir: base,
      workspace,
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
    });
    assert.equal(byWorkspace.reason, "workspace");
    assert.equal(byWorkspace.hub?.httpPort, 6222);
  } finally {
    cleanup(base);
  }
});

test("origin_ls capture records identity but never a CSRF token", () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  try {
    const file = writeHub(daemon, {
      pid: process.pid,
      httpPort: 6555,
      csrf: "super-secret-csrf",
      workspace: "/tmp/project",
    });
    const captured = captureOriginLs({
      daemonDir: daemon,
      agyDataDir: base,
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:6555" },
      projectRoot: "/tmp/project",
      now: () => 1234,
    });
    assert.ok(captured);
    assert.equal(captured?.http_port, 6555);
    assert.equal(captured?.pid, process.pid);
    assert.equal(captured?.captured_at, 1234);
    const serialized = JSON.stringify(captured);
    assert.ok(!serialized.includes("super-secret-csrf"));
    assert.ok(!serialized.includes("csrfToken"));
    assert.ok(serialized.includes("hub_6555.json"));

    // Refresh re-reads the descriptor: a rotated token is picked up, stale
    // in-memory values are never reused.
    fs.writeFileSync(file, JSON.stringify({
      pid: process.pid,
      httpPort: 6555,
      csrfToken: "rotated-csrf",
      lsVersion: "2.39.0",
    }));
    const refreshed = refreshHub({
      httpPort: 6555,
      csrfToken: "super-secret-csrf",
      pid: process.pid,
      httpsPort: null,
      lsVersion: null,
      hubFile: file,
      projectId: null,
      workspace: null,
    });
    assert.equal(refreshed?.csrfToken, "rotated-csrf");
  } finally {
    cleanup(base);
  }
});

test("a stale origin pid never falls back to a reused port", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111 });
    writeHub(daemon, { pid: 222, httpPort: 6222 });
    const resolution = await resolveTargetHubsForConversation("conv", {
      daemonDir: daemon,
      agyDataDir: base,
      // The original pid is dead; port 6222 now belongs to a different window.
      originLs: origin(6222, 999),
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
    });
    assert.equal(resolution.hub, null);
    assert.equal(resolution.reason, "ambiguous");
  } finally {
    cleanup(base);
  }
});

test("presence lock captures every holder pid", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const conversation = "55555555-5555-4555-8555-555555555555";
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111 });
    writeHub(daemon, { pid: 222, httpPort: 6222 });
    presenceLock(base, conversation);
    const oneLive = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      isPidAlive: (pid) => pid === 111,
      lockOwnerPidsResolver: () => ({ ok: true, pids: [111, 999] }),
    });
    assert.equal(oneLive.reason, "presence_lock");
    assert.equal(oneLive.hub?.httpPort, 6111);

    const split = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      isPidAlive: () => true,
      lockOwnerPidsResolver: () => ({ ok: true, pids: [111, 222] }),
    });
    assert.equal(split.hub, null);
    assert.equal(split.reason, "ambiguous");
    assert.equal(split.lockedByLiveHub, true);
  } finally {
    cleanup(base);
  }
});

test("an indeterminate presence lock always fails closed", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const conversation = "66666666-6666-4666-8666-666666666666";
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111 });
    writeHub(daemon, { pid: 222, httpPort: 6222 });
    presenceLock(base, conversation);
    const resolution = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      originLs: origin(6222, 222),
      isPidAlive: () => true,
      lockOwnerPidsResolver: () => ({ ok: false, pids: [], error: "lsof timed out" }),
    });
    assert.equal(resolution.hub, null);
    assert.equal(resolution.reason, "owner_unknown");
    assert.match(String(resolution.detail), /lsof timed out/);

    // Even one visible hub is not proof of ownership: defer.
    const single = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      liveHubs: [{ httpPort: 6111, csrfToken: "x", pid: 111 }],
      isPidAlive: () => true,
      lockOwnerPidsResolver: () => ({ ok: false, pids: [], error: "lsof missing" }),
    });
    assert.equal(single.hub, null);
    assert.equal(single.reason, "owner_unknown");
    const owner = resolveConversationOwnerHub(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      liveHubs: [{ httpPort: 6111, csrfToken: "x", pid: 111 }],
      isPidAlive: () => true,
      lockOwnerPidsResolver: () => ({ ok: false, pids: [], error: "lsof missing" }),
    });
    assert.equal(owner.hub, null);
    assert.equal(owner.defer, true);
    assert.equal(owner.lockedByLiveHub, false);
  } finally {
    cleanup(base);
  }
});

test("an unheld lock falls through while an absent lock is reported explicitly", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const conversation = "77777777-7777-4777-8777-777777777777";
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111 });
    writeHub(daemon, { pid: 222, httpPort: 6222 });
    const absent = inspectPresenceLock(conversation, { agyDataDir: base });
    assert.equal(absent.state, "absent");
    presenceLock(base, conversation);
    const unheld = inspectPresenceLock(conversation, {
      agyDataDir: base,
      lockOwnerPidsResolver: () => ({ ok: true, pids: [] }),
    });
    assert.equal(unheld.state, "unheld");
    const resolution = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      originLs: origin(6222, 222),
      isPidAlive: () => true,
      lockOwnerPidsResolver: () => ({ ok: true, pids: [] }),
    });
    assert.equal(resolution.reason, "origin_ls");
    assert.equal(resolution.hub?.httpPort, 6222);
  } finally {
    cleanup(base);
  }
});

test("identity and origin never pick another hub when ownership defers", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const conversation = "88888888-8888-4888-8888-888888888888";
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111 });
    writeHub(daemon, { pid: 222, httpPort: 6222 });
    presenceLock(base, conversation);
    const options = {
      daemonDir: daemon,
      agyDataDir: base,
      conversationId: conversation,
      isPidAlive: () => true,
      // Live holder pid with no corresponding hub descriptor -> defer.
      lockOwnerPidsResolver: () => ({ ok: true, pids: [999] }),
      ppid: 999,
      env: {},
    } as const;
    const owner = resolveConversationOwnerHub(conversation, options as any);
    assert.equal(owner.defer, true);
    const identity = resolveLsIdentity(options as any);
    assert.equal(identity.httpPort, null);
    assert.equal(identity.hubFile, null);
    assert.notEqual(identity.httpPort, 6222);
    assert.equal(captureOriginLs(options as any), null);

    // lsof failure is equally non-authoritative.
    const indeterminate = {
      ...options,
      lockOwnerPidsResolver: () => ({ ok: false, pids: [], error: "lsof failed" }),
    };
    assert.equal(resolveLsIdentity(indeterminate as any).httpPort, null);
    assert.equal(captureOriginLs(indeterminate as any), null);
  } finally {
    cleanup(base);
  }
});

test("hub matching by origin requires a live, matching pid or port", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111 });
    writeHub(daemon, { pid: 222, httpPort: 6222 });
    const resolution = await resolveTargetHubsForConversation("conv", {
      daemonDir: daemon,
      agyDataDir: base,
      originLs: origin(6222, 111),
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
    });
    // pid wins over a conflicting port and still identifies exactly one hub.
    assert.equal(resolution.reason, "origin_ls");
    assert.equal(resolution.hub?.httpPort, 6111);
  } finally {
    cleanup(base);
  }
});

test("ancestor chain matches a wrapper-shimmed LS and never adopts a sole unrelated hub", () => {
  const base = tmp();
  try {
    const hubA = { httpPort: 6111, csrfToken: "x", pid: 111 } as const;
    const hubB = { httpPort: 6222, csrfToken: "y", pid: 222 } as const;
    // MCP server (ppid 500) -> shell shim (333) -> language_server (111).
    const parents: Record<number, number | null> = {
      500: 333,
      333: 111,
      111: 1,
      1: null,
    };
    const parentPidResolver = (pid: number): number | null =>
      parents[pid] ?? null;

    const identity = resolveLsIdentity({
      agyDataDir: base,
      env: {},
      ppid: 500,
      liveHubs: [hubA, hubB],
      isPidAlive: () => true,
      parentPidResolver,
    });
    assert.equal(identity.scopeKey, "ls:111:6111");
    assert.equal(identity.httpPort, 6111);

    // A sole live hub that is not on our ancestor chain is not proof of
    // ownership: stay on the deterministic `pid:<ppid>` scope so hubless
    // windows never collide on a shared `ls:unknown`.
    const unrelated = resolveLsIdentity({
      agyDataDir: base,
      env: {},
      ppid: 500,
      liveHubs: [hubB],
      isPidAlive: () => true,
      parentPidResolver,
    });
    assert.equal(unrelated.httpPort, null);
    assert.equal(unrelated.hubFile, null);
    assert.equal(unrelated.scopeKey, "pid:500");
    assert.notEqual(unrelated.scopeKey, "ls:222:6222");
  } finally {
    cleanup(base);
  }
});

test("an explicit host LS address outranks an unrelated ancestor hub", () => {
  const base = tmp();
  try {
    const unrelatedHub = { httpPort: 6222, csrfToken: "y", pid: 222 } as const;
    const parents: Record<number, number | null> = {
      500: 333,
      333: 222,
      222: 1,
      1: null,
    };
    const options = {
      agyDataDir: base,
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:6555" },
      ppid: 500,
      liveHubs: [unrelatedHub],
      isPidAlive: () => true,
      parentPidResolver: (pid: number) => parents[pid] ?? null,
    };

    const identity = resolveLsIdentity(options as any);
    assert.equal(identity.scopeKey, "ls:500:6555");
    assert.equal(identity.httpPort, 6555);
    assert.equal(identity.pid, 500);

    const captured = captureOriginLs(options as any);
    assert.equal(captured?.http_port, 6555);
    assert.equal(captured?.pid, null);
    assert.equal(captured?.hub_file, null);
  } finally {
    cleanup(base);
  }
});

test("loopback LS addresses normalize to 127.0.0.1", () => {
  assert.equal(
    conversationServiceUrl("localhost:4321", "GetConversation"),
    "http://127.0.0.1:4321/product.v1.ConversationService/GetConversation",
  );
  assert.equal(
    conversationServiceUrl("http://[::1]:4321", "GetConversation"),
    "http://[::1]:4321/product.v1.ConversationService/GetConversation",
  );
  assert.deepEqual(
    resolveLsConnection({
      ANTIGRAVITY_LS_ADDRESS: "http://localhost:4321",
      ANTIGRAVITY_CSRF_TOKEN: "csrf-test",
    }),
    { address: "http://127.0.0.1:4321", token: "csrf-test" },
  );
});


test("a Windows presence lock degrades to advisory instead of blocking wake", () => {
  const base = tmp();
  const conversation = "99999999-aaaa-4aaa-8aaa-999999999999";
  try {
    presenceLock(base, conversation);
    const probe = inspectPresenceLock(conversation, {
      agyDataDir: base,
      platform: "win32",
      commandRunner: missingLsof,
    });
    assert.equal(probe.state, "advisory");
    assert.equal(probe.degraded, true);
    assert.match(String(probe.error), /advisory/);
  } finally {
    cleanup(base);
  }
});

test("an advisory Windows lock defers multi-hub routing but allows one hub", async () => {
  const base = tmp();
  const conversation = "99999999-bbbb-4bbb-8bbb-999999999999";
  const hubs = [
    { httpPort: 6111, csrfToken: "csrf-6111", pid: 111 },
    { httpPort: 6222, csrfToken: "csrf-6222", pid: 222 },
  ];
  try {
    presenceLock(base, conversation);
    const multi = await resolveTargetHubsForConversation(conversation, {
      agyDataDir: base,
      liveHubs: hubs,
      originLs: origin(6222, 222),
      isPidAlive: () => true,
      platform: "win32",
      commandRunner: missingLsof,
    });
    assert.equal(multi.hub, null);
    assert.equal(multi.reason, "owner_unknown");
    assert.equal(multi.lockedByLiveHub, false);
    assert.equal(multi.liveHubCount, 2);
    assert.match(String(multi.detail), /advisory/);

    const owner = resolveConversationOwnerHub(conversation, {
      agyDataDir: base,
      liveHubs: hubs,
      isPidAlive: () => true,
      platform: "win32",
      commandRunner: missingLsof,
    });
    assert.equal(owner.hub, null);
    assert.equal(owner.defer, true);
    assert.equal(owner.ownerState, "advisory");

    const single = await resolveTargetHubsForConversation(conversation, {
      agyDataDir: base,
      liveHubs: [hubs[0]],
      originLs: origin(6222, 222),
      isPidAlive: () => true,
      platform: "win32",
      commandRunner: missingLsof,
    });
    assert.equal(single.hub?.httpPort, 6111);
    assert.equal(single.reason, "single_live");

    const singleOwner = resolveConversationOwnerHub(conversation, {
      agyDataDir: base,
      liveHubs: [hubs[0]],
      isPidAlive: () => true,
      platform: "win32",
      commandRunner: missingLsof,
    });
    assert.equal(singleOwner.defer, false);
    assert.equal(singleOwner.ownerState, "advisory");
  } finally {
    cleanup(base);
  }
});

test("multi-hub host_ls fallback uses explicit env only and never overrides locks or live origin_ls", async () => {
  const base = tmp();
  const daemon = path.join(base, "daemon");
  const conversation = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevPid = process.env.ANTIGRAVITY_LS_PID;
  try {
    writeHub(daemon, { pid: 111, httpPort: 6111, httpsPort: 6112 });
    writeHub(daemon, { pid: 222, httpPort: 6222, httpsPort: 6223 });

    // Ambient process.env must NOT leak when options.env is omitted or empty.
    process.env.ANTIGRAVITY_LS_ADDRESS = "127.0.0.1:6222";
    process.env.ANTIGRAVITY_LS_PID = "222";
    const omittedEnv = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
    });
    assert.equal(omittedEnv.hub, null);
    assert.equal(omittedEnv.reason, "ambiguous");

    const emptyEnv = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      env: {},
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
    });
    assert.equal(emptyEnv.hub, null);
    assert.equal(emptyEnv.reason, "ambiguous");

    // Explicit host env resolves when no live lock exists and origin_ls is dead/absent.
    const byAddress = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      originLs: origin(6999, 999),
      env: { ANTIGRAVITY_LS_ADDRESS: "http://127.0.0.1:6222" },
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
    });
    assert.equal(byAddress.reason, "host_ls");
    assert.equal(byAddress.hub?.httpPort, 6222);

    const byHttpsAddress = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      env: { ANTIGRAVITY_LS_ADDRESS: "https://127.0.0.1:6223" },
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
    });
    assert.equal(byHttpsAddress.reason, "host_ls");
    assert.equal(byHttpsAddress.hub?.httpPort, 6222);

    const byPid = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      env: { ANTIGRAVITY_LS_PID: "111" },
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
    });
    assert.equal(byPid.reason, "host_ls");
    assert.equal(byPid.hub?.httpPort, 6111);

    // Live origin_ls beats host_ls.
    const originWins = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      originLs: origin(6111, 111),
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:6222" },
      isPidAlive: () => true,
      lockOwnerResolver: () => null,
    });
    assert.equal(originWins.reason, "origin_ls");
    assert.equal(originWins.hub?.httpPort, 6111);

    // Live presence lock and indeterminate lock are NEVER overridden by host_ls.
    presenceLock(base, conversation);
    const liveLockWins = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:6222" },
      isPidAlive: () => true,
      lockOwnerResolver: () => 111,
    });
    assert.equal(liveLockWins.reason, "presence_lock");
    assert.equal(liveLockWins.hub?.httpPort, 6111);

    const missingOwnerFailsClosed = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:6222" },
      isPidAlive: () => true,
      lockOwnerResolver: () => 999999,
    });
    assert.equal(missingOwnerFailsClosed.hub, null);
    assert.equal(missingOwnerFailsClosed.reason, "owner_hub_missing");

    const indeterminateFailsClosed = await resolveTargetHubsForConversation(conversation, {
      daemonDir: daemon,
      agyDataDir: base,
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:6222" },
      isPidAlive: () => true,
      lockOwnerPidsResolver: () => ({ ok: false, pids: [], error: "lsof failed" }),
    });
    assert.equal(indeterminateFailsClosed.hub, null);
    assert.equal(indeterminateFailsClosed.reason, "owner_unknown");
  } finally {
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevPid === undefined) delete process.env.ANTIGRAVITY_LS_PID;
    else process.env.ANTIGRAVITY_LS_PID = prevPid;
    cleanup(base);
  }
});
