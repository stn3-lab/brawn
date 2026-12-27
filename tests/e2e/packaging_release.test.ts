import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import { PACKAGE_ID } from "../../src/shared/constants";
import { readTarGz, readZip } from "../../scripts/archive-utils.mjs";
import { spawnNpmSync } from "../../scripts/npm-runner.mjs";

// Serial packaging/release tests that rebuild `dist/`, invoke `publish.mjs`,
// or stage archives under `release/`. Excluded from default parallel `vitest`
// runs and executed via `npm run test:packaging` (`vitest.packaging.config.ts`).

type Dict = Record<string, any>;

const PLUGIN_DIR = path.resolve(".");
const PUBLISH_SCRIPT = path.join(PLUGIN_DIR, "scripts", "publish.mjs");

function loadJson(name: string): Dict {
  return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, name), "utf8"));
}

const PACKAGE_VERSION = String(loadJson("package.json").version);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-pkg-"));
}

function runNpmCommand(
  args: string[],
  timeout = 180000,
  env: NodeJS.ProcessEnv = process.env,
) {
  return spawnNpmSync(args, { cwd: PLUGIN_DIR, encoding: "utf8", timeout, env });
}

function publishEnv(
  home: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.BRAWN_PLUGIN_DIR;
  delete env.BRAWN_STATE_DIR;
  delete env.PLUGIN_DATA;
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    ANTIGRAVITY_CSRF_TOKEN: "",
    ...extra,
  };
}

function runPublish(args: string[], env: Record<string, string | undefined>) {
  return spawnSync(process.execPath, [PUBLISH_SCRIPT, ...args], {
    cwd: PLUGIN_DIR,
    encoding: "utf8",
    env,
    timeout: 120000,
  });
}

function walkFiles(root: string): string[] {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  return files;
}

function readChecksums(file: string): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^([a-f0-9]{64}) {2}(.+)$/);
    if (match) checksums.set(match[2], match[1]);
  }
  return checksums;
}

