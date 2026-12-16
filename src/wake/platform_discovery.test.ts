import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  createProbeCommandRunner,
  discoverListeningPortsForPid,
  discoverProcesses,
  findFileOwnerPids,
  listeningPortsByPid,
  normalizeLoopbackUrl,
  parseLsofListeners,
  parseProcNetTcp,
  parseProcSocketInodes,
  parsePsProcesses,
  parseSsListeners,
  parseWindowsNetstat,
  parseWindowsNetstatListeners,
  parseWindowsProcessList,
  parseWindowsProcessListResult,
  procListeningPortsFromInodes,
  readProcProcesses,
  resolveAntigravityAppDataDir,
  resolveAntigravityDaemonDir,
  resolveAntigravityDataDir,
  resolveFileOwnerPids,
  type ProbeCommandResult,
  type ProbeCommandRunner,
} from "../adapters/agy/platform_discovery";

const SS_OUTPUT = `State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      4096         127.0.0.1:12345      0.0.0.0:*    users:(("node",pid=123,fd=22))
LISTEN 0      4096             [::1]:54321         [::]:*    users:(("node",pid=123,fd=23))
LISTEN 0      4096                 *:8080            *:*    users:(("a",pid=111,fd=1),("b",pid=222,fd=2))
ESTAB 0      0          127.0.0.1:12345     127.0.0.1:5555    users:(("node",pid=999,fd=1))`;

const NETSTAT_EN = `Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    127.0.0.1:12345        0.0.0.0:0              LISTENING       1234
  TCP    0.0.0.0:54321          0.0.0.0:0              LISTENING       5678
  TCP    [::1]:12345            [::]:0                 LISTENING       1234
  TCP    [::]:60000             [::]:0                 LISTENING       5678
  UDP    0.0.0.0:500            *:*                                    1234
  TCP    127.0.0.1:50000        127.0.0.1:12345        ESTABLISHED     9999
  TCP    127.0.0.1:50001        127.0.0.1:12345        TIME_WAIT       8888
  TCP    127.0.0.1:50002        127.0.0.1:12345        CLOSE_WAIT      7777`;

const NETSTAT_ZH = `Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    127.0.0.1:12345        0.0.0.0:0              监听            1234
  TCP    [::1]:12345            [::]:0                 监听            1234
  TCP    127.0.0.1:50000        127.0.0.1:12345        已建立          9999`;

const NETSTAT_DE = `Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    127.0.0.1:22345        0.0.0.0:0              ABHÖREN         4321
  TCP    [::]:22345             [::]:0                 ABHÖREN         4321
  TCP    127.0.0.1:50000        127.0.0.1:22345        HERGESTELLT     9876`;

const NETSTAT_IT = `Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    127.0.0.1:32345        0.0.0.0:0              IN ASCOLTO      5555
  TCP    [::1]:32345            [::]:0                 IN ASCOLTO      5555
  TCP    127.0.0.1:50000        127.0.0.1:32345        CONNESSA        6666`;

const PROC_TCP_OUTPUT = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 424242 1 0000000000000000 100 0 0 10 0
   1: 0100007F:0050 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 999999 1 0000000000000000 100 0 0 10 0`;

const PROC_TCP6_OUTPUT = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555555 1 0000000000000000 100 0 0 10 0`;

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
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

test("ss listener parsing handles IPv4, IPv6, multiple pids, and non-listen rows", () => {
  const entries = parseSsListeners(SS_OUTPUT);
  assert.deepEqual(
    entries.map((entry) => `${entry.pid}:${entry.port}:${entry.family}`).sort(),
    ["111:8080:ipv4", "123:12345:ipv4", "123:54321:ipv6", "222:8080:ipv4"],
  );
  assert.equal(entries.some((entry) => entry.port === 5555), false);
});

test("proc net tcp hex ports and socket inodes parse for IPv4 and IPv6", () => {
  assert.deepEqual(parseProcNetTcp(PROC_TCP_OUTPUT, "ipv4"), [
    { port: 8080, inode: "424242", family: "ipv4" },
  ]);
  assert.deepEqual(parseProcNetTcp(PROC_TCP6_OUTPUT, "ipv6"), [
    { port: 8080, inode: "555555", family: "ipv6" },
  ]);

  const inodes = parseProcSocketInodes([
    { fd: 3, target: "socket:[424242]" },
    { fd: 4, target: "socket:[555555]" },
    { fd: 5, target: "pipe:[123]" },
  ]);
  assert.deepEqual([...inodes].sort(), ["424242", "555555"]);

  const procRoot = tmp();
  try {
    fs.mkdirSync(path.join(procRoot, "net"), { recursive: true });
    fs.writeFileSync(path.join(procRoot, "net", "tcp"), PROC_TCP_OUTPUT);
    fs.writeFileSync(path.join(procRoot, "net", "tcp6"), PROC_TCP6_OUTPUT);
    const result = procListeningPortsFromInodes(new Set(["555555"]), { procRoot });
    assert.equal(result.ok, true);
    assert.deepEqual(result.ports, [8080]);
  } finally {
    cleanup(procRoot);
  }
});

