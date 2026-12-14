import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gunzipSync, inflateRawSync } from "node:zlib";
import * as context_monitor from "../../src/cockpit/context_monitor";
import * as jobs from "../../src/jobs/jobs";
import { CockpitHarness } from "../helpers/cockpitHarness";
import { SERVER_NAME, SERVER_VERSION, resolveStateDir } from "../../src/shared/constants";
import { evaluateHook } from "../../src/guard/hook_guard";
import { PACKAGE_ID } from "../../src/shared/constants";

/// <reference lib="dom" />
// Packaging contract for the pure TypeScript/Node runtime.
//
// Verifies manifests, MCP/stdio commands, bundle imports, publish end-to-end,
// and portable state overrides, including that no stray script artifacts ship.



type Dict = Record<string, any>;

const PLUGIN_DIR = path.resolve(".");
const PUBLISH_SCRIPT = path.join(PLUGIN_DIR, "scripts", "publish.mjs");
const PUBLISH_WRAPPER = path.join(PLUGIN_DIR, "scripts", "publish.sh");

function loadJson(name: string): Dict {
  return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, name), "utf8"));
}

const PACKAGE_VERSION = String(loadJson("package.json").version);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-brand-"));
}

function withEnv<T>(values: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = values[key];
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function runNpmCommand(
  args: string[],
  timeout = 180000,
  env: NodeJS.ProcessEnv = process.env,
) {
  const options = { cwd: PLUGIN_DIR, encoding: "utf8" as const, timeout, shell: false, env };
  if (process.platform !== "win32") return spawnSync("npm", args, options);
  const execPath = process.env.npm_execpath;
  if (execPath && /\.(?:c?js|mjs)$/i.test(execPath)) {
    return spawnSync(process.execPath, [execPath, ...args], options);
  }
  return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm.cmd", ...args], options);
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
    timeout: 30000,
  });
}

function toggleCase(value: string): string {
  return value.replace(/[a-zA-Z]/g, (character) =>
    character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase(),
  );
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

function readTarGz(archive: string): Map<string, Buffer> {
  const tar = gunzipSync(fs.readFileSync(archive));
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    if (tar[offset] === 0) break;
    const name = tar.toString("utf8", offset, offset + 100).replace(/\0.*$/, "");
    const prefix = tar.toString("utf8", offset + 345, offset + 500).replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = Number.parseInt(
      tar.toString("ascii", offset + 124, offset + 136).replace(/\0.*$/, "").trim(),
      8,
    );
    offset += 512;
    entries.set(fullName, tar.subarray(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  return entries;
}

function readZip(archive: string): Map<string, Buffer> {
  const buffer = fs.readFileSync(archive);
  let end = -1;
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65_557); index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      end = index;
      break;
    }
  }
  assert.ok(end >= 0, "ZIP end-of-central-directory record must exist");
  const entries = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let entry = 0; entry < entries; entry += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50, "valid ZIP central directory");
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    files.set(name, method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed));
    offset += 46 + nameLength + extraLength + commentLength;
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

// ---------------------------------------------------------------------------
// Manifests
// ---------------------------------------------------------------------------

test("Antigravity sidecar manifest launches the daemon root UI", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, "sidecars", "cockpit", "sidecar.json"), "utf8"),
  );
  assert.equal(manifest.command, "node");
  assert.deepEqual(manifest.args, ["../../dist/daemon.mjs"]);
  assert.equal(manifest.restart_policy, "always");
  assert.equal(manifest.display_name, "Brawn");
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.agent_permissions.allows_user_interactions, false);
  assert.equal(manifest.ui_config.views[0].path, "/");
  assert.equal(
    manifest.ui_config.views[0].entrypoint,
    "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
  );
  assert.equal(manifest.ui_config.views[0].title, "Brawn");
});

test("plugin manifest", () => {
  const manifest = loadJson("plugin.json");
  assert.equal(manifest.name, "brawn");
  assert.match(manifest.name, /^[a-z0-9-]+$/);
  assert.equal(manifest.displayName, "Brawn");
  assert.equal(manifest.version, PACKAGE_VERSION);
  assert.equal(manifest.logo, "assets/logo.svg");
  // The user-facing description is positioning copy: it names the product and
  // the host, and deliberately does not repeat the reverse-DNS package id.
  assert.match(manifest.description, /orchestration layer for Antigravity/i);
  assert.match(manifest.description, /local coding agents/i);
  assert.equal(manifest.suggestedPrompts.length, 3);
  assert.ok(manifest.suggestedPrompts.every((prompt: string) => prompt.includes("Brawn")));
  assert.ok(manifest.suggestedPrompts.some((prompt: string) => prompt.includes("Brawn")));
  assert.ok(!JSON.stringify(manifest).includes("open_context_monitor"));
  assert.ok(
    !manifest.suggestedPrompts.some((prompt: string) => /Context & Usage monitor/i.test(prompt)),
  );
});