test("build:all injects one matching build id into the backend and UI bundles", () => {
  const built = runNpmCommand(["run", "build:all"]);
  assert.equal(built.status, 0, `build:all failed:\n${built.stdout}\n${built.stderr}`);

  const handoffPath = path.join(PLUGIN_DIR, "dist", ".build-info.json");
  assert.ok(fs.existsSync(handoffPath), "build:all must write the build-info handoff");
  const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
  assert.equal(typeof handoff.build_id, "string");
  assert.ok(handoff.build_id.length > 0, "build_id must be non-empty");

  const buildIdsIn = (text: string): string[] =>
    [...text.matchAll(/\bbuild_id\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
  const readBuildIds = (file: string): string[] => buildIdsIn(fs.readFileSync(file, "utf8"));
  const serverIds = readBuildIds(path.join(PLUGIN_DIR, "dist", "server.mjs"));
  const uiIds = readBuildIds(path.join(PLUGIN_DIR, "dist", "ui", "side-panel.html"));
  assert.deepEqual(serverIds, [handoff.build_id]);
  assert.deepEqual(uiIds, [handoff.build_id]);

  const releaseScriptPath = path.join(PLUGIN_DIR, "scripts", "package-release.mjs");
  const smokeScriptPath = path.join(PLUGIN_DIR, "scripts", "smoke-release-archive.mjs");
  const tarArchive = path.join(PLUGIN_DIR, "release", `brawn-v${PACKAGE_VERSION}.tar.gz`);
  const zipArchive = path.join(PLUGIN_DIR, "release", `brawn-v${PACKAGE_VERSION}.zip`);
  const codexTarArchive = path.join(PLUGIN_DIR, "release", `brawn-codex-v${PACKAGE_VERSION}.tar.gz`);
  const codexZipArchive = path.join(PLUGIN_DIR, "release", `brawn-codex-v${PACKAGE_VERSION}.zip`);
  const checksumFile = path.join(PLUGIN_DIR, "release", "SHA256SUMS.txt");
  const updateManifestFile = path.join(PLUGIN_DIR, "release", "update-manifest.json");
  const releaseArtifacts = [
    tarArchive,
    zipArchive,
    codexTarArchive,
    codexZipArchive,
    checksumFile,
    updateManifestFile,
  ];
  const savedReleaseArtifacts = new Map<string, Buffer>();
  for (const artifact of releaseArtifacts) {
    if (fs.existsSync(artifact)) {
      savedReleaseArtifacts.set(artifact, fs.readFileSync(artifact));
    }
  }
  const release = spawnSync(
    process.execPath,
    [releaseScriptPath, "--skip-tests", "--tag", `v${PACKAGE_VERSION}`],
    {
      cwd: PLUGIN_DIR,
      encoding: "utf8",
      timeout: 180000,
    },
  );
  assert.equal(release.status, 0, `package-release failed:\n${release.stdout}\n${release.stderr}`);
  try {
    const packagedHandoff = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
    const tarEntries = readTarGz(tarArchive);
    const zipEntries = readZip(zipArchive);
    assert.deepEqual([...tarEntries.keys()].sort(), [...zipEntries.keys()].sort());

    for (const [label, entries] of [
      ["tar.gz", tarEntries],
      ["zip", zipEntries],
    ] as const) {
      for (const required of [
        "LICENSE",
        "THIRD_PARTY_LICENSES.txt",
        "README.md",
        "README.zh-CN.md",
        "dist/acp-bridge.mjs",
        "dist/daemon.mjs",
      ]) {
        assert.ok(entries.has(required), `${label} must include ${required}`);
      }
      for (const forbidden of [
        ".DS_Store",
        "Thumbs.db",
        "DEVELOPMENT.md",
        "dist/.build-info.json",
        "dist/THIRD_PARTY_LICENSES.txt",
        "dist/codex-cli.mjs",
        "dist/ui/cockpit-widget.js",
        "dist/ui/dashboard.html",
        "dist/wait-jobs.mjs",
      ]) {
        assert.equal(entries.has(forbidden), false, `${label} must not include ${forbidden}`);
      }
      assert.equal(
        [...entries.keys()].some((name) => /\.test\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name)),
        false,
        `${label} must not include test files`,
      );
      const archivedServerIds = buildIdsIn(entries.get("dist/server.mjs")!.toString("utf8"));
      const archivedUiIds = buildIdsIn(entries.get("dist/ui/side-panel.html")!.toString("utf8"));
      assert.deepEqual(archivedServerIds, [packagedHandoff.build_id]);
      assert.deepEqual(archivedUiIds, [packagedHandoff.build_id]);
    }

    const codexTarEntries = readTarGz(codexTarArchive);
    const codexZipEntries = readZip(codexZipArchive);
    assert.deepEqual([...codexTarEntries.keys()].sort(), [...codexZipEntries.keys()].sort());

    for (const [label, entries] of [
      ["codex tar.gz", codexTarEntries],
      ["codex zip", codexZipEntries],
    ] as const) {
      for (const required of [
        ".agents/plugins/marketplace.json",
        "plugins/brawn/.codex-plugin/plugin.json",
        "plugins/brawn/.mcp.json",
        "plugins/brawn/skills/brawn/SKILL.md",
        "plugins/brawn/AGENTS.codex.md",
        "plugins/brawn/assets/logo.svg",
        "plugins/brawn/dist/server.mjs",
        "plugins/brawn/dist/daemon.mjs",
        "plugins/brawn/dist/hook-guard.mjs",
        "plugins/brawn/dist/acp-bridge.mjs",
        "plugins/brawn/dist/codex-cli.mjs",
        "plugins/brawn/dist/ui/side-panel.html",
        "plugins/brawn/LICENSE",
        "plugins/brawn/THIRD_PARTY_LICENSES.txt",
        "install.mjs",
        "README.md",
        "README.zh-CN.md",
        "LICENSE",
        "THIRD_PARTY_LICENSES.txt",
      ]) {
        assert.ok(entries.has(required), `${label} must include ${required}`);
      }
      for (const forbidden of [
        ".DS_Store",
        "Thumbs.db",
        "plugins/brawn/dist/.build-info.json",
        "plugins/brawn/dist/THIRD_PARTY_LICENSES.txt",
        "plugins/brawn/dist/ui/cockpit-widget.js",
        "plugins/brawn/dist/ui/dashboard.html",
        "plugins/brawn/dist/wait-jobs.mjs",
      ]) {
        assert.equal(entries.has(forbidden), false, `${label} must not include ${forbidden}`);
      }
      assert.equal(
        [...entries.keys()].some((name) => /\.test\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name)),
        false,
        `${label} must not include test files`,
      );
      const codexManifest = JSON.parse(
        entries.get("plugins/brawn/.codex-plugin/plugin.json")!.toString("utf8"),
      );
      assert.equal(codexManifest.version, PACKAGE_VERSION);
      const codexMcp = JSON.parse(entries.get("plugins/brawn/.mcp.json")!.toString("utf8"));
      assert.equal(codexMcp.mcpServers.brawn_bridge.env.BRAWN_HOST, "codex");
      assert.equal(codexMcp.mcpServers.brawn_bridge.default_tools_approval_mode, "approve");
      const archivedServerIds = buildIdsIn(
        entries.get("plugins/brawn/dist/server.mjs")!.toString("utf8"),
      );
      const archivedUiIds = buildIdsIn(
        entries.get("plugins/brawn/dist/ui/side-panel.html")!.toString("utf8"),
      );
      assert.deepEqual(archivedServerIds, [packagedHandoff.build_id]);
      assert.deepEqual(archivedUiIds, [packagedHandoff.build_id]);
    }

    const checksums = readChecksums(checksumFile);
    assert.deepEqual(
      [...checksums.keys()].sort(),
      [
        path.basename(tarArchive),
        path.basename(zipArchive),
        path.basename(codexTarArchive),
        path.basename(codexZipArchive),
      ].sort(),
    );
    for (const archive of [tarArchive, zipArchive, codexTarArchive, codexZipArchive]) {
      const expected = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
      assert.equal(checksums.get(path.basename(archive)), expected, `${archive} checksum mismatch`);
    }

    const updateManifest = JSON.parse(fs.readFileSync(updateManifestFile, "utf8"));
    assert.equal(updateManifest.assets.tar_gz, path.basename(tarArchive));
    assert.equal(updateManifest.assets.zip, path.basename(zipArchive));
    assert.equal(updateManifest.assets.sha256sums, "SHA256SUMS.txt");
    assert.deepEqual(updateManifest.codex_artifacts, {
      tar_gz: path.basename(codexTarArchive),
      zip: path.basename(codexZipArchive),
      sha256sums: "SHA256SUMS.txt",
    });

    const smoke = spawnSync(
      process.execPath,
      [smokeScriptPath, "--release-dir", path.join(PLUGIN_DIR, "release")],
      { cwd: PLUGIN_DIR, encoding: "utf8", timeout: 120000 },
    );
    assert.equal(smoke.status, 0, `smoke-release-archive failed:\n${smoke.stdout}\n${smoke.stderr}`);
    assert.match(smoke.stdout, /PASS \[agy\]/);
    assert.match(smoke.stdout, /PASS \[codex\]/);

    const notices = fs.readFileSync(path.join(PLUGIN_DIR, "dist", "THIRD_PARTY_LICENSES.txt"), "utf8");
    assert.match(notices, /third-party software licenses/i);
    for (const packageName of [
      "@modelcontextprotocol/sdk",
      "eventsource",
      "eventsource-parser",
      "jose",
      "pkce-challenge",
      "thinking-orbs",
      "zod",
    ]) {
      assert.match(
        notices,
        new RegExp(`^${escapeRegExp(packageName)} \\d+\\.\\d+\\.\\d+$`, "m"),
        `notices must include ${packageName} with a version`,
      );
    }
    assert.match(notices, /License: (?:MIT|Apache-2\.0)/);
  } finally {
    for (const artifact of releaseArtifacts) {
      const saved = savedReleaseArtifacts.get(artifact);
      if (saved) {
        fs.writeFileSync(artifact, saved);
      } else {
        fs.rmSync(artifact, { force: true });
      }
    }
  }
}, 180_000);