test("Windows netstat detects listeners by wildcard foreign address in any locale", () => {
  const all = parseWindowsNetstat(NETSTAT_EN);
  assert.equal(all.length, 7);
  assert.equal(
    all.filter((entry) => entry.foreignAddress !== "0.0.0.0:0" && entry.foreignAddress !== "[::]:0").length,
    3,
  );

  const listeners = parseWindowsNetstatListeners(NETSTAT_EN);
  assert.deepEqual(
    listeners.map((entry) => `${entry.pid}:${entry.port}:${entry.family}`).sort(),
    ["1234:12345:ipv4", "1234:12345:ipv6", "5678:54321:ipv4", "5678:60000:ipv6"],
  );
  assert.deepEqual(listeningPortsByPid(listeners).get(1234), [12345]);
  assert.deepEqual(listeningPortsByPid(listeners).get(5678), [54321, 60000]);

  const chinese = parseWindowsNetstatListeners(NETSTAT_ZH);
  assert.deepEqual(
    chinese.map((entry) => `${entry.pid}:${entry.port}:${entry.family}`).sort(),
    ["1234:12345:ipv4", "1234:12345:ipv6"],
  );
  assert.equal(chinese[0].state, "监听");

  const german = parseWindowsNetstatListeners(NETSTAT_DE);
  assert.deepEqual(
    german.map((entry) => `${entry.pid}:${entry.port}:${entry.family}`).sort(),
    ["4321:22345:ipv4", "4321:22345:ipv6"],
  );
  assert.equal(german[0].state, "ABHÖREN");

  const italian = parseWindowsNetstatListeners(NETSTAT_IT);
  assert.deepEqual(
    italian.map((entry) => `${entry.pid}:${entry.port}:${entry.family}`).sort(),
    ["5555:32345:ipv4", "5555:32345:ipv6"],
  );
  assert.equal(italian[0].state, "IN ASCOLTO");
});

test("PowerShell process JSON accepts a single object or an array with nulls", () => {
  assert.deepEqual(
    parseWindowsProcessList('{"ProcessId":123,"CommandLine":"node app.js"}'),
    [{ pid: 123, command: "node app.js" }],
  );
  assert.deepEqual(
    parseWindowsProcessList(
      '[{"ProcessId":1,"CommandLine":null},{"ProcessId":"2","CommandLine":""},{"ProcessId":0}]',
    ),
    [
      { pid: 1, command: null },
      { pid: 2, command: null },
    ],
  );
  assert.deepEqual(parseWindowsProcessList("\uFEFFnull"), []);
  assert.deepEqual(parseWindowsProcessList("not json"), []);
  assert.deepEqual(
    parseWindowsProcessList('\uFEFF[{"ProcessId":7,"CommandLine":"x"}]'),
    [{ pid: 7, command: "x" }],
  );
  assert.equal(parseWindowsProcessListResult("").ok, true);
  assert.equal(parseWindowsProcessListResult("not json").ok, false);
  assert.equal(parseWindowsProcessListResult('"scalar"').ok, false);
});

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

test("Linux listening ports fall back from missing lsof to ss", () => {
  const commands: string[] = [];
  const runner: ProbeCommandRunner = (command) => {
    commands.push(command);
    if (command === "lsof") {
      return cmd({ code: "ENOENT", error: "spawn lsof ENOENT" });
    }
    if (command === "ss") {
      return cmd({ ok: true, status: 0, stdout: SS_OUTPUT });
    }
    return cmd({ error: `unexpected ${command}` });
  };
  const probe = discoverListeningPortsForPid(123, {
    platform: "linux",
    commandRunner: runner,
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.source, "ss");
  assert.deepEqual(probe.ports, [12345, 54321]);
  assert.deepEqual(commands, ["lsof", "ss"]);
});

test("unattributed ss rows with an unreadable proc fd table are indeterminate", () => {
  const runner: ProbeCommandRunner = (command) => {
    if (command === "lsof") {
      return cmd({ code: "ENOENT", error: "spawn lsof ENOENT" });
    }
    if (command === "ss") {
      return cmd({
        ok: true,
        status: 0,
        stdout: "LISTEN 0 4096 127.0.0.1:12345 0.0.0.0:*\n",
      });
    }
    return cmd({ error: `unexpected ${command}` });
  };
  const probe = discoverListeningPortsForPid(123, {
    platform: "linux",
    commandRunner: runner,
    socketInodesForPid: () => null,
  });
  assert.equal(probe.ok, false);
  assert.match(String(probe.error), /pid attribution/);
});

test("attributed ss rows with no match stay a confirmed empty result", () => {
  const runner: ProbeCommandRunner = (command) => {
    if (command === "lsof") {
      return cmd({ code: "ENOENT", error: "spawn lsof ENOENT" });
    }
    if (command === "ss") {
      return cmd({
        ok: true,
        status: 0,
        stdout:
          'LISTEN 0 4096 127.0.0.1:12345 0.0.0.0:* users:(("node",pid=999,fd=1))\n',
      });
    }
    return cmd({ error: `unexpected ${command}` });
  };
  const probe = discoverListeningPortsForPid(123, {
    platform: "linux",
    commandRunner: runner,
    socketInodesForPid: () => null,
  });
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.ports, []);
});