test("logo is standalone svg", () => {
  const logo = path.join(PLUGIN_DIR, "assets", "logo.svg");
  assert.ok(fs.statSync(logo).isFile());
  const text = fs.readFileSync(logo, "utf8");
  assert.ok(text.includes("<svg"));
  assert.ok(text.includes('viewBox="0 0 128 128"'));
  assert.ok(text.includes('xmlns="http://www.w3.org/2000/svg"'));
  assert.doesNotMatch(text, /<rect[^>]*fill="#(?:fff|000|ffffff|000000)"/);
  assert.ok(!text.includes("<image"));
  assert.ok(!text.replace('xmlns="http://www.w3.org/2000/svg"', "").includes("http://"));
});

test("mcp config server key and node command", () => {
  const config = loadJson("mcp_config.json");
  assert.deepEqual(Object.keys(config.mcpServers), ["brawn_bridge"]);
  const bridge = config.mcpServers.brawn_bridge;
  assert.equal(bridge.command, "node");
  assert.deepEqual(bridge.args, ["${PLUGIN_ROOT}/dist/server.mjs"]);
  assert.ok(!("env" in bridge));
});

test("hooks use brawn node guard", () => {
  const hooks = loadJson("hooks.json");
  assert.deepEqual(Object.keys(hooks), ["brawn-agy-guard"]);
  const guard = hooks["brawn-agy-guard"];
  assert.equal(guard.enabled, true);
  const command = guard.PreToolUse[0].hooks[0].command;
  assert.equal(command, "node ./dist/hook-guard.mjs");
  assert.ok(!command.includes(".py"));
  // The guard must observe native Orchestrator surfaces as well as Brawn's
  // own tool set, otherwise conflicts with /swarm or run_workflow go unseen.
  for (const tool of [
    "swarm",
    "run_workflow",
    "invoke_subagent",
    "read_board",
    "swarm_wait",
    "post_board",
  ]) {
    assert.ok(
      guard.PreToolUse[0].matcher.split("|").includes(tool),
      `PreToolUse matcher must observe ${tool}`,
    );
  }
  // AGY rejects the whole hooks file when a handler is malformed ("command
  // hook must specify 'command'"), which silently disables PreToolUse too.
  // Stop handlers are a flat list, not PreToolUse's matcher/hooks grouping.
  assert.equal(guard.Stop.length, 1);
  assert.equal(guard.Stop[0].type, "command");
  assert.equal(guard.Stop[0].command, "node ./dist/hook-guard.mjs");
  assert.equal(guard.Stop[0].hooks, undefined);
});

test("ui package manifest and lock", () => {
  const pkg = loadJson("ui/package.json");
  const lock = loadJson("ui/package-lock.json");
  assert.equal(pkg.name, PACKAGE_ID);
  assert.ok(pkg.description.includes(PACKAGE_ID));
  assert.equal(lock.name, PACKAGE_ID);
  assert.equal(lock.packages[""].name, PACKAGE_ID);
  assert.equal(lock.packages[""].version, pkg.version);
});

test("package brand exports", () => {
  const pkg = loadJson("package.json");
  assert.equal(pkg.name, PACKAGE_ID);
  assert.ok(pkg.description.includes(PACKAGE_ID));
  assert.equal(pkg.version, PACKAGE_VERSION);
  assert.equal(pkg.engines.node, "^20.19.0 || >=22.12.0");
  const uiPkg = loadJson("ui/package.json");
  assert.equal(uiPkg.name, PACKAGE_ID);
});

// ---------------------------------------------------------------------------
// Server branding
// ---------------------------------------------------------------------------

test("single-source version stays consistent across manifests and bundles", () => {
  const pkg = loadJson("package.json");
  const plugin = loadJson("plugin.json");
  const uiPkg = loadJson("ui/package.json");
  assert.equal(plugin.version, pkg.version);
  assert.equal(uiPkg.version, pkg.version);
  assert.equal(SERVER_VERSION, pkg.version);

  const shell = fs.readFileSync(path.join(PLUGIN_DIR, "ui", "src", "app", "shell.ts"), "utf8");
  assert.match(shell, /__BRAWN_APP_VERSION__/);
  assert.doesNotMatch(shell, /version:\s*"\d+\.\d+\.\d+"/);

  const uiBuild = fs.readFileSync(path.join(PLUGIN_DIR, "ui", "build.mjs"), "utf8");
  assert.match(uiBuild, /__BRAWN_APP_VERSION__/);
  assert.match(uiBuild, /packageJson\.version/);

  const handoff = loadJson("dist/.build-info.json");
  assert.equal(handoff.version, pkg.version);
  const bundle = fs.readFileSync(path.join(PLUGIN_DIR, "dist", "ui", "side-panel.html"), "utf8");
  assert.ok(!bundle.includes('"0.3.0"'), "the UI bundle must not carry a stray app version");
  assert.ok(
    bundle.includes(`version:"${pkg.version}"`) || bundle.includes(`version: "${pkg.version}"`),
    "the UI bundle must carry the package version",
  );
});