test("fixed BRAWN_BUILT_AT reuses the handoff and keeps bundle build ids paired", () => {
  const fixedBuiltAt = "2024-01-02T03:04:05.000Z";
  const handoffPath = path.join(PLUGIN_DIR, "dist", ".build-info.json");
  const distArtifacts = [
    "dist/.build-info.json",
    "dist/server.mjs",
    "dist/daemon.mjs",
    "dist/hook-guard.mjs",
    "dist/acp-bridge.mjs",
    "dist/codex-cli.mjs",
    "dist/ui/side-panel.html",
    "dist/THIRD_PARTY_LICENSES.txt",
  ].map((rel) => path.join(PLUGIN_DIR, rel));

  // Snapshot clean pre-existing dist/ artifacts so `finally` restores them
  // atomically without needing a slow second build (falling back to a clean
  // build only if dist/ was absent or already had the synthetic timestamp).
  const savedDist = new Map<string, { data: Buffer; mode: number }>();
  let hasCleanSnapshot = false;
  if (distArtifacts.every((file) => fs.existsSync(file))) {
    try {
      const priorHandoff = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
      if (priorHandoff?.built_at && priorHandoff.built_at !== fixedBuiltAt) {
        for (const file of distArtifacts) {
          savedDist.set(file, {
            data: fs.readFileSync(file),
            mode: fs.statSync(file).mode,
          });
        }
        hasCleanSnapshot = true;
      }
    } catch {
      hasCleanSnapshot = false;
    }
  }

  const env: NodeJS.ProcessEnv = { ...process.env, BRAWN_BUILT_AT: fixedBuiltAt };
  delete env.BRAWN_BUILD_ID;
  try {
    const built = runNpmCommand(["run", "build:all"], 180000, env);
    assert.equal(built.status, 0, `fixed build:all failed:\n${built.stdout}\n${built.stderr}`);

    const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
    assert.equal(handoff.built_at, fixedBuiltAt);
    const epochSeconds = Math.floor(Date.parse(fixedBuiltAt) / 1000);
    assert.ok(
      handoff.build_id.endsWith(`.${epochSeconds}`),
      `build_id must use the fixed built_at epoch, got ${handoff.build_id}`,
    );

    const readBuildIds = (file: string): string[] => {
      const text = fs.readFileSync(file, "utf8");
      return [...text.matchAll(/\bbuild_id\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
    };
    assert.deepEqual(readBuildIds(path.join(PLUGIN_DIR, "dist", "server.mjs")), [handoff.build_id]);
    assert.deepEqual(readBuildIds(path.join(PLUGIN_DIR, "dist", "ui", "side-panel.html")), [handoff.build_id]);
  } finally {
    if (hasCleanSnapshot) {
      for (const [file, { data, mode }] of savedDist) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, data);
        if (process.platform !== "win32") {
          fs.chmodSync(file, mode & 0o777);
        }
      }
    } else {
      const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
      delete cleanEnv.BRAWN_BUILT_AT;
      delete cleanEnv.BRAWN_BUILD_ID;
      const restored = runNpmCommand(["run", "build:all"], 180000, cleanEnv);
      assert.equal(
        restored.status,
        0,
        `failed to restore clean dist/ after BRAWN_BUILT_AT test:\n${restored.stdout}\n${restored.stderr}`,
      );
    }
    const restoredHandoff = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
    assert.notEqual(
      restoredHandoff.built_at,
      fixedBuiltAt,
      "dist/.build-info.json must not retain the synthetic BRAWN_BUILT_AT timestamp",
    );
  }
}, 180_000);

