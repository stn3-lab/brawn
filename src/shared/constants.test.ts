import { afterEach, describe, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  canonicalDefaultStateDir,
  legacyAntigravityStateDir,
  migrateLegacyStateDirIfNeeded,
  resolvePluginRoot,
  resolveStateDir,
} from "./constants";
import { readUnifiedSettings } from "./settings";
import { closeStateDb, openStateDb } from "./state_db";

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
      resolveStateDir({ PLUGIN_DATA: fs.realpathSync(legacy) }, { homeDir: home }),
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
      fs.realpathSync(customPluginData),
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
      fs.realpathSync(brawnOverride),
    );
    assert.equal(
      resolveStateDir(
        { PLUGIN_DATA: "${PLUGIN_DATA}", BRAWN_STATE_DIR: brawnOverride },
        { homeDir: root },
      ),
      fs.realpathSync(brawnOverride),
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
});
