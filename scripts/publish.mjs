#!/usr/bin/env node
// Publish the Brawn runtime plugin into an Antigravity plugin directory.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readBuildInfoHandoff } from "./build-info.mjs";
import { spawnNpmSync } from "./npm-runner.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = canonicalizePath(path.resolve(SCRIPT_DIR, ".."));
const PACKAGE_ID = "com.stn3.brawn";
const HOME_DIR = canonicalizePath(path.resolve(os.homedir()));
const DEFAULT_TARGET_DIR = path.join(HOME_DIR, ".gemini", "config", "plugins", "brawn");
const STATE_DIR = resolveStateDir();

// The published payload is a closed whitelist. Everything under these entries
// is runtime content; anything else in the target is removed before copying.
const RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "README.zh-CN.md",
  "CHANGELOG.md",
  "LICENSE",
];
const RUNTIME_DIRS = ["assets", "rules", "skills", "sidecars", "dist"];
const RUNTIME_ENTRIES = new Set([...RUNTIME_FILES, ...RUNTIME_DIRS]);
// The notice is generated inside dist/ by the build; publish promotes it to the
// plugin root so the installed layout mirrors a release archive.
const NOTICE_FILE = "THIRD_PARTY_LICENSES.txt";
const REQUIRED_BUNDLES = [
  "dist/server.mjs",
  "dist/daemon.mjs",
  "dist/hook-guard.mjs",
  "dist/acp-bridge.mjs",
  "dist/ui/side-panel.html",
  "sidecars/cockpit/sidecar.json",
];
const NOTICE_SOURCE = path.join(REPO_ROOT, "dist", NOTICE_FILE);

const IGNORED_NAMES = new Set([".DS_Store", "node_modules", ".git"]);
// Stale build artifacts must never ship from the source checkout or remain in
// an installed target.
const STALE_UI_ARTIFACTS = ["dashboard.html", "cockpit-widget.js"];
const STALE_UI_ARTIFACT_PATHS = new Set(
  STALE_UI_ARTIFACTS.map((artifact) => `dist/ui/${artifact}`),
);
const STALE_RUNTIME_FILES = ["dist/wait-jobs.mjs"];
const STALE_RUNTIME_FILE_PATHS = new Set(STALE_RUNTIME_FILES);
// Codex-only CLI bundle is not shipped inside the Antigravity plugin payload.
const AGY_EXCLUDED_RUNTIME_FILE_PATHS = new Set(["dist/codex-cli.mjs"]);
// Build-time handoff only: the runtime reads its compile-time constants, so
// this file must never reach the published plugin.
const BUILD_HANDOFF_FILE = ".build-info.json";
const MANAGED_MARKER = ".brawn-managed";
const TEST_ARTIFACT = /\.test\.(?:ts|tsx|js|jsx|mjs)$/;

function usage(stream) {
  stream.write(
    [
      "Usage: npm run publish:agy -- [--skip-tests] [<target_dir>]",
      "  --skip-tests  Skip typecheck/tests (the bundles are still rebuilt).",
      "  <target_dir>  Override the plugin directory (also honours BRAWN_PLUGIN_DIR).",
      "",
    ].join("\n"),
  );
}