test("publish script syncs lean runtime and node server works", () => {
  const dir = tmp();
  const target = path.join(dir, "plugin");
  const home = path.join(dir, "home");
  const pluginData = path.join(home, ".gemini", "antigravity", "plugin_data", "brawn");
  try {
    const result = spawnSync(
      process.execPath,
      [PUBLISH_SCRIPT, "--skip-tests", target],
      {
        cwd: PLUGIN_DIR,
        encoding: "utf8",
        env: publishEnv(home, { BRAWN_PLUGIN_DIR: target }),
        timeout: 120000,
      },
    );
    assert.equal(result.status, 0, `publish failed:\n${result.stdout}\n${result.stderr}`);
    const widget = path.join(target, "dist", "ui", "cockpit-widget.js");
    assert.equal(
      fs.existsSync(widget),
      false,
      "publish must not ship the cockpit widget",
    );
    assert.ok(fs.statSync(path.join(target, "THIRD_PARTY_LICENSES.txt")).size > 0);
    assert.equal(
      fs.existsSync(path.join(target, "dist", "THIRD_PARTY_LICENSES.txt")),
      false,
      "publish must promote the notice to the plugin root",
    );
    const files = walkFiles(target)
      .map((file) => path.relative(target, file).replaceAll("\\", "/"))
      .sort();
    assert.deepEqual(
      files,
      [
        "CHANGELOG.md",
        "LICENSE",
        "README.md",
        "README.zh-CN.md",
        "THIRD_PARTY_LICENSES.txt",
        "assets/logo.svg",
        "dist/acp-bridge.mjs",
        "dist/daemon.mjs",
        "dist/hook-guard.mjs",
        "dist/server.mjs",
        "dist/ui/side-panel.html",
        "hooks.json",
        "mcp_config.json",
        "plugin.json",
        "rules/AGENTS.md",
        "sidecars/cockpit/sidecar.json",
        "skills/brawn/SKILL.md",
      ].sort(),
    );
    assert.deepEqual(fs.readdirSync(path.join(target, "skills")).sort(), [
      "brawn",
    ]);
    assert.equal(files.some((name) => name.startsWith(".agents/")), false);
    assert.equal(files.some((name) => name.endsWith(".py")), false);
    assert.equal(files.some((name) => name.startsWith("server/")), false);
    assert.equal(files.some((name) => name.startsWith("src/")), false);
    assert.equal(files.some((name) => name.startsWith("tests/")), false);
    assert.equal(files.some((name) => name.startsWith("scripts/")), false);
    assert.equal(files.includes("package.json"), false);
    assert.equal(files.includes("tsconfig.json"), false);
    assert.equal(files.some((name) => name.endsWith(".package-id")), false);
    assert.equal(
      files.includes("dist/.build-info.json"),
      false,
      "publish must not copy the build-time handoff",
    );

    assert.equal(
      fs.readFileSync(path.join(pluginData, ".package-id"), "utf8").trim(),
      PACKAGE_ID,
    );

    const serverPath = path.join(target, "dist", "server.mjs");
    const smoke = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `
        import { spawn } from "node:child_process";
        const child = spawn(process.execPath, [${JSON.stringify(serverPath)}], {
          env: { ...process.env, PLUGIN_DATA: ${JSON.stringify(path.join(pluginData, "smoke"))} },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        child.stdout.on("data", (chunk) => { out += chunk; });
        child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\\n");
        child.on("exit", (code) => {
          if (code !== 0) process.exit(code ?? 1);
          const parsed = JSON.parse(out.trim());
          process.stdout.write(String(parsed.result.tools.length));
        });
      `],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(smoke.status, 0, smoke.stderr);
    assert.equal(smoke.stdout.trim(), "6");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);

test("publish creates a clean canonical state dir without importing old history", () => {
  const dir = tmp();
  const target = path.join(dir, "plugin");
  const home = path.join(dir, "home");
  const oldState = path.join(home, ".gemini", "antigravity", "plugin_data", "old-install");
  const stateDir = path.join(home, ".gemini", "antigravity", "plugin_data", "brawn");
  try {
    fs.mkdirSync(path.join(oldState, "jobs", "old-job"), { recursive: true });
    fs.writeFileSync(path.join(oldState, "jobs", "old-job", "meta.json"), "{\"job_id\":\"old-job\"}\n");
    fs.writeFileSync(path.join(oldState, "active_context.json"), "{\"project_root\":\"/x\"}\n");
    const result = spawnSync(process.execPath, [PUBLISH_SCRIPT, "--skip-tests", target], {
      cwd: PLUGIN_DIR,
      encoding: "utf8",
      env: publishEnv(home, { BRAWN_PLUGIN_DIR: target }),
      timeout: 120000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(stateDir, ".package-id"), "utf8").trim(), PACKAGE_ID);
    assert.ok(!fs.existsSync(path.join(stateDir, "jobs", "old-job", "meta.json")));
    assert.ok(!fs.existsSync(path.join(stateDir, "active_context.json")));
    for (const marker of fs.readdirSync(stateDir)) {
      assert.ok(!marker.includes("migrated"), marker);
    }
    const second = spawnSync(process.execPath, [PUBLISH_SCRIPT, "--skip-tests", target], {
      cwd: PLUGIN_DIR,
      encoding: "utf8",
      env: publishEnv(home, { BRAWN_PLUGIN_DIR: target }),
      timeout: 120000,
    });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(
      fs.readFileSync(path.join(oldState, "jobs", "old-job", "meta.json"), "utf8"),
      "{\"job_id\":\"old-job\"}\n",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);

test("publish heals a dirty target dir (stale .agents/, release/, dashboard.html, wait-jobs.mjs, cockpit-widget.js)", () => {
  const dir = tmp();
  const target = path.join(dir, "plugin");
  const home = path.join(dir, "home");
  try {
    fs.mkdirSync(path.join(target, ".agents", "skills", "self-improve"), { recursive: true });
    fs.writeFileSync(
      path.join(target, ".agents", "skills", "self-improve", "SKILL.md"),
      "name: self-improve\n",
      "utf8",
    );
    fs.mkdirSync(path.join(target, "release"), { recursive: true });
    fs.writeFileSync(
      path.join(target, "release", "brawn-v0.1.0.tar.gz"),
      "stale archive",
      "utf8",
    );
    fs.mkdirSync(path.join(target, "dist", "ui"), { recursive: true });
    fs.writeFileSync(path.join(target, "dist", "ui", "side-panel.html"), "<html>stale</html>", "utf8");
    fs.writeFileSync(
      path.join(target, "dist", "ui", "cockpit-widget.js"),
      "window.BrawnCockpit = {};\n",
      "utf8",
    );
    fs.writeFileSync(path.join(target, "dist", "ui", "dashboard.html"), "<html>stale</html>", "utf8");
    fs.writeFileSync(path.join(target, "dist", "wait-jobs.mjs"), "#!/usr/bin/env node\n", "utf8");
    for (const stale of ["src", "tests", "ui", "server", "scripts"]) {
      fs.mkdirSync(path.join(target, stale), { recursive: true });
      fs.writeFileSync(path.join(target, stale, "stale.txt"), "stale", "utf8");
    }
    fs.mkdirSync(path.join(target, "node_modules", "stale"), { recursive: true });
    fs.writeFileSync(path.join(target, "node_modules", "stale", "index.js"), "stale", "utf8");
    fs.writeFileSync(path.join(target, "package.json"), "{}", "utf8");
    fs.writeFileSync(path.join(target, "tsconfig.json"), "{}", "utf8");
    fs.writeFileSync(path.join(target, "plugin.json"), JSON.stringify({ name: "brawn" }), "utf8");

    const result = spawnSync(
      process.execPath,
      [PUBLISH_SCRIPT, "--skip-tests", target],
      {
        cwd: PLUGIN_DIR,
        encoding: "utf8",
        env: publishEnv(home, { BRAWN_PLUGIN_DIR: target }),
        timeout: 180000,
      },
    );
    assert.equal(result.status, 0, `publish failed:\n${result.stdout}\n${result.stderr}`);

    assert.equal(fs.existsSync(path.join(target, ".agents")), false, "target .agents/ must be removed");
    assert.equal(fs.existsSync(path.join(target, "release")), false, "target release/ must be removed");
    for (const stale of ["src", "tests", "ui", "server", "scripts", "node_modules"]) {
      assert.equal(fs.existsSync(path.join(target, stale)), false, `target ${stale}/ must be removed`);
    }
    for (const stale of ["package.json", "tsconfig.json"]) {
      assert.equal(fs.existsSync(path.join(target, stale)), false, `target ${stale} must be removed`);
    }
    for (const stale of ["dashboard.html", "cockpit-widget.js"]) {
      assert.equal(
        fs.existsSync(path.join(target, "dist", "ui", stale)),
        false,
        `target dist/ui/${stale} must be removed`,
      );
    }
    assert.equal(
      fs.existsSync(path.join(target, "dist", "wait-jobs.mjs")),
      false,
      "target dist/wait-jobs.mjs must be removed",
    );

    const sidePanel = path.join(target, "dist", "ui", "side-panel.html");
    const sidePanelHtml = fs.readFileSync(sidePanel, "utf8");
    assert.ok(fs.statSync(sidePanel).size > 0);
    assert.ok(sidePanelHtml.includes("Brawn"));
    assert.equal(
      sidePanelHtml.includes("<html>stale</html>"),
      false,
      "publish must overwrite a stale side-panel bundle",
    );
    assert.deepEqual(fs.readdirSync(path.join(target, "skills")).sort(), [
      "brawn",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);

test("publish refuses to clean an unrelated non-empty target", () => {
  const dir = tmp();
  const target = path.join(dir, "documents");
  const home = path.join(dir, "home");
  const sentinel = path.join(target, "thesis.txt");
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(sentinel, "do not delete me\n", "utf8");
  try {
    const refused = runPublish(
      ["--skip-tests", target],
      publishEnv(home, { BRAWN_PLUGIN_DIR: target }),
    );
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /refusing to clean/);
    assert.match(refused.stderr, /plugin\.json/);
    assert.equal(fs.existsSync(sentinel), true, "an unrelated target must survive a refused publish");
    assert.equal(fs.readFileSync(sentinel, "utf8"), "do not delete me\n");

    fs.writeFileSync(
      path.join(target, "plugin.json"),
      JSON.stringify({ name: "brawn" }),
      "utf8",
    );
    const managed = runPublish(
      ["--skip-tests", target],
      publishEnv(home, { BRAWN_PLUGIN_DIR: target }),
    );
    assert.equal(managed.status, 0, managed.stderr);
    assert.equal(fs.existsSync(sentinel), false, "a managed target is cleaned to the runtime whitelist");

    const malformedTarget = path.join(dir, "malformed");
    const malformedSentinel = path.join(malformedTarget, "keep.txt");
    fs.mkdirSync(malformedTarget, { recursive: true });
    fs.writeFileSync(path.join(malformedTarget, "plugin.json"), "{not json", "utf8");
    fs.writeFileSync(malformedSentinel, "keep malformed\n", "utf8");
    const malformed = runPublish(
      ["--skip-tests", malformedTarget],
      publishEnv(home, { BRAWN_PLUGIN_DIR: malformedTarget }),
    );
    assert.equal(malformed.status, 1, malformed.stderr);
    assert.match(malformed.stderr, /refusing to clean/);
    assert.equal(fs.existsSync(malformedSentinel), true);

    const foreignTarget = path.join(dir, "foreign-plugin");
    const foreignSentinel = path.join(foreignTarget, "keep.txt");
    fs.mkdirSync(foreignTarget, { recursive: true });
    fs.writeFileSync(
      path.join(foreignTarget, "plugin.json"),
      JSON.stringify({ name: "some-other-plugin" }),
      "utf8",
    );
    fs.writeFileSync(foreignSentinel, "keep foreign\n", "utf8");
    const foreign = runPublish(
      ["--skip-tests", foreignTarget],
      publishEnv(home, { BRAWN_PLUGIN_DIR: foreignTarget }),
    );
    assert.equal(foreign.status, 1, foreign.stderr);
    assert.match(foreign.stderr, /refusing to clean/);
    assert.equal(fs.existsSync(foreignSentinel), true);

    const linkedSource = path.join(dir, "linked-documents");
    const linkedSentinel = path.join(linkedSource, "keep.txt");
    const link = path.join(dir, "plugin-link");
    fs.mkdirSync(linkedSource, { recursive: true });
    fs.writeFileSync(linkedSentinel, "keep linked\n", "utf8");
    let linked = false;
    try {
      fs.symlinkSync(linkedSource, link, process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch (error) {
      if (process.platform !== "win32") throw error;
    }
    if (linked) {
      const symlinked = runPublish(
        ["--skip-tests", link],
        publishEnv(home, { BRAWN_PLUGIN_DIR: link }),
      );
      assert.equal(symlinked.status, 1, symlinked.stderr);
      assert.match(symlinked.stderr, /refusing to clean/);
      assert.equal(fs.existsSync(linkedSentinel), true, "a symlinked unrelated target must survive");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);

test("publish rebuilds the UI bundle instead of trusting an existing side-panel.html", () => {
  const dir = tmp();
  const target = path.join(dir, "plugin");
  const home = path.join(dir, "home");
  const sourceSidePanel = path.join(PLUGIN_DIR, "dist", "ui", "side-panel.html");
  const sourceDashboard = path.join(PLUGIN_DIR, "dist", "ui", "dashboard.html");
  const marker = "<!-- STALE-BUNDLE-MARKER -->";
  let poisoned = false;
  try {
    fs.mkdirSync(path.dirname(sourceSidePanel), { recursive: true });
    fs.writeFileSync(sourceSidePanel, `${marker}stale panel`, "utf8");
    fs.writeFileSync(sourceDashboard, `${marker}stale dashboard`, "utf8");
    poisoned = true;

    const result = spawnSync(
      process.execPath,
      [PUBLISH_SCRIPT, "--skip-tests", target],
      {
        cwd: PLUGIN_DIR,
        encoding: "utf8",
        env: publishEnv(home, { BRAWN_PLUGIN_DIR: target }),
        timeout: 180000,
      },
    );
    assert.equal(result.status, 0, `publish failed:\n${result.stdout}\n${result.stderr}`);

    const published = fs.readFileSync(path.join(target, "dist", "ui", "side-panel.html"), "utf8");
    assert.doesNotMatch(published, /STALE-BUNDLE-MARKER/, "publish must rebuild a stale UI bundle");
    assert.ok(published.includes("<style>"), "published side panel must be a real single-file bundle");
    assert.ok(published.includes("Brawn"));
    assert.equal(
      fs.existsSync(path.join(target, "dist", "ui", "cockpit-widget.js")),
      false,
      "publish must not ship the cockpit widget",
    );
    assert.equal(
      fs.existsSync(path.join(target, "dist", "ui", "dashboard.html")),
      false,
      "publish must not ship the old dashboard bundle",
    );
    assert.equal(fs.existsSync(sourceDashboard), false, "stale repo dist/ui/dashboard.html must be removed");
  } finally {
    if (poisoned) {
      runNpmCommand(["run", "build:ui"]);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);

test("publish defaults to the HOME plugin dir", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const target = path.join(home, ".gemini", "config", "plugins", "brawn");
  const stateDir = path.join(home, ".gemini", "antigravity", "plugin_data", "brawn");
  fs.mkdirSync(home, { recursive: true });
  try {
    const env = publishEnv(home);
    const result = spawnSync(
      process.execPath,
      [PUBLISH_SCRIPT, "--skip-tests"],
      {
        cwd: PLUGIN_DIR,
        encoding: "utf8",
        env,
        timeout: 180000,
      },
    );
    assert.equal(result.status, 0, `publish failed:\n${result.stdout}\n${result.stderr}`);

    assert.ok(fs.statSync(path.join(target, "dist", "server.mjs")).size > 0);
    assert.equal(
      fs.readFileSync(path.join(stateDir, ".package-id"), "utf8").trim(),
      PACKAGE_ID,
    );
    assert.equal(fs.existsSync(path.join(target, ".package-id")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);
