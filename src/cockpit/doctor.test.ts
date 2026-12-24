import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  formatHostDiagnostics,
  formatSanitizedDiagnostics,
  getCachedDoctor,
  getDoctorSnapshotAsync,
  invalidateDoctorCache,
  redactHomePath,
  sanitizeDiagnosticText,
  type CockpitDoctorWire,
} from "./doctor";

const NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-doctor-"));
}

test("doctor snapshot exposes the compact environment contract", async () => {
  const root = tempDir();
  try {
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const snapshot = await getDoctorSnapshotAsync({
      forceRefresh: true,
      stateDir,
      appDataDir: path.join(root, "antigravity"),
      env: { HOME: "/Users/alice", PATH: "/Users/alice/bin" },
      platform: "darwin",
      arch: "arm64",
      homeDir: "/Users/alice",
      now: () => NOW_MS,
      defaultExecutor: "claude",
      getCapabilities: () => ({
        dsh: true,
        claude: true,
        codex: false,
        agentapi: true,
        executors: [
          {
            name: "dsh",
            available: true,
            path: "/Users/alice/bin/dsh",
            version: "4.1.2",
            is_default: false,
          },
          {
            name: "claude",
            available: true,
            path: "/Users/alice/bin/claude",
            version: "2.1.0",
            is_default: true,
          },
          {
            name: "codex",
            available: false,
            path: null,
            version: null,
            is_default: false,
          },
        ],
      }),
      getStorage: () => ({ totalBytes: 4096, jobsCount: 7, orphanWorktreesCount: 2 }),
      getGitVersion: () => "git version 2.43.0",
      getSqliteMode: () => "node:sqlite",
      getWake: () => ({ status: "ready", detail: "1 live hub" }),
      isDataDirWritable: () => true,
    });

    assert.equal(snapshot.platform, "darwin");
    assert.equal(snapshot.arch, "arm64");
    assert.equal(snapshot.node_version, process.version);
    assert.equal(snapshot.git_available, true);
    assert.equal(snapshot.git_version, "git version 2.43.0");
    assert.equal(snapshot.sqlite_mode, "node:sqlite");
    assert.equal(snapshot.data_dir_writable, true);
    assert.equal(snapshot.wake_status, "ready");
    assert.equal(snapshot.wake_detail, "1 live hub");
    assert.equal(snapshot.default_executor, "claude");
    assert.deepEqual(
      snapshot.executors.map((executor) => executor.name),
      ["dsh", "claude", "codex", "agy"],
    );
    assert.equal(snapshot.executors[0].path_redacted, "~/bin/dsh");
    assert.equal(snapshot.executors[1].path_redacted, "~/bin/claude");
    assert.deepEqual(snapshot.storage, {
      total_bytes: 4096,
      jobs_count: 7,
      orphan_worktrees_count: 2,
    });
    assert.equal(snapshot.checked_at, new Date(NOW_MS).toISOString());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor snapshots cache, dedupe, refresh on demand and serve cached reads", async () => {
  const root = tempDir();
  try {
    invalidateDoctorCache();
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const cache = new Map();
    let storageCalls = 0;
    let clock = NOW_MS;
    const base = {
      stateDir,
      appDataDir: path.join(root, "antigravity"),
      env: {},
      homeDir: root,
      platform: "linux",
      arch: "x64",
      ttlMs: 20_000,
      cache,
      now: () => clock,
      defaultExecutor: "dsh",
      getCapabilities: () => ({ dsh: true, claude: false, codex: false, agentapi: false }),
      getStorage: () => {
        storageCalls += 1;
        return { totalBytes: 10, jobsCount: 1, orphanWorktreesCount: 0 };
      },
      getGitVersion: () => "git version 2.43.0",
      getSqliteMode: () => "degraded" as const,
      getWake: () => ({ status: "unavailable" as const, detail: "daemon directory not found" }),
      isDataDirWritable: () => true,
    };
    assert.equal(getCachedDoctor(base), null, "empty cache never blocks");
    const first = await getDoctorSnapshotAsync(base);
    assert.equal(first.storage.total_bytes, 10);
    await getDoctorSnapshotAsync(base);
    assert.equal(storageCalls, 1);
    assert.ok(getCachedDoctor(base), "warm cache returns immediately");
    await getDoctorSnapshotAsync({ ...base, forceRefresh: true });
    assert.equal(storageCalls, 2);
    invalidateDoctorCache(cache);
    assert.equal(cache.size, 0, "injected caches are cleared too");
    assert.equal(getCachedDoctor(base), null);
    await getDoctorSnapshotAsync(base);
    assert.equal(storageCalls, 3);
    clock += 20_001;
    assert.ok(getCachedDoctor(base), "stale cache still serves the last snapshot");
    const refreshed = await getDoctorSnapshotAsync(base);
    assert.equal(storageCalls, 4);
    assert.equal(refreshed.storage.total_bytes, 10);
  } finally {
    invalidateDoctorCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sanitized diagnostics redact bearer tokens, JSON secrets and tainted versions", async () => {
  assert.equal(
    sanitizeDiagnosticText("Authorization: Bearer sk-abc123"),
    "Authorization: Bearer <redacted>",
  );
  assert.equal(
    sanitizeDiagnosticText('{"csrf_token":"super-secret"}'),
    '{"csrf_token":"<redacted>"}',
  );
  assert.equal(
    sanitizeDiagnosticText('{"api_key":"abc","password":"hunter2"}'),
    '{"api_key":"<redacted>","password":"<redacted>"}',
  );
  assert.equal(
    sanitizeDiagnosticText("Authorization: Basic dXNlcjpwYXNz"),
    "Authorization: Basic <redacted>",
  );
  assert.equal(
    sanitizeDiagnosticText("Authorization: Token abc123"),
    "Authorization: Token <redacted>",
  );
  assert.equal(
    sanitizeDiagnosticText('Authorization: Digest username="u", response="xyz", nonce="n"'),
    "Authorization: Digest <redacted>",
  );
  assert.equal(
    sanitizeDiagnosticText("{'csrf_token': 'x'}"),
    "{'csrf_token': '<redacted>'}",
  );
  assert.equal(
    sanitizeDiagnosticText("{'api_key': 'secret'}"),
    "{'api_key': '<redacted>'}",
  );
  assert.doesNotMatch(
    sanitizeDiagnosticText('Authorization: Digest username="u", response="xyz", nonce="n"'),
    /dXNlcjpwYXNz|abc123|response|nonce|xyz/,
  );
  assert.equal(
    sanitizeDiagnosticText('{"cookie":"session=abc123","set-cookie":"sid=xyz789"}'),
    '{"cookie":"<redacted>","set-cookie":"<redacted>"}',
  );
  assert.equal(
    sanitizeDiagnosticText("{'set-cookie': 'sid=xyz789'}"),
    "{'set-cookie': '<redacted>'}",
  );
  assert.equal(
    sanitizeDiagnosticText('{"stderr_tail":"Authorization: Bearer sk-abc123","job_id":"j"}'),
    '{"stderr_tail":"Authorization: Bearer <redacted>","job_id":"j"}',
  );
  const embeddedDigest = sanitizeDiagnosticText(
    '{"stderr_tail":"Authorization: Digest username=\\"u\\", response=\\"xyz\\"","job_id":"j"}',
  );
  assert.equal(
    embeddedDigest,
    '{"stderr_tail":"Authorization: Digest <redacted>","job_id":"j"}',
  );
  assert.equal(JSON.parse(embeddedDigest).job_id, "j");
  assert.equal(
    sanitizeDiagnosticText('{"stderr_tail":"Authorization: Bearer <redacted>","job_id":"j"}'),
    '{"stderr_tail":"Authorization: Bearer <redacted>","job_id":"j"}',
  );
  assert.equal(
    sanitizeDiagnosticText('{"authorization":"Bearer abc123"}'),
    '{"authorization":"<redacted>"}',
  );
  // JSON-embedded authorization only anchors on property string values; bare
  // quote contexts fall through to the full Digest header scrubber.
  assert.equal(
    sanitizeDiagnosticText('level="warn" Authorization: Digest username="u", response="xyz", nonce="n"'),
    'level="warn" Authorization: Digest <redacted>',
  );
  assert.doesNotMatch(
    sanitizeDiagnosticText('level="warn" Authorization: Digest username="u", response="xyz", nonce="n"'),
    /username|response|nonce|warn"?\s*,/,
  );
  assert.equal(
    sanitizeDiagnosticText('{"msg":"failed"} Authorization: Digest username="u", response="xyz"'),
    '{"msg":"failed"} Authorization: Digest <redacted>',
  );
  assert.doesNotMatch(
    sanitizeDiagnosticText('{"msg":"failed"} Authorization: Digest username="u", response="xyz"'),
    /username|response|xyz/,
  );
  assert.equal(
    sanitizeDiagnosticText('{"error":"Cookie: session=abc123"}'),
    '{"error":"Cookie: <redacted>"}',
  );
  assert.equal(
    sanitizeDiagnosticText('{"error":"X-Brawn-Token: secret123"}'),
    '{"error":"X-Brawn-Token: <redacted>"}',
  );
  assert.doesNotMatch(
    sanitizeDiagnosticText('{"error":"Cookie: session=abc123","X-Brawn-Token: secret123"}'),
    /abc123|secret123/,
  );

  const root = tempDir();
  try {
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const snapshot = await getDoctorSnapshotAsync({
      forceRefresh: true,
      stateDir,
      appDataDir: path.join(root, "antigravity"),
      env: { HOME: "/Users/alice" },
      platform: "darwin",
      arch: "arm64",
      homeDir: "/Users/alice",
      now: () => NOW_MS,
      defaultExecutor: "dsh",
      getCapabilities: () => ({
        dsh: true,
        claude: false,
        codex: false,
        agentapi: false,
        executors: [
          {
            name: "dsh",
            available: true,
            path: "/Users/alice/bin/dsh",
            version: "4.1.2 csrf_token=tainted-secret",
            is_default: true,
          },
        ],
      }),
      getStorage: () => ({ totalBytes: 1, jobsCount: 1, orphanWorktreesCount: 0 }),
      getGitVersion: () => "git version 2.43.0",
      getSqliteMode: () => "node:sqlite",
      getWake: () => ({ status: "ready", detail: "1 live hub" }),
      isDataDirWritable: () => true,
    });
    assert.equal(snapshot.executors[0].version, "4.1.2 csrf_token=<redacted>");
    const doctor: CockpitDoctorWire = {
      ...snapshot,
      wake_detail: "daemon present; csrf_token=super-secret-token",
      executors: [
        {
          name: "dsh",
          available: true,
          version: "4.1.2 csrf_token=tainted-secret",
          path_redacted: "/Users/alice/bin/dsh",
        },
        {
          name: "codex",
          available: false,
          version: null,
          path_redacted: "C:\\Users\\carol\\bin\\codex.exe",
        },
      ],
      storage: { total_bytes: 2_097_152, jobs_count: 12, orphan_worktrees_count: 1 },
    };
    (doctor as unknown as Record<string, unknown>).prompt = "SECRET PROMPT CONTENT";
    const report = formatSanitizedDiagnostics(
      doctor,
      {
        version: "0.2.0",
        git_sha: "deadbeef",
        built_at: "2026-01-15T12:00:00Z",
        build_id: "build-1",
      },
      { homeDir: "/Users/alice", platform: "darwin" },
    );

    assert.match(report, /## Brawn Environment Diagnostics/);
    assert.match(report, /0\.2\.0/);
    assert.match(report, /deadbeef/);
    assert.match(report, /2\.0 MiB/);
    assert.match(report, /~\/bin\/dsh/);
    assert.match(report, /~\\bin\\codex\.exe/);
    assert.doesNotMatch(report, /alice|carol|super-secret-token|tainted-secret|SECRET PROMPT CONTENT/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("home-path redaction covers POSIX, Windows, forward-slash drives and UNC", () => {
  assert.equal(redactHomePath("/Users/alice/project", "/Users/alice", "darwin"), "~/project");
  assert.equal(
    redactHomePath("C:\\Users\\alice\\project", "C:\\Users\\alice", "win32"),
    "~\\project",
  );
  assert.equal(
    redactHomePath("C:/Users/alice/project", "C:/Users/alice", "win32"),
    "~/project",
  );
  assert.equal(
    redactHomePath("C:\\Users\\alice\\project", "C:/Users/alice", "win32"),
    "~\\project",
  );
  assert.equal(
    redactHomePath("D:/profiles/alice/project", "D:/profiles/alice", "win32"),
    "~/project",
  );
  assert.equal(
    redactHomePath("\\\\host\\share\\Users\\alice\\project", null, "win32"),
    "~\\project",
  );
  assert.equal(redactHomePath("D:\\profiles\\alice", "D:/profiles/alice", "win32"), "~");
});

test("backend diagnostics formatter scrubs the real host home directory", () => {
  const report = formatHostDiagnostics(
    {
      platform: process.platform,
      arch: process.arch,
      node_version: process.version,
      git_available: false,
      git_version: null,
      sqlite_mode: "degraded",
      data_dir_writable: false,
      wake_status: "unavailable",
      wake_detail: "daemon directory not found",
      default_executor: "dsh",
      executors: [],
      storage: { total_bytes: 0, jobs_count: 0, orphan_worktrees_count: 0 },
      checked_at: new Date(NOW_MS).toISOString(),
    },
    null,
  );
  assert.doesNotMatch(report, new RegExp(os.homedir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("doctor survives unwritable/missing paths without throwing", async () => {
  const root = tempDir();
  try {
    const missing = path.join(root, "missing-state");
    const snapshot = await getDoctorSnapshotAsync({
      forceRefresh: true,
      stateDir: missing,
      appDataDir: path.join(root, "missing-agy"),
      env: {},
      homeDir: root,
      platform: "linux",
      now: () => NOW_MS,
      defaultExecutor: "dsh",
      getCapabilities: () => ({ dsh: false, claude: false, codex: false, agentapi: false }),
      getGitVersion: () => null,
      getSqliteMode: () => "degraded",
      getWake: () => ({ status: "unavailable", detail: "daemon directory not found" }),
    });
    assert.equal(snapshot.git_available, false);
    assert.equal(snapshot.storage.total_bytes, 0);
    assert.equal(snapshot.storage.jobs_count, 0);
    assert.match(formatSanitizedDiagnostics(snapshot, null), /SQLite/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
