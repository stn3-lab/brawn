import { afterEach, describe, test } from "vitest";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

import {
  canonicalDefaultStateDir,
  legacyAntigravityStateDir,
  migrateLegacyStateDirIfNeeded,
  resolvePluginRoot,
  resolveStateDir,
} from "./constants";
import { readUnifiedSettings } from "./settings";
import { closeStateDb, openStateDb } from "./state_db";
import { safeRealpath } from "./utils";

const tempDirs: string[] = [];

function makeTmp(prefix = "brawn-constants-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function withHome<T>(home: string, fn: () => T): T {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return fn();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolvePluginRoot", () => {
  test("recognizes both Antigravity plugin.json and Codex .codex-plugin/plugin.json layouts", () => {
    const root = makeTmp();

    const agyPlugin = path.join(root, "agy-plugin");
    const agyDist = path.join(agyPlugin, "dist");
    fs.mkdirSync(agyDist, { recursive: true });
    fs.writeFileSync(path.join(agyPlugin, "plugin.json"), '{"name":"brawn"}', "utf8");
    assert.equal(resolvePluginRoot(agyDist), agyPlugin);

    const codexPlugin = path.join(root, "codex-plugin");
    const codexDist = path.join(codexPlugin, "dist");
    fs.mkdirSync(path.join(codexPlugin, ".codex-plugin"), { recursive: true });
    fs.mkdirSync(codexDist, { recursive: true });
    fs.writeFileSync(
      path.join(codexPlugin, ".codex-plugin", "plugin.json"),
      '{"name":"brawn"}',
      "utf8",
    );
    assert.equal(resolvePluginRoot(codexDist), codexPlugin);
  });
});