function fail(message) {
  console.error(`[publish] ERROR: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  let skipTests = false;
  let targetArg;
  for (const arg of argv) {
    if (arg === "--skip-tests") {
      skipTests = true;
    } else if (arg === "-h" || arg === "--help") {
      usage(process.stdout);
      process.exit(0);
    } else if (arg.startsWith("--")) {
      console.error(`[publish] Unknown option: ${arg}`);
      usage(process.stderr);
      process.exit(2);
    } else if (targetArg !== undefined) {
      console.error(`[publish] Unexpected extra argument: ${arg}`);
      usage(process.stderr);
      process.exit(2);
    } else {
      targetArg = arg;
    }
  }
  return { skipTests, targetArg };
}

function realpath(pathname) {
  const native = fs.realpathSync.native;
  return typeof native === "function" ? native(pathname) : fs.realpathSync(pathname);
}

/**
 * Resolve every existing component through the filesystem, then append the
 * remaining non-existent segments. This resolves symlinks, 8.3 short names,
 * and trailing separators for both existing and not-yet-created paths.
 */
function canonicalizePath(pathname) {
  const absolute = path.resolve(pathname);
  const remaining = [];
  let current = absolute;
  for (;;) {
    try {
      const resolved = realpath(current);
      return remaining.length > 0 ? path.join(resolved, ...remaining.reverse()) : resolved;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      remaining.push(path.basename(current));
      current = parent;
    }
  }
}

function expandHome(value) {
  if (value === "~") return HOME_DIR;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(HOME_DIR, value.slice(2));
  }
  return value;
}

/** Mirror the runtime resolution order in `src/shared/constants.ts`. */
function resolveStateDir(env = process.env) {
  const defaultDir = canonicalizePath(path.join(HOME_DIR, ".brawn"));
  const legacyDir = path.join(HOME_DIR, ".gemini", "antigravity", "plugin_data", "brawn");
  const legacyKeys = new Set([
    normalizeForCompare(legacyDir),
    normalizeForCompare(canonicalizePath(legacyDir)),
  ]);

  const brawnStateDir = env.BRAWN_STATE_DIR?.trim();
  if (brawnStateDir && !brawnStateDir.includes("${")) {
    return canonicalizePath(path.resolve(expandHome(brawnStateDir)));
  }

  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData && !pluginData.includes("${")) {
    const expanded = path.resolve(expandHome(pluginData));
    const resolved = canonicalizePath(expanded);
    if (
      legacyKeys.has(normalizeForCompare(expanded)) ||
      legacyKeys.has(normalizeForCompare(resolved))
    ) {
      return defaultDir;
    }
    return resolved;
  }

  return defaultDir;
}

function normalizeForCompare(pathname) {
  const resolved = path.normalize(path.resolve(pathname));
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

/** True when `child` is `parent` itself or lives underneath it. */
function isWithin(child, parent) {
  const normalizedChild = normalizeForCompare(child);
  const normalizedParent = normalizeForCompare(parent);
  if (normalizedChild === normalizedParent) return true;
  const prefix = normalizedParent.endsWith(path.sep)
    ? normalizedParent
    : normalizedParent + path.sep;
  return normalizedChild.startsWith(prefix);
}

function resolveTarget(targetArg) {
  const configured = targetArg ?? process.env.BRAWN_PLUGIN_DIR;
  const raw = configured ? configured : DEFAULT_TARGET_DIR;
  const target = canonicalizePath(path.resolve(REPO_ROOT, raw));

  const root = canonicalizePath(path.parse(target).root);
  if (normalizeForCompare(target) === normalizeForCompare(root)) {
    fail(`refusing to publish into the filesystem root: ${target}`);
  }
  if (isWithin(HOME_DIR, target)) {
    fail(`refusing to publish into ${target}, which contains the home directory`);
  }
  if (isWithin(REPO_ROOT, target) || isWithin(target, REPO_ROOT)) {
    fail(`refusing to publish into ${target}, which overlaps the source checkout`);
  }
  if (isWithin(STATE_DIR, target) || isWithin(target, STATE_DIR)) {
    fail(`refusing to publish into ${target}, which overlaps the plugin state directory`);
  }
  return target;
}

function runNpm(args) {
  console.log(`[publish] npm ${args.join(" ")}`);
  const result = spawnNpmSync(args, {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) fail(`could not run npm ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function removePath(target) {
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

function copyTree(source, destination) {
  fs.cpSync(source, destination, {
    recursive: true,
    force: true,
    filter: (entry) => {
      const name = path.basename(entry);
      const relative = path.relative(REPO_ROOT, entry).replaceAll(path.sep, "/");
      return (
        !IGNORED_NAMES.has(name) &&
        name !== BUILD_HANDOFF_FILE &&
        !STALE_UI_ARTIFACT_PATHS.has(relative) &&
        !STALE_RUNTIME_FILE_PATHS.has(relative) &&
        !AGY_EXCLUDED_RUNTIME_FILE_PATHS.has(relative) &&
        !TEST_ARTIFACT.test(name)
      );
    },
  });
}

/** Remove stale build artifacts from an installed plugin root. */
function removeStaleArtifacts(root) {
  for (const artifact of STALE_UI_ARTIFACTS) {
    const stale = path.join(root, "dist", "ui", artifact);
    if (!fs.existsSync(stale)) continue;
    console.log(`[publish] Removing stale artifact: ${path.relative(root, stale)}`);
    fs.rmSync(stale, { force: true });
  }
  for (const relative of STALE_RUNTIME_FILES) {
    const stale = path.join(root, relative);
    if (!fs.existsSync(stale)) continue;
    console.log(`[publish] Removing stale artifact: ${path.relative(root, stale)}`);
    fs.rmSync(stale, { force: true });
  }
}

function walkFiles(root) {
  const files = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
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

function scrubTestArtifacts(target) {
  const found = walkFiles(target).filter((file) => TEST_ARTIFACT.test(path.basename(file)));
  for (const artifact of found) {
    console.warn(`[publish] Removing test artifact: ${path.relative(target, artifact)}`);
    fs.rmSync(artifact, { force: true });
  }
  const remaining = walkFiles(target).filter((file) => TEST_ARTIFACT.test(path.basename(file)));
  if (remaining.length > 0) {
    console.error(`[publish] ERROR: test files remain in ${target}; refusing to ship them.`);
    for (const artifact of remaining) console.error(`[publish]   ${artifact}`);
    process.exit(1);
  }
}

/**
 * A publish deletes every non-whitelisted entry in the target. Only an absent
 * directory, an empty one, or a directory already owned by Brawn may be
 * cleaned; anything else could be a user's unrelated folder.
 */
function assertSafeToClean(target) {
  if (!fs.existsSync(target)) return;
  if (!fs.lstatSync(target).isDirectory()) {
    fail(`refusing to publish into ${target}: it exists and is not a directory`);
  }
  const entries = fs.readdirSync(target);
  if (entries.length === 0) return;
  if (entries.includes(MANAGED_MARKER)) return;

  const manifestPath = path.join(target, "plugin.json");
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (manifest?.name === "brawn") return;
    } catch {
      // A malformed manifest is not proof of ownership.
    }
  }

  fail(
    `refusing to clean ${target}: it is not empty and has no Brawn plugin.json ` +
      `(name "brawn") or ${MANAGED_MARKER} marker. No files were deleted. ` +
      "Choose an empty directory, or remove the directory yourself if you are sure it is disposable.",
  );
}

function syncPayload(target) {
  for (const entry of RUNTIME_ENTRIES) {
    if (!fs.existsSync(path.join(REPO_ROOT, entry))) {
      fail(`missing required runtime payload: ${entry}`);
    }
  }
  for (const bundle of REQUIRED_BUNDLES) {
    if (!fs.existsSync(path.join(REPO_ROOT, bundle))) {
      fail(`missing required runtime payload: ${bundle}; run npm run build:all first`);
    }
  }
  if (!fs.existsSync(NOTICE_SOURCE)) {
    fail(`missing required runtime payload: dist/${NOTICE_FILE}; run npm run build:all first`);
  }

  assertSafeToClean(target);

  console.log(`[publish] Syncing plugin to ${target}...`);
  fs.mkdirSync(target, { recursive: true });

  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (RUNTIME_ENTRIES.has(entry.name)) continue;
    console.log(`[publish] Removing stale ${entry.name} from target...`);
    removePath(path.join(target, entry.name));
  }

  for (const entry of RUNTIME_ENTRIES) {
    const destination = path.join(target, entry);
    removePath(destination);
    copyTree(path.join(REPO_ROOT, entry), destination);
  }
  removePath(path.join(target, "dist", NOTICE_FILE));
  fs.copyFileSync(NOTICE_SOURCE, path.join(target, NOTICE_FILE));

  scrubTestArtifacts(target);
  removeStaleArtifacts(target);
  validateSidecarManifest(target);
}

const SIDECAR_MANIFEST = "sidecars/cockpit/sidecar.json";
const SIDECAR_VIEW_ENTRYPOINT = "SIDECAR_UI_ENTRYPOINT_AUX_PANE";

function validateSidecarManifest(target) {
  const manifestPath = path.join(target, SIDECAR_MANIFEST);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    fail(`${SIDECAR_MANIFEST} is not valid JSON: ${error.message}`);
  }
  if (manifest.command !== "node") fail(`${SIDECAR_MANIFEST} command must be node`);
  if (
    !Array.isArray(manifest.args) ||
    manifest.args.length !== 1 ||
    manifest.args[0] !== "../../dist/daemon.mjs"
  ) {
    fail(`${SIDECAR_MANIFEST} args must be exactly ["../../dist/daemon.mjs"]`);
  }
  if (manifest.has_web_ui !== true) fail(`${SIDECAR_MANIFEST} must enable has_web_ui`);
  const views = manifest.ui_config?.views;
  if (!Array.isArray(views) || views[0]?.path !== "/") {
    fail(`${SIDECAR_MANIFEST} must expose the root web UI view`);
  }
  if (views[0]?.entrypoint !== SIDECAR_VIEW_ENTRYPOINT) {
    fail(`${SIDECAR_MANIFEST} must use the aux-pane entrypoint`);
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function summarize(target) {
  const files = walkFiles(target);
  const bytes = files.reduce((total, file) => total + fs.statSync(file).size, 0);
  console.log(`[publish] Published ${files.length} runtime files (${formatBytes(bytes)}) to ${target}.`);
}

function prepareStateDir() {
  console.log(`[publish] Preparing state directory ${STATE_DIR}...`);
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(STATE_DIR, ".package-id"), `${PACKAGE_ID}\n`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function cycleIdleDaemonIfStale() {
  const newBuildId = readBuildInfoHandoff(path.join(REPO_ROOT, "dist"))?.build_id || "";
  if (!newBuildId) return;

  const metaPath = path.join(STATE_DIR, "daemon.json");
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return;
  }
  const pid = Number(meta?.pid);
  const port = Number(meta?.port);
  const token = typeof meta?.token === "string" ? meta.token.trim() : "";
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || !token) {
    return;
  }
  if (!isPidAlive(pid)) return;

  const currentBuildId = typeof meta?.build_id === "string" ? meta.build_id.trim() : "";
  if (currentBuildId === newBuildId) return;

  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/daemon/shutdown`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ force: false, drain_when_idle: true }),
      signal: AbortSignal.timeout(2000),
    });
    if (response.ok) {
      console.log(
        `[publish] Cycled idle Brawn Daemon (pid ${pid}, build ${currentBuildId || "unknown"} -> ${newBuildId}).`,
      );
    } else if (response.status === 409) {
      console.log(
        `[publish] Deferred Brawn Daemon restart (pid ${pid}) because active jobs are running; it will upgrade once idle.`,
      );
    }
  } catch {
    // Daemon may have exited or be unreachable; never fail publish.
  }
}

async function refreshMcpServers() {
  if (!process.env.ANTIGRAVITY_CSRF_TOKEN) return;
  const address = process.env.ANTIGRAVITY_LS_ADDRESS || "localhost:5387";
  try {
    const response = await fetch(
      `http://${address}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-codeium-csrf-token": process.env.ANTIGRAVITY_CSRF_TOKEN,
          "x-antigravity-csrf-token": process.env.ANTIGRAVITY_CSRF_TOKEN,
        },
        body: JSON.stringify({ serverName: "brawn_brawn_bridge" }),
        signal: AbortSignal.timeout(3000),
      },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch {
    console.warn(
      "[publish] WARNING: RefreshMcpServers call failed; restart Antigravity or toggle the plugin.",
    );
  }
}