test("built bundle has no legacy branding and no external imports", () => {
  const bundle = path.join(PLUGIN_DIR, "dist", "ui", "side-panel.html");
  assert.ok(fs.statSync(bundle).isFile());
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "dist", "ui", "dashboard.html")), false);
  const text = fs.readFileSync(bundle, "utf8");
  assert.doesNotMatch(text, /local[ _-]?executors/i);
  assert.ok(text.includes("Brawn"));
  assert.ok(!/<script\b[^>]*\bsrc\s*=\s*["']?https?:\/\//i.test(text));
  assert.ok(!/<link\b[^>]*\bhref\s*=\s*["']?https?:\/\//i.test(text));
});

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
  const releaseScript = fs.readFileSync(releaseScriptPath, "utf8");
  const verificationCommands = releaseScript
    .split("\n")
    .filter((line) => line.includes("runNpm("))
    .map((line) => [...line.matchAll(/"([^"]+)"/g)].map((match) => match[1]).filter((value) => value !== "run").pop())
    .filter((value): value is string => Boolean(value));
  const fullGate = verificationCommands.slice(verificationCommands.indexOf("typecheck"));
  assert.deepEqual(
    fullGate,
    ["typecheck", "build:all", "test", "build:all"],
    "package-release must rebuild runtime and UI after the test step",
  );
  assert.match(
    releaseScript,
    /Building runtime and UI \(tests skipped\)[\s\S]{0,200}runNpm\(\["run", "build:all"\]\)/,
    "package-release --skip-tests must still rebuild runtime and UI",
  );
  assert.match(releaseScript, /writeThirdPartyLicenses/);

  const wrapper = fs.readFileSync(path.join(PLUGIN_DIR, "scripts", "package-release.sh"), "utf8");
  assert.ok(wrapper.includes('exec node "$(cd "$(dirname "$0")" && pwd)/package-release.mjs" "$@"'));
  assert.ok(
    wrapper.split(/\r?\n/).filter((line) => line.trim().length > 0).length <= 4,
    "package-release.sh must remain a minimal wrapper",
  );

  const tarArchive = path.join(PLUGIN_DIR, "release", `brawn-v${PACKAGE_VERSION}.tar.gz`);
  const zipArchive = path.join(PLUGIN_DIR, "release", `brawn-v${PACKAGE_VERSION}.zip`);
  const checksumFile = path.join(PLUGIN_DIR, "release", "SHA256SUMS.txt");
  const updateManifestFile = path.join(PLUGIN_DIR, "release", "update-manifest.json");
  const releaseArtifacts = [tarArchive, zipArchive, checksumFile, updateManifestFile];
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
      for (const required of ["LICENSE", "THIRD_PARTY_LICENSES.txt", "README.md", "README.zh-CN.md"]) {
        assert.ok(entries.has(required), `${label} must include ${required}`);
      }
      for (const forbidden of [
        ".DS_Store",
        "Thumbs.db",
        "DEVELOPMENT.md",
        "dist/.build-info.json",
        "dist/THIRD_PARTY_LICENSES.txt",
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
      const serverIds = buildIdsIn(entries.get("dist/server.mjs")!.toString("utf8"));
      const uiIds = buildIdsIn(entries.get("dist/ui/side-panel.html")!.toString("utf8"));
      assert.deepEqual(serverIds, [packagedHandoff.build_id]);
      assert.deepEqual(uiIds, [packagedHandoff.build_id]);
    }

    const checksums = readChecksums(checksumFile);
    assert.deepEqual(
      [...checksums.keys()].sort(),
      [path.basename(tarArchive), path.basename(zipArchive)].sort(),
    );
    for (const archive of [tarArchive, zipArchive]) {
      const expected = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
      assert.equal(checksums.get(path.basename(archive)), expected, `${archive} checksum mismatch`);
    }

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

test("build and packaging require the daemon bundle", () => {
  const build = fs.readFileSync(path.join(PLUGIN_DIR, "scripts", "build.mjs"), "utf8");
  assert.ok(!build.includes("Skipping"), "missing entrypoints must fail the build");
  assert.match(build, /required entrypoint is missing/);

  const release = fs.readFileSync(
    path.join(PLUGIN_DIR, "scripts", "package-release.mjs"),
    "utf8",
  );
  assert.ok(
    (release.match(/"dist\/daemon\.mjs"/g) ?? []).length >= 2,
    "both release required-file lists must include dist/daemon.mjs",
  );

  const publish = fs.readFileSync(path.join(PLUGIN_DIR, "scripts", "publish.mjs"), "utf8");
  assert.match(publish, /"dist\/daemon\.mjs"/);
});

test("package-release rejects a release tag that does not match the package version", () => {
  const releaseScriptPath = path.join(PLUGIN_DIR, "scripts", "package-release.mjs");
  const mismatch = spawnSync(
    process.execPath,
    [releaseScriptPath, "--skip-tests", "--tag", `v${PACKAGE_VERSION}-mismatch`],
    { cwd: PLUGIN_DIR, encoding: "utf8", timeout: 30000 },
  );
  assert.equal(mismatch.status, 1, mismatch.stderr);
  assert.match(mismatch.stderr, /release tag .* does not match package version/);

  const envMismatch = spawnSync(
    process.execPath,
    [releaseScriptPath, "--skip-tests"],
    {
      cwd: PLUGIN_DIR,
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, GITHUB_REF_NAME: "v999.0.0" },
    },
  );
  assert.equal(envMismatch.status, 1, envMismatch.stderr);
  assert.match(envMismatch.stderr, /release tag v999\.0\.0 does not match package version/);

  const actionsEnv: NodeJS.ProcessEnv = { ...process.env, GITHUB_ACTIONS: "true" };
  delete actionsEnv.GITHUB_REF_NAME;
  const actionsMissingTag = spawnSync(
    process.execPath,
    [releaseScriptPath, "--skip-tests"],
    { cwd: PLUGIN_DIR, encoding: "utf8", timeout: 30000, env: actionsEnv },
  );
  assert.equal(actionsMissingTag.status, 1, actionsMissingTag.stderr);
  assert.match(actionsMissingTag.stderr, /GITHUB_ACTIONS=true requires --tag/);
});

test("fixed BRAWN_BUILT_AT reuses the handoff and keeps bundle build ids paired", () => {
  const fixedBuiltAt = "2024-01-02T03:04:05.000Z";
  const env: NodeJS.ProcessEnv = { ...process.env, BRAWN_BUILT_AT: fixedBuiltAt };
  delete env.BRAWN_BUILD_ID;
  const built = runNpmCommand(["run", "build:all"], 180000, env);
  assert.equal(built.status, 0, `fixed build:all failed:\n${built.stdout}\n${built.stderr}`);

  const handoff = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, "dist", ".build-info.json"), "utf8"),
  );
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
});