describe("resolveStateDir", () => {
  test("returns ~/.brawn by default across Antigravity, Codex, and Generic hosts", () => {
    const home = makeTmp();
    const expected = canonicalDefaultStateDir(home);
    assert.equal(expected, path.resolve(home, ".brawn"));

    assert.equal(
      resolveStateDir({ ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999" }, { homeDir: home }),
      expected,
    );
    assert.equal(
      resolveStateDir({ CODEX_THREAD_ID: "thread-1" }, { homeDir: home }),
      expected,
    );
    assert.equal(resolveStateDir({}, { homeDir: home }), expected);

    // Even when legacy AGY state exists on disk, canonical state dir remains ~/.brawn.
    const legacy = legacyAntigravityStateDir(home);
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "config.json"), "{}", "utf8");
    assert.equal(
      resolveStateDir({ ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999" }, { homeDir: home }),
      expected,
    );
    assert.equal(
      resolveStateDir({ CODEX_THREAD_ID: "thread-1" }, { homeDir: home }),
      expected,
    );
  });

  test("redirects Antigravity default PLUGIN_DATA to ~/.brawn while preserving custom overrides", () => {
    const home = makeTmp();
    const legacy = legacyAntigravityStateDir(home);
    const expectedDefault = canonicalDefaultStateDir(home);

    // Raw legacy path, realpath form, and ~-prefixed form all redirect to ~/.brawn.
    assert.equal(resolveStateDir({ PLUGIN_DATA: legacy }, { homeDir: home }), expectedDefault);
    fs.mkdirSync(legacy, { recursive: true });
    assert.equal(
      resolveStateDir({ PLUGIN_DATA: safeRealpath(legacy) }, { homeDir: home }),
      expectedDefault,
    );
    assert.equal(
      resolveStateDir(
        { PLUGIN_DATA: "~/.gemini/antigravity/plugin_data/brawn" },
        { homeDir: home },
      ),
      expectedDefault,
    );
    if (process.platform === "darwin" || process.platform === "win32") {
      assert.equal(
        resolveStateDir({ PLUGIN_DATA: legacy.toUpperCase() }, { homeDir: home }),
        expectedDefault,
      );
    }

    // Explicit custom PLUGIN_DATA (e.g. unit/E2E test fixtures) is preserved.
    const customPluginData = path.join(home, "custom-plugin-data");
    fs.mkdirSync(customPluginData, { recursive: true });
    assert.equal(
      resolveStateDir(
        { PLUGIN_DATA: customPluginData, CODEX_THREAD_ID: "t1" },
        { homeDir: home },
      ),
      safeRealpath(customPluginData),
    );
  });

  test("BRAWN_STATE_DIR has highest priority over PLUGIN_DATA", () => {
    const root = makeTmp();
    const brawnOverride = path.join(root, "brawn-override");
    const pluginOverride = path.join(root, "plugin-override");
    fs.mkdirSync(brawnOverride, { recursive: true });
    fs.mkdirSync(pluginOverride, { recursive: true });

    assert.equal(
      resolveStateDir(
        { BRAWN_STATE_DIR: brawnOverride, PLUGIN_DATA: pluginOverride },
        { homeDir: root },
      ),
      safeRealpath(brawnOverride),
    );
    assert.equal(
      resolveStateDir(
        { PLUGIN_DATA: "${PLUGIN_DATA}", BRAWN_STATE_DIR: brawnOverride },
        { homeDir: root },
      ),
      safeRealpath(brawnOverride),
    );
  });
});

describe("migrateLegacyStateDirIfNeeded", () => {
  test("losslessly migrates persisted data once, excludes transient files, and keeps legacy intact", () => {
    const home = makeTmp();
    const legacy = legacyAntigravityStateDir(home);
    const target = canonicalDefaultStateDir(home);

    fs.mkdirSync(path.join(legacy, "profiles"), { recursive: true });
    fs.mkdirSync(path.join(legacy, "jobs", "job-1"), { recursive: true });
    fs.mkdirSync(path.join(legacy, "worktrees", "wt-1"), { recursive: true });
    fs.writeFileSync(path.join(legacy, "config.json"), '{"default_executor":"dsh"}\n', "utf8");
    fs.writeFileSync(path.join(legacy, "brawn.db"), "sqlite-main", "utf8");
    fs.writeFileSync(path.join(legacy, "brawn.db-wal"), "sqlite-wal", "utf8");
    fs.writeFileSync(path.join(legacy, "brawn.db-shm"), "sqlite-shm", "utf8");
    fs.writeFileSync(path.join(legacy, "profiles", "p1.json"), '{"id":"p1"}\n', "utf8");
    fs.writeFileSync(path.join(legacy, "jobs", "job-1", "meta.json"), '{"job_id":"job-1"}\n', "utf8");
    fs.writeFileSync(path.join(legacy, "daemon.json"), '{"port":1234}\n', "utf8");
    fs.writeFileSync(path.join(legacy, "daemon.lock"), "999\n", "utf8");
    fs.writeFileSync(path.join(legacy, "worktrees", "wt-1", "file.txt"), "wt", "utf8");

    // Pre-existing .package-id (e.g. from publish.mjs) must not block migration.
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, ".package-id"), "com.stn3.brawn\n", "utf8");

    const first = migrateLegacyStateDirIfNeeded(target, { homeDir: home });
    assert.equal(first.migrated, true);
    assert.deepEqual(
      [...first.copied].sort(),
      ["brawn.db", "brawn.db-shm", "brawn.db-wal", "config.json", "jobs", "profiles"],
    );

    // Persisted files & dirs copied.
    assert.equal(
      fs.readFileSync(path.join(target, "config.json"), "utf8"),
      '{"default_executor":"dsh"}\n',
    );
    assert.equal(fs.readFileSync(path.join(target, "brawn.db"), "utf8"), "sqlite-main");
    assert.equal(fs.readFileSync(path.join(target, "brawn.db-wal"), "utf8"), "sqlite-wal");
    assert.equal(fs.readFileSync(path.join(target, "brawn.db-shm"), "utf8"), "sqlite-shm");
    assert.equal(
      fs.readFileSync(path.join(target, "profiles", "p1.json"), "utf8"),
      '{"id":"p1"}\n',
    );
    assert.equal(
      fs.readFileSync(path.join(target, "jobs", "job-1", "meta.json"), "utf8"),
      '{"job_id":"job-1"}\n',
    );

    // Transient runtime artifacts are never copied.
    assert.equal(fs.existsSync(path.join(target, "daemon.json")), false);
    assert.equal(fs.existsSync(path.join(target, "daemon.lock")), false);
    assert.equal(fs.existsSync(path.join(target, "worktrees")), false);

    // Marker written with valid JSON timestamp and legacy directory stays untouched.
    const marker = JSON.parse(fs.readFileSync(path.join(target, ".migrated-from-agy"), "utf8"));
    assert.equal(typeof marker.migrated_at, "string");
    assert.ok(Date.parse(marker.migrated_at) > 0);
    assert.equal(fs.existsSync(path.join(legacy, "config.json")), true);
    assert.equal(fs.existsSync(path.join(legacy, "daemon.json")), true);
    assert.equal(fs.existsSync(path.join(legacy, "worktrees", "wt-1", "file.txt")), true);

    // Second run is a strict idempotent no-op.
    fs.writeFileSync(path.join(legacy, "config.json"), '{"default_executor":"claude"}\n', "utf8");
    const second = migrateLegacyStateDirIfNeeded(target, { homeDir: home });
    assert.deepEqual(second, { migrated: false, copied: [] });
    assert.equal(
      fs.readFileSync(path.join(target, "config.json"), "utf8"),
      '{"default_executor":"dsh"}\n',
    );
  });

  test("skips migration when target config exists, custom, or legacy is empty", () => {
    // Existing config.json means the user already configured ~/.brawn: write nothing.
    {
      const home = makeTmp();
      const legacy = legacyAntigravityStateDir(home);
      const target = canonicalDefaultStateDir(home);
      fs.mkdirSync(legacy, { recursive: true });
      fs.writeFileSync(path.join(legacy, "config.json"), '{"from":"legacy"}\n', "utf8");
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, "config.json"), '{"from":"target"}\n', "utf8");

      const res = migrateLegacyStateDirIfNeeded(target, { homeDir: home });
      assert.deepEqual(res, { migrated: false, copied: [] });
      assert.equal(fs.existsSync(path.join(target, ".migrated-from-agy")), false);
      assert.equal(
        fs.readFileSync(path.join(target, "config.json"), "utf8"),
        '{"from":"target"}\n',
      );
    }

    // Custom non-default target directory is never auto-migrated unless legacyDir is explicit.
    const home = makeTmp();
    const legacy = legacyAntigravityStateDir(home);
    const customTarget = path.join(home, "custom-state");
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "config.json"), '{"from":"legacy"}\n', "utf8");
    assert.deepEqual(migrateLegacyStateDirIfNeeded(customTarget, { homeDir: home }), {
      migrated: false,
      copied: [],
    });
    assert.equal(fs.existsSync(customTarget), false);

    // Explicit legacyDir in tests can target a custom directory.
    const explicitRes = migrateLegacyStateDirIfNeeded(customTarget, {
      homeDir: home,
      legacyDir: legacy,
    });
    assert.equal(explicitRes.migrated, true);
    assert.deepEqual(explicitRes.copied, ["config.json"]);

    // Missing or empty legacy dir is a no-op.
    const emptyHome = makeTmp();
    const emptyTarget = canonicalDefaultStateDir(emptyHome);
    assert.deepEqual(migrateLegacyStateDirIfNeeded(emptyTarget, { homeDir: emptyHome }), {
      migrated: false,
      copied: [],
    });
    fs.mkdirSync(legacyAntigravityStateDir(emptyHome), { recursive: true });
    fs.writeFileSync(
      path.join(legacyAntigravityStateDir(emptyHome), "daemon.json"),
      "{}",
      "utf8",
    );
    assert.deepEqual(migrateLegacyStateDirIfNeeded(emptyTarget, { homeDir: emptyHome }), {
      migrated: false,
      copied: [],
    });
  });

  test("openStateDb on a fresh ~/.brawn migrates legacy state before creating brawn.db", () => {
    const home = makeTmp();
    const legacy = legacyAntigravityStateDir(home);
    const target = canonicalDefaultStateDir(home);
    fs.mkdirSync(path.join(legacy, "jobs", "job-1"), { recursive: true });
    fs.writeFileSync(path.join(legacy, "config.json"), '{"default_executor":"dsh"}\n', "utf8");
    fs.writeFileSync(
      path.join(legacy, "jobs", "job-1", "meta.json"),
      '{"job_id":"job-1"}\n',
      "utf8",
    );
    const legacyDb = new DatabaseSync(path.join(legacy, "brawn.db"));
    legacyDb.exec(
      "CREATE TABLE legacy_sentinel (id INTEGER PRIMARY KEY); INSERT INTO legacy_sentinel (id) VALUES (42);",
    );
    legacyDb.close();

    // publish.mjs may create ~/.brawn/.package-id before any runtime starts.
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, ".package-id"), "com.stn3.brawn\n", "utf8");

    withHome(home, () => {
      const db = openStateDb(target);
      assert.ok(db, "migrated legacy brawn.db must be opened instead of creating an empty DB");
      const row = db.prepare("SELECT id FROM legacy_sentinel").get() as
        | { id: number }
        | undefined;
      assert.equal(row?.id, 42);
    });
    closeStateDb(target);

    assert.equal(
      fs.readFileSync(path.join(target, "config.json"), "utf8"),
      '{"default_executor":"dsh"}\n',
    );
    assert.equal(
      fs.readFileSync(path.join(target, "jobs", "job-1", "meta.json"), "utf8"),
      '{"job_id":"job-1"}\n',
    );
    assert.equal(fs.existsSync(path.join(target, ".migrated-from-agy")), true);
    assert.equal(fs.existsSync(path.join(target, "brawn.db")), true);
  });

  test("heals partially-bootstrapped ~/.brawn without clobbering an existing brawn.db", () => {
    const home = makeTmp();
    const legacy = legacyAntigravityStateDir(home);
    const target = canonicalDefaultStateDir(home);
    fs.mkdirSync(path.join(legacy, "jobs", "job-1"), { recursive: true });
    fs.writeFileSync(path.join(legacy, "config.json"), '{"default_executor":"claude"}\n', "utf8");
    fs.writeFileSync(path.join(legacy, "brawn.db"), "legacy-db-bytes", "utf8");
    fs.writeFileSync(
      path.join(legacy, "jobs", "job-1", "meta.json"),
      '{"job_id":"job-1"}\n',
      "utf8",
    );

    // Partial bootstrap from an earlier hook/server run: daemon.json plus an
    // already-created empty brawn.db, but no config.json and no migration marker.
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "daemon.json"), '{"port":1234}\n', "utf8");
    fs.writeFileSync(path.join(target, "brawn.db"), "", "utf8");

    withHome(home, () => {
      const settings = readUnifiedSettings(target);
      assert.equal(settings.default_executor, "claude");
    });

    assert.equal(
      fs.readFileSync(path.join(target, "config.json"), "utf8"),
      '{"default_executor":"claude"}\n',
    );
    assert.equal(
      fs.readFileSync(path.join(target, "jobs", "job-1", "meta.json"), "utf8"),
      '{"job_id":"job-1"}\n',
    );
    // Existing live DB and transient daemon metadata must not be clobbered.
    assert.equal(fs.readFileSync(path.join(target, "brawn.db"), "utf8"), "");
    assert.equal(fs.readFileSync(path.join(target, "daemon.json"), "utf8"), '{"port":1234}\n');
    const marker = JSON.parse(fs.readFileSync(path.join(target, ".migrated-from-agy"), "utf8"));
    assert.equal(typeof marker.migrated_at, "string");
  });

  test("recovers crash-interrupted migration with stale lock and pre-copied config.json without skipping brawn.db", () => {
    const home = makeTmp();
    const legacy = legacyAntigravityStateDir(home);
    const target = canonicalDefaultStateDir(home);
    fs.mkdirSync(path.join(legacy, "jobs", "job-1"), { recursive: true });
    fs.writeFileSync(path.join(legacy, "config.json"), '{"default_executor":"dsh"}\n', "utf8");
    fs.writeFileSync(
      path.join(legacy, "jobs", "job-1", "meta.json"),
      '{"job_id":"job-1"}\n',
      "utf8",
    );
    const legacyDb = new DatabaseSync(path.join(legacy, "brawn.db"));
    legacyDb.exec(
      "CREATE TABLE interrupted_sentinel (id INTEGER PRIMARY KEY); INSERT INTO interrupted_sentinel (id) VALUES (77);",
    );
    legacyDb.close();

    // Simulate a prior process that crashed after copying config.json and
    // left behind a stale .migration.lock from a dead PID before copying brawn.db.
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "config.json"), '{"default_executor":"dsh"}\n', "utf8");
    fs.writeFileSync(
      path.join(target, ".migration.lock"),
      `${JSON.stringify({ pid: 999_999, at: Date.now() - 60_000 })}\n`,
      "utf8",
    );

    const res = migrateLegacyStateDirIfNeeded(target, { homeDir: home });
    assert.equal(res.migrated, true);
    assert.ok(res.copied.includes("brawn.db"));
    assert.equal(fs.existsSync(path.join(target, ".migration.lock")), false);
    assert.equal(fs.existsSync(path.join(target, ".migrated-from-agy")), true);
    assert.equal(
      fs.readFileSync(path.join(target, "config.json"), "utf8"),
      '{"default_executor":"dsh"}\n',
    );

    withHome(home, () => {
      const db = openStateDb(target);
      assert.ok(db);
      const row = db.prepare("SELECT id FROM interrupted_sentinel").get() as
        | { id: number }
        | undefined;
      assert.equal(row?.id, 77);
    });
    closeStateDb(target);
  });

  test("serializes concurrent first-boot migrators across processes and preserves brawn.db + config.json", async () => {
    const home = makeTmp();
    const helperDir = makeTmp("brawn-migrate-race-");
    const legacy = legacyAntigravityStateDir(home);
    const target = canonicalDefaultStateDir(home);

    fs.mkdirSync(path.join(legacy, "jobs", "job-1"), { recursive: true });
    fs.mkdirSync(path.join(legacy, "profiles"), { recursive: true });
    fs.writeFileSync(path.join(legacy, "config.json"), '{"default_executor":"codex"}\n', "utf8");
    fs.writeFileSync(
      path.join(legacy, "jobs", "job-1", "meta.json"),
      '{"job_id":"job-1"}\n',
      "utf8",
    );
    fs.writeFileSync(path.join(legacy, "profiles", "p1.json"), '{"id":"p1"}\n', "utf8");
    const legacyDb = new DatabaseSync(path.join(legacy, "brawn.db"));
    legacyDb.exec(
      "CREATE TABLE race_sentinel (id INTEGER PRIMARY KEY); INSERT INTO race_sentinel (id) VALUES (99);",
    );
    legacyDb.close();

    const bundledConstants = path.join(helperDir, "constants.mjs");
    await esbuild({
      entryPoints: [path.resolve(import.meta.dirname, "constants.ts")],
      outfile: bundledConstants,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      logLevel: "silent",
    });

    const workerScript = `
      import * as fs from "node:fs";
      import * as path from "node:path";
      import { migrateLegacyStateDirIfNeeded } from ${JSON.stringify(pathToFileURL(bundledConstants).href)};
      const target = process.argv[1];
      const home = process.argv[2];
      const res = migrateLegacyStateDirIfNeeded(target, { homeDir: home });
      const hasDb = fs.existsSync(path.join(target, "brawn.db"));
      const hasConfig = fs.existsSync(path.join(target, "config.json"));
      const hasMarker = fs.existsSync(path.join(target, ".migrated-from-agy"));
      process.stdout.write(JSON.stringify({ ...res, hasDb, hasConfig, hasMarker }));
    `;

    const runWorker = () =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", workerScript, target, home],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    const results = await Promise.all([runWorker(), runWorker(), runWorker(), runWorker()]);
    for (const r of results) {
      assert.equal(r.code, 0, r.stderr);
    }
    const parsed = results.map((r) => JSON.parse(r.stdout) as {
      migrated: boolean;
      copied: string[];
      hasDb: boolean;
      hasConfig: boolean;
      hasMarker: boolean;
    });
    const winners = parsed.filter((p) => p.migrated);
    assert.equal(winners.length, 1, `expected exactly one migrator, got ${JSON.stringify(parsed)}`);
    for (const p of parsed) {
      assert.equal(p.hasDb, true);
      assert.equal(p.hasConfig, true);
      assert.equal(p.hasMarker, true);
    }
    assert.equal(fs.existsSync(path.join(target, ".migration.lock")), false);

    // Verify brawn.db copied before config.json in the winner's copied list.
    const dbIdx = winners[0]!.copied.indexOf("brawn.db");
    const cfgIdx = winners[0]!.copied.indexOf("config.json");
    assert.ok(dbIdx >= 0 && cfgIdx >= 0 && dbIdx < cfgIdx, `expected brawn.db before config.json: ${winners[0]!.copied}`);

    withHome(home, () => {
      const db = openStateDb(target);
      assert.ok(db);
      const row = db.prepare("SELECT id FROM race_sentinel").get() as
        | { id: number }
        | undefined;
      assert.equal(row?.id, 99);
    });
    closeStateDb(target);
  });

  test("never steals .migration.lock owned by a live PID regardless of age, and respects live .reclaim guard", () => {
    const home = makeTmp();
    const legacy = legacyAntigravityStateDir(home);
    const target = canonicalDefaultStateDir(home);
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "config.json"), '{"default_executor":"dsh"}\n', "utf8");
    fs.writeFileSync(path.join(legacy, "brawn.db"), "legacy-db", "utf8");

    fs.mkdirSync(target, { recursive: true });
    const lockPath = path.join(target, ".migration.lock");
    const guardPath = `${lockPath}.reclaim`;

    // 1. A live PID holding an old lock (5 minutes old) must NEVER be stolen or unlinked.
    const liveOwnerPid = 77_001;
    const oldLockJson = `${JSON.stringify({ pid: liveOwnerPid, at: Date.now() - 300_000 })}\n`;
    fs.writeFileSync(lockPath, oldLockJson, "utf8");
    const fiveMinAgoSec = (Date.now() - 300_000) / 1000;
    fs.utimesSync(lockPath, fiveMinAgoSec, fiveMinAgoSec);

    const livePids = new Set<number>([liveOwnerPid, 77_002]);
    const alive = (pid: number) => livePids.has(pid);

    const blocked = migrateLegacyStateDirIfNeeded(target, {
      homeDir: home,
      isPidAlive: alive,
      lockTimeoutMs: 60,
    });
    assert.deepEqual(blocked, { migrated: false, copied: [] });
    assert.equal(fs.readFileSync(lockPath, "utf8"), oldLockJson);
    assert.equal(fs.existsSync(path.join(target, "brawn.db")), false);
    assert.equal(fs.existsSync(path.join(target, ".migrated-from-agy")), false);

    // 2. When the lock owner dies, an active .reclaim guard held by another live contender blocks stealing.
    livePids.delete(liveOwnerPid);
    fs.writeFileSync(guardPath, "77002\n", "utf8");
    const blockedByGuard = migrateLegacyStateDirIfNeeded(target, {
      homeDir: home,
      isPidAlive: alive,
      lockTimeoutMs: 60,
    });
    assert.deepEqual(blockedByGuard, { migrated: false, copied: [] });
    assert.equal(fs.existsSync(guardPath), true);
    assert.equal(fs.existsSync(lockPath), true);

    // 3. Once the reclaim guard owner is also dead, stale guard & lock are reclaimed and migration completes.
    livePids.delete(77_002);
    const recovered = migrateLegacyStateDirIfNeeded(target, {
      homeDir: home,
      isPidAlive: alive,
      lockTimeoutMs: 200,
    });
    assert.equal(recovered.migrated, true);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(guardPath), false);
    assert.equal(fs.readFileSync(path.join(target, "brawn.db"), "utf8"), "legacy-db");
    assert.equal(
      fs.readFileSync(path.join(target, "config.json"), "utf8"),
      '{"default_executor":"dsh"}\n',
    );
  });
});