test("Linux listening ports use /proc inodes when lsof and ss are unavailable", () => {
  const procRoot = tmp();
  try {
    fs.mkdirSync(path.join(procRoot, "net"), { recursive: true });
    fs.writeFileSync(path.join(procRoot, "net", "tcp"), PROC_TCP_OUTPUT);
    const runner: ProbeCommandRunner = (command) =>
      command === "lsof" || command === "ss"
        ? cmd({ code: "ENOENT", error: `spawn ${command} ENOENT` })
        : cmd({ error: `unexpected ${command}` });
    const probe = discoverListeningPortsForPid(123, {
      platform: "linux",
      commandRunner: runner,
      procRoot,
      socketInodesForPid: () => new Set(["424242"]),
    });
    assert.equal(probe.ok, true);
    assert.equal(probe.source, "proc");
    assert.deepEqual(probe.ports, [8080]);
  } finally {
    cleanup(procRoot);
  }
});

test("Windows netstat maps only the requested pid's listening ports", () => {
  const commands: string[][] = [];
  const runner: ProbeCommandRunner = (command, args) => {
    commands.push([command, ...args]);
    if (command === "netstat") {
      return cmd({ ok: true, status: 0, stdout: NETSTAT_EN });
    }
    return cmd({ error: `unexpected ${command}` });
  };
  const probe = discoverListeningPortsForPid(1234, {
    platform: "win32",
    commandRunner: runner,
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.source, "netstat");
  assert.deepEqual(probe.ports, [12345]);
  assert.deepEqual(commands, [["netstat", "-ano"]]);

  const ipv6Only = discoverListeningPortsForPid(5678, {
    platform: "win32",
    commandRunner: runner,
  });
  assert.deepEqual(ipv6Only.ports, [54321, 60000]);
});

test("PowerShell discovery uses a cold-start timeout and rejects malformed JSON", () => {
  const calls: Array<{ command: string; timeoutMs: number | undefined }> = [];
  const malformed: ProbeCommandRunner = (command, _args, options) => {
    calls.push({ command, timeoutMs: options?.timeoutMs });
    return cmd({ ok: true, status: 0, stdout: "not json" });
  };
  const failed = discoverProcesses({ platform: "win32", commandRunner: malformed });
  assert.equal(failed.ok, false);
  assert.match(String(failed.error), /malformed/);
  assert.equal(calls[0].command, "powershell.exe");
  assert.equal(calls[0].timeoutMs, 5000);

  const valid = discoverProcesses({
    platform: "win32",
    commandRunner: () =>
      cmd({ ok: true, status: 0, stdout: '{"ProcessId":77,"CommandLine":"node"}' }),
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.processes, [{ pid: 77, command: "node" }]);
});

test("process discovery reads /proc first and falls back to ps", () => {
  const procRoot = tmp();
  try {
    fs.mkdirSync(path.join(procRoot, "123"), { recursive: true });
    fs.writeFileSync(path.join(procRoot, "123", "cmdline"), "node\0server.js\0");
    fs.mkdirSync(path.join(procRoot, "456"), { recursive: true });
    fs.writeFileSync(path.join(procRoot, "456", "comm"), "zsh\n");
    assert.deepEqual(readProcProcesses(procRoot), [
      { pid: 123, command: "node server.js" },
      { pid: 456, command: "zsh" },
    ]);
    const discovered = discoverProcesses({ platform: "linux", procRoot });
    assert.equal(discovered.source, "proc");
    assert.equal(discovered.processes.length, 2);
  } finally {
    cleanup(procRoot);
  }

  const fakeProc = tmp();
  try {
    fs.mkdirSync(fakeProc, { recursive: true });
    const runner: ProbeCommandRunner = (command, args) => {
      if (command === "ps") {
        return cmd({ ok: true, status: 0, stdout: "  12 /usr/bin/ps\n  34 node app.js\n" });
      }
      return cmd({ error: `unexpected ${command} ${args.join(" ")}` });
    };
    const discovered = discoverProcesses({
      platform: "linux",
      procRoot: fakeProc,
      commandRunner: runner,
    });
    assert.equal(discovered.source, "ps");
    assert.deepEqual(discovered.processes, [
      { pid: 12, command: "/usr/bin/ps" },
      { pid: 34, command: "node app.js" },
    ]);
    assert.deepEqual(parsePsProcesses(""), []);
  } finally {
    cleanup(fakeProc);
  }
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

test("lsof listener output parses pid and address pairs", () => {
  const entries = parseLsofListeners(
    "p1234\nn127.0.0.1:12345\nn[::1]:54321\np5678\nn0.0.0.0:8080\n",
  );
  assert.deepEqual(
    entries.map((entry) => `${entry.pid}:${entry.port}:${entry.family}`),
    ["1234:12345:ipv4", "1234:54321:ipv6", "5678:8080:ipv4"],
  );
});