test("dist mjs bundles contain zero non-node imports", () => {
  const dist = path.join(PLUGIN_DIR, "dist");
  const files = fs.readdirSync(dist).filter((name) => name.endsWith(".mjs")).sort();
  assert.deepEqual(files, ["daemon.mjs", "hook-guard.mjs", "server.mjs"]);
  for (const name of files) {
    const filePath = path.join(dist, name);
    const text = fs.readFileSync(filePath, "utf8");
    const specifiers: string[] = [];
    for (const match of text.matchAll(/(?:^|[;\s])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g)) {
      specifiers.push(match[1]);
    }
    for (const match of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
      specifiers.push(match[1]);
    }
    for (const specifier of specifiers) {
      assert.match(specifier, /^node:/, `${name} imports non-builtin ${specifier}`);
    }
    const requires = [...text.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map(
      (match) => match[1],
    );
    for (const specifier of requires) {
      assert.match(specifier, /^node:/, `${name} requires non-builtin ${specifier}`);
    }
  }
});

test("no python runtime source remains", () => {
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "server")), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "scripts", "hook-guard.py")), false);
  const pytest = fs.readdirSync(path.join(PLUGIN_DIR, "tests")).filter((name) => name.endsWith(".py"));
  assert.deepEqual(pytest, []);
});

test("no legacy local-executors or hardcoded /Users/<username> paths remain", () => {
  const roots = ["src", "scripts", "rules", "skills", "dist"].map((name) =>
    path.join(PLUGIN_DIR, name),
  );
  const files = [
    ...roots.flatMap((root) => walkFiles(root)),
    ...["README.md", "package.json", "plugin.json", "mcp_config.json", "hooks.json", "ui/package.json"].map(
      (name) => path.join(PLUGIN_DIR, name),
    ),
  ];
  for (const file of files) {
    // Test files are not shipped and legitimately assert that these markers are
    // absent; only the shipping surface has to be free of them.
    if (/\.test\.ts$/.test(file)) {
      continue;
    }
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const relative = path.relative(PLUGIN_DIR, file);
    assert.doesNotMatch(text, /local[ _-]?executors/i, relative);
    assert.doesNotMatch(text, /LOCAL_EXECUTORS_/, relative);
    assert.doesNotMatch(text, /\/Users\/[A-Za-z0-9._-]+/, relative);
  }
});

// ---------------------------------------------------------------------------
// Canonical environment overrides
// ---------------------------------------------------------------------------

