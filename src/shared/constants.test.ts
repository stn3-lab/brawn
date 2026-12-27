import { afterEach, describe, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  canonicalBrawnStateDir,
  canonicalDefaultStateDir,
  resolvePluginRoot,
  resolveStateDir,
} from "./constants";

const tempDirs: string[] = [];

function makeTmp(prefix = "brawn-constants-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
  test("honors explicit PLUGIN_DATA and BRAWN_STATE_DIR overrides first", () => {
    const root = makeTmp();
    const explicit = path.join(root, "custom-state");
    fs.mkdirSync(explicit, { recursive: true });

    assert.equal(
      resolveStateDir({ PLUGIN_DATA: explicit, CODEX_THREAD_ID: "t1" }, { homeDir: root }),
      fs.realpathSync(explicit),
    );
    assert.equal(
      resolveStateDir(
        { PLUGIN_DATA: "${PLUGIN_DATA}", BRAWN_STATE_DIR: explicit },
        { homeDir: root },
      ),
      fs.realpathSync(explicit),
    );
  });

  test("returns ~/.brawn for pure Codex/generic hosts without legacy AGY state on disk", () => {
    const home = makeTmp();
    assert.equal(
      resolveStateDir({ CODEX_THREAD_ID: "thread-1" }, { homeDir: home }),
      canonicalBrawnStateDir(home),
    );
    assert.equal(
      resolveStateDir({}, { homeDir: home }),
      canonicalBrawnStateDir(home),
    );
  });

  test("preserves legacy AGY state dir for AGY host and dual-host users with existing AGY state", () => {
    const home = makeTmp();
    const legacy = canonicalDefaultStateDir(home);

    // AGY host always gets legacy state dir even before files exist.
    assert.equal(
      resolveStateDir({ ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999" }, { homeDir: home }),
      legacy,
    );

    // Dual-host Codex user: once config.json / daemon.json / brawn.db exists in legacy dir, share it!
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "config.json"), "{}", "utf8");
    assert.equal(
      resolveStateDir({ CODEX_THREAD_ID: "thread-1" }, { homeDir: home }),
      legacy,
    );

    fs.rmSync(path.join(legacy, "config.json"));
    fs.writeFileSync(path.join(legacy, "brawn.db"), "", "utf8");
    assert.equal(
      resolveStateDir({ CODEX_HOME: path.join(home, ".codex") }, { homeDir: home }),
      legacy,
    );
  });
});