async function main() {
  const { skipTests, targetArg } = parseArgs(process.argv.slice(2));
  const target = resolveTarget(targetArg);
  const isDefaultLiveTarget =
    targetArg === undefined &&
    !process.env.BRAWN_PLUGIN_DIR?.trim() &&
    normalizeForCompare(target) === normalizeForCompare(canonicalizePath(DEFAULT_TARGET_DIR));

  // Stale build artifacts are removed before the build so the published
  // payload never carries them.
  removeStaleArtifacts(REPO_ROOT);

  if (skipTests) {
    console.log("[publish] Building Node entrypoints and UI bundle (tests skipped)...");
    runNpm(["run", "build:all"]);
  } else {
    console.log("[publish] Typechecking, building, and running unit tests...");
    runNpm(["run", "typecheck"]);
    runNpm(["run", "build:all"]);
    runNpm(["run", "test:unit"]);
  }

  syncPayload(target);
  summarize(target);
  prepareStateDir();
  if (isDefaultLiveTarget) {
    await cycleIdleDaemonIfStale();
  }
  await refreshMcpServers();

  console.log(
    "[publish] Note: If dist/*, hooks.json, or mcp_config.json changed, toggle 'Brawn' ('brawn') off/on in the left sidebar Customizations (or restart Antigravity with Cmd+Q).",
  );
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