test("state dir honours BRAWN_STATE_DIR", () => {
  const dir = tmp();
  try {
    withEnv(
      { PLUGIN_DATA: "${PLUGIN_DATA}", BRAWN_STATE_DIR: dir },
      () => assert.equal(resolveStateDir(), fs.realpathSync.native(dir)),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PLUGIN_DATA wins over BRAWN_STATE_DIR", () => {
  const primary = tmp();
  const secondary = tmp();
  try {
    withEnv(
      { PLUGIN_DATA: primary, BRAWN_STATE_DIR: secondary },
      () => assert.equal(resolveStateDir(), fs.realpathSync.native(primary)),
    );
  } finally {
    fs.rmSync(primary, { recursive: true, force: true });
    fs.rmSync(secondary, { recursive: true, force: true });
  }
});


test("worktree branch prefix", () => {
  // The branch is named by the real dispatcher (not the `jobs.ts` re-export
  // facade), so this assertion must read the implementation that creates it.
  const dispatch = fs.readFileSync(path.join(PLUGIN_DIR, "src", "jobs", "dispatch.ts"), "utf8");
  const gitOps = fs.readFileSync(path.join(PLUGIN_DIR, "src", "jobs", "git_ops.ts"), "utf8");
  assert.match(dispatch, /`brawn\/\$\{jobId\}`/);
  assert.match(dispatch, /createWorktree\(\s*baseCwd,\s*wtRoot,\s*branchName/);
  assert.match(gitOps, /export function createWorktree\(/);
  assert.ok(!dispatch.includes("local-exec/${jobId}"));
  assert.ok(!gitOps.includes("local-exec/${jobId}"));
});

test("dispatch advertises no wait command", async () => {
  const dir = tmp();
  try {
    const pluginRoot = path.join(dir, "plugin");
    const projectDir = path.join(dir, "project");
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const manager = new jobs.JobManager(path.join(dir, "state"), {
      pluginRoot,
      buildCliCommand: () => [[process.execPath, "-e", ""], null],
    });
    assert.equal(manager.stateDir, fs.realpathSync.native(path.join(dir, "state")));
    const dispatched = manager.dispatchTask({
      executor: "codex",
      prompt: "wait command",
      cwd: projectDir,
    });
    assert.equal(dispatched.end_your_turn, true);
    assert.equal(dispatched.wait_command, undefined);
    await manager.waitOrPoll([dispatched.job_id], 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// State dir init
// ---------------------------------------------------------------------------

test("ensure state dir writes package id", () => {
  const dir = tmp();
  try {
    const target = path.join(dir, "state");
    jobs.ensureStateDir(target);
    assert.equal(fs.readFileSync(path.join(target, ".package-id"), "utf8").trim(), PACKAGE_ID);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("context monitor default state dir", () => {
  withEnv(
    { PLUGIN_DATA: "", BRAWN_STATE_DIR: "" },
    () => {
      const fresh = new context_monitor.ContextMonitor({
        antigravityDir: "/tmp/agy-brand-test",
        pluginsDir: "/tmp/agy-brand-plugins",
      });
      assert.equal(fresh.stateDir, path.resolve("/tmp/agy-brand-test", "plugin_data", "brawn"));
    },
  );
});

test("context monitor honours BRAWN_STATE_DIR", () => {
  const dir = tmp();
  try {
    const custom = path.join(dir, "custom-state");
    withEnv(
      { PLUGIN_DATA: "", BRAWN_STATE_DIR: custom },
      () => {
        const monitor = new context_monitor.ContextMonitor({
          antigravityDir: path.join(dir, "agy"),
          pluginsDir: path.join(dir, "plugins"),
        });
        assert.equal(monitor.stateDir, custom);
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function seedMonitorJob(root: string, jobId: string, tokens: number, created = 1_700_000_000): void {
  const jobDir = path.join(root, "jobs", jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, "meta.json"),
    JSON.stringify({
      job_id: jobId,
      executor: "codex",
      role: "implementer",
      mode: "workspace_write",
      status: "completed",
      created_at: created,
      finished_at: created + 100,
      exit_code: 0,
      session_id: `s-${jobId}`,
      telemetry: { total_tokens: tokens, input_tokens: tokens },
    }),
    "utf8",
  );
}

test("context monitor scans only its configured job directory", () => {
  const dir = tmp();
  try {
    const agy = path.join(dir, "antigravity");
    const plugins = path.join(dir, "plugins");
    const primary = path.join(agy, "plugin_data", "brawn");
    const other = path.join(dir, "other-state");
    fs.mkdirSync(path.join(primary, "jobs"), { recursive: true });
    fs.mkdirSync(path.join(other, "jobs"), { recursive: true });
    seedMonitorJob(primary, "new-job", 1000);
    seedMonitorJob(other, "old-job", 2000);
    seedMonitorJob(other, "new-job", 999_999);
    withEnv(
      { PLUGIN_DATA: "", BRAWN_STATE_DIR: "" },
      () => {
        const monitor = new context_monitor.ContextMonitor({
          antigravityDir: agy,
          pluginsDir: plugins,
          stateDir: primary,
        });
        const seen = Object.fromEntries(
          (monitor as any)._scanJobs().map((job: Dict) => [job.job_id, job]),
        );
        assert.deepEqual(new Set(Object.keys(seen)), new Set(["new-job"]));
        assert.equal(seen["new-job"].telemetry.total_tokens, 1000);
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit state dir stays isolated", () => {
  const dir = tmp();
  try {
    const agy = path.join(dir, "antigravity");
    const plugins = path.join(dir, "plugins");
    const other = path.join(dir, "other-state");
    seedMonitorJob(other, "old-job", 1, 1);
    const explicit = path.join(dir, "custom-state");
    fs.mkdirSync(path.join(explicit, "jobs"), { recursive: true });
    const monitor = new context_monitor.ContextMonitor({
      antigravityDir: agy,
      pluginsDir: plugins,
      stateDir: explicit,
    });
    assert.deepEqual((monitor as any)._scanJobs(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Publish script (end to end into a temp plugin dir)
// ---------------------------------------------------------------------------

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
        "dist/daemon.mjs",
        "dist/hook-guard.mjs",
        "dist/server.mjs",
        "dist/ui/side-panel.html",
        "hooks.json",
        "mcp_config.json",
        "plugin.json",
        "rules/AGENTS.md",
        "sidecars/cockpit/sidecar.json",
        "skills/delegate-and-review/SKILL.md",
        "skills/brawn/SKILL.md",
      ].sort(),
    );
    // Only user-level skills ship; `.agents/` is project-level and must never
    // be distributed into the plugin install directory.
    assert.deepEqual(fs.readdirSync(path.join(target, "skills")).sort(), [
      "brawn",
      "delegate-and-review",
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

    // .package-id lives in the state dir, not the plugin payload.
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
    // A second publish is idempotent and still leaves old history untouched.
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
    // Simulate an install left behind by an older publish / hand copy. rsync
    // `--exclude` never touches pre-existing destination entries, so publish
    // must delete these explicitly.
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

    // Stale project-level / build-output trees are gone.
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

    // …and the freshly built single artifact is what remains.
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
      "delegate-and-review",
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

    // A target that identifies itself as a Brawn install may be healed.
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
    // Poison the *source* bundle (a target-only fixture would be overwritten by
    // rsync either way) and drop the stale duplicate beside it. Publishing
    // must rebuild the UI instead of trusting the existing side-panel.html.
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
    // The repo-side stale bundle is cleared too, so the next checkout stays clean.
    assert.equal(fs.existsSync(sourceDashboard), false, "stale repo dist/ui/dashboard.html must be removed");
  } finally {
    // Leave the repo's own bundle freshly built, never poisoned, for later tests.
    if (poisoned) {
      runNpmCommand(["run", "build:ui"]);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);

test("publish wrapper and package script delegate to the Node publisher", () => {
  const wrapper = fs.readFileSync(PUBLISH_WRAPPER, "utf8");
  assert.ok(
    wrapper.includes('exec node "$(cd "$(dirname "$0")" && pwd)/publish.mjs" "$@"'),
    "publish.sh must stay a thin wrapper around publish.mjs",
  );
  assert.ok(
    wrapper.split(/\r?\n/).filter((line) => line.trim().length > 0).length <= 4,
    "publish.sh must remain a minimal wrapper",
  );

  const packageJson = loadJson("package.json");
  assert.equal(packageJson.scripts["publish:local"], "node scripts/publish.mjs");

  // The Node publisher must stay self-contained: built-in modules only, no
  // rsync/bash dependency, and no stray bytecode artifacts.
  const source = fs.readFileSync(PUBLISH_SCRIPT, "utf8");
  assert.doesNotMatch(source, /\brsync\b/);
  assert.doesNotMatch(source, /\.pyc?\b|__pycache__/);
  for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
    assert.ok(match[1].startsWith("node:"), `publish.mjs must only import built-ins, found ${match[1]}`);
  }

  if (process.platform !== "win32") {
    const dir = tmp();
    const home = path.join(dir, "home");
    fs.mkdirSync(home, { recursive: true });
    try {
      const help = spawnSync(PUBLISH_WRAPPER, ["--help"], {
        cwd: PLUGIN_DIR,
        encoding: "utf8",
        env: publishEnv(home),
        timeout: 30000,
      });
      assert.equal(help.status, 0, `wrapper --help failed:\n${help.stdout}\n${help.stderr}`);
      assert.match(help.stdout, /Usage:/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("publish defaults to the HOME plugin dir through the wrapper", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const target = path.join(home, ".gemini", "config", "plugins", "brawn");
  const stateDir = path.join(home, ".gemini", "antigravity", "plugin_data", "brawn");
  fs.mkdirSync(home, { recursive: true });
  try {
    const env = publishEnv(home);
    const useWrapper = process.platform !== "win32";
    const result = spawnSync(
      useWrapper ? PUBLISH_WRAPPER : process.execPath,
      useWrapper ? ["--skip-tests"] : [PUBLISH_SCRIPT, "--skip-tests"],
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

test("publish refuses root, home, and trailing-slash HOME without deleting anything", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const sentinel = path.join(home, "keep.txt");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(sentinel, "keep me", "utf8");
  try {
    const root = path.parse(process.cwd()).root;
    const rootResult = runPublish(["--skip-tests", root], publishEnv(home));
    assert.equal(rootResult.status, 1, rootResult.stderr);
    assert.match(rootResult.stderr, /filesystem root/);

    const homeResult = runPublish(["--skip-tests", home], publishEnv(home));
    assert.equal(homeResult.status, 1, homeResult.stderr);
    assert.match(homeResult.stderr, /home directory/);

    const trailingHome = home + path.sep;
    const trailingResult = runPublish(["--skip-tests", trailingHome], publishEnv(trailingHome));
    assert.equal(trailingResult.status, 1, trailingResult.stderr);
    assert.match(trailingResult.stderr, /home directory/);

    const homeCaseVariant = toggleCase(home);
    if (homeCaseVariant !== home && fs.existsSync(homeCaseVariant)) {
      const caseResult = runPublish(["--skip-tests", homeCaseVariant], publishEnv(homeCaseVariant));
      assert.equal(caseResult.status, 1, caseResult.stderr);
      assert.match(caseResult.stderr, /home directory/);
    }

    assert.equal(fs.existsSync(sentinel), true, "a refused publish must not delete the home directory");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("publish refuses the source checkout, its ancestors, and its subdirectories", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const marker = path.join(PLUGIN_DIR, "plugin.json");
  try {
    const env = publishEnv(home);
    const targets = [
      PLUGIN_DIR,
      path.dirname(PLUGIN_DIR),
      path.join(PLUGIN_DIR, "src"),
      path.join(PLUGIN_DIR, "dist"),
    ];
    for (const target of targets) {
      const result = runPublish(["--skip-tests", target], env);
      assert.equal(result.status, 1, `${target}\n${result.stderr}`);
      assert.match(result.stderr, /source checkout/);
      assert.equal(fs.existsSync(marker), true, `${target} must not delete the checkout`);
    }

    const link = path.join(dir, "repo-link");
    let linked = false;
    try {
      fs.symlinkSync(PLUGIN_DIR, link, process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch (error) {
      if (process.platform !== "win32") throw error;
    }
    if (linked) {
      const linkResult = runPublish(["--skip-tests", link], env);
      assert.equal(linkResult.status, 1, linkResult.stderr);
      assert.match(linkResult.stderr, /source checkout/);
      assert.equal(fs.existsSync(marker), true, "a symlinked checkout must not be deleted");
    }

    const caseVariant = toggleCase(PLUGIN_DIR);
    if (caseVariant !== PLUGIN_DIR && fs.existsSync(caseVariant)) {
      const caseResult = runPublish(["--skip-tests", caseVariant], env);
      assert.equal(caseResult.status, 1, caseResult.stderr);
      assert.match(caseResult.stderr, /source checkout/);
      assert.equal(fs.existsSync(marker), true, "a case-variant checkout must not be deleted");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("publish refuses STATE_DIR and its neighbors without deleting state", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const stateDir = path.join(home, ".gemini", "antigravity", "plugin_data", "brawn");
  const stateSentinel = path.join(stateDir, "jobs", "keep.json");
  fs.mkdirSync(path.dirname(stateSentinel), { recursive: true });
  fs.writeFileSync(stateSentinel, "{\"job_id\":\"keep\"}\n", "utf8");
  try {
    const env = publishEnv(home);
    for (const target of [stateDir, path.join(stateDir, "jobs"), path.join(home, ".gemini", "antigravity")]) {
      const result = runPublish(["--skip-tests", target], env);
      assert.equal(result.status, 1, `${target}\n${result.stderr}`);
      assert.match(result.stderr, /state directory/);
      assert.equal(fs.existsSync(stateSentinel), true, `${target} must not delete job state`);
    }

    const customState = path.join(dir, "custom-state");
    const customSentinel = path.join(customState, "jobs", "keep.json");
    fs.mkdirSync(path.dirname(customSentinel), { recursive: true });
    fs.writeFileSync(customSentinel, "{\"job_id\":\"custom\"}\n", "utf8");
    const customResult = runPublish(
      ["--skip-tests", customState],
      publishEnv(home, { BRAWN_STATE_DIR: customState }),
    );
    assert.equal(customResult.status, 1, customResult.stderr);
    assert.match(customResult.stderr, /state directory/);
    assert.equal(fs.existsSync(customSentinel), true, "BRAWN_STATE_DIR must stay protected");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("publish wrapper forwards non-zero exit codes", (ctx) => {
  if (process.platform === "win32") {
    ctx.skip(); // the bash wrapper is POSIX-only
    return;
  }
  const dir = tmp();
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  try {
    const env = publishEnv(home);
    const unknown = spawnSync(PUBLISH_WRAPPER, ["--unknown-flag"], {
      cwd: PLUGIN_DIR,
      encoding: "utf8",
      env,
      timeout: 30000,
    });
    assert.equal(unknown.status, 2, unknown.stderr);
    assert.match(unknown.stderr, /Unknown option/);

    const refused = spawnSync(PUBLISH_WRAPPER, ["--skip-tests", PLUGIN_DIR], {
      cwd: PLUGIN_DIR,
      encoding: "utf8",
      env,
      timeout: 30000,
    });
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /source checkout/);
    assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "plugin.json")), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no python runtime commands remain in shipped configuration", () => {
  const config = loadJson("mcp_config.json");
  const hooks = loadJson("hooks.json");
  const surfaces = [
    fs.readFileSync(path.join(PLUGIN_DIR, "mcp_config.json"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "hooks.json"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "rules", "AGENTS.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "skills", "delegate-and-review", "SKILL.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, ".agents", "skills", "self-improve", "SKILL.md"), "utf8"),
  ];
  for (const text of surfaces) {
    assert.doesNotMatch(text, /python3?\s+[^\n]*\.py/);
    assert.ok(!text.includes("server/server.py"));
    assert.ok(!text.includes("wait_jobs.py"));
    assert.ok(!text.includes("hook-guard.py"));
  }
  assert.equal(config.mcpServers.brawn_bridge.command, "node");
  assert.equal(
    hooks["brawn-agy-guard"].PreToolUse[0].hooks[0].command,
    "node ./dist/hook-guard.mjs",
  );
});

test("docs and policy present dsh as the default subagent executor", () => {
  const readme = fs.readFileSync(path.join(PLUGIN_DIR, "README.md"), "utf8");
  const development = fs.readFileSync(path.join(PLUGIN_DIR, "DEVELOPMENT.md"), "utf8");
  const manifest = loadJson("plugin.json");
  const rules = fs.readFileSync(path.join(PLUGIN_DIR, "rules", "AGENTS.md"), "utf8");
  const skills = [
    fs.readFileSync(path.join(PLUGIN_DIR, "skills", "delegate-and-review", "SKILL.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, ".agents", "skills", "self-improve", "SKILL.md"), "utf8"),
  ];

  // The manifest description is positioning copy; the dsh-first contract lives
  // in the README body, the developer spec, the rules, and every skill.
  assert.ok(manifest.suggestedPrompts.some((prompt: string) => /DeepSeek Harness/.test(prompt)));
  assert.match(readme, /DeepSeek Harness/);
  assert.match(readme, /`dsh`/);

  // The README is product-facing: executor internals and env vars belong in
  // DEVELOPMENT.md, which carries the full agent/developer specification.
  for (const variable of [
    "BRAWN_DEFAULT_EXECUTOR",
    "BRAWN_DSH_BIN",
    "DSH_BIN",
    "BRAWN_DSH_PROFILE",
    "BRAWN_DSH_PATCH",
  ]) {
    assert.ok(development.includes(variable), `DEVELOPMENT.md must document ${variable}`);
  }
  assert.match(development, /defaults? (?:`?executor`? )?to `dsh`|default executor[^\n]*`dsh`/i);

  assert.match(rules, /DeepSeek Harness[^\n]*`dsh`|`dsh`[^\n]*DeepSeek Harness/i);
  assert.match(rules, /BRAWN_DEFAULT_EXECUTOR/);
  for (const skill of skills) {
    assert.match(skill, /DeepSeek Harness|`dsh`/i);
  }
  // Never regress to silent Codex-only delegation guidance.
  assert.doesNotMatch(skills[0], /dispatch_task\(executor="claude", role="explorer"/);
});

test("shipped docs and skills reference only the unified side panel", () => {
  const surfaces = [
    fs.readFileSync(path.join(PLUGIN_DIR, "README.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "rules", "AGENTS.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "skills", "delegate-and-review", "SKILL.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, ".agents", "skills", "self-improve", "SKILL.md"), "utf8"),
  ];
  for (const text of surfaces) {
    assert.ok(!text.includes("open_context_monitor"));
    assert.ok(!text.includes("ui://brawn/context-monitor.html"));
    assert.ok(!/Context & Usage (?:monitor|panel)(?: as a separate| entrypoint| side| aux)/i.test(text));
  }
  const readme = surfaces[0];
  const development = fs.readFileSync(path.join(PLUGIN_DIR, "DEVELOPMENT.md"), "utf8");
  assert.match(readme, /side panel/i);
  assert.match(readme, /Context & Usage/);
  // The README stays product-facing; the telemetry contract (usage windows and
  // payload fields) is specified in DEVELOPMENT.md.
  for (const window of ["5h", "since_reset", "today", "7d", "all"]) {
    assert.ok(
      development.includes(`\`${window}\``),
      `DEVELOPMENT.md must document usage window ${window}`,
    );
  }
});

test("hook guard denies raw executor log reads", () => {
  const source = fs.readFileSync(path.join(PLUGIN_DIR, "src", "guard", "hook_guard.ts"), "utf8");
  assert.ok(!source.includes("wait-jobs"));
  assert.ok(!source.includes("wait_jobs.py"));
  const denied = evaluateHook({
    tool_name: "run_command",
    tool_input: { CommandLine: "cat ~/.gemini/antigravity/plugin_data/brawn/jobs/x/stdout.log" },
  });
  assert.equal(denied.decision, "deny");
  assert.ok(String(denied.reason).includes("inspect_task"));
});
