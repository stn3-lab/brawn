#!/usr/bin/env node
// Build deterministic, cross-platform Brawn release archives.
//
// The packager runs the verification gate, stages the runtime whitelist into a
// temporary directory, writes a .tar.gz and a .zip with pure Node.js (no tar,
// zip, or PowerShell dependency), and verifies both archives before publishing
// them under release/.

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readTarGz, readZip, writeTarGz, writeZip } from "./archive-utils.mjs";
import { spawnNpmSync } from "./npm-runner.mjs";
import { writeThirdPartyLicenses } from "./third-party-licenses.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const RELEASE_DIR = path.join(REPO_ROOT, "release");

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
const NOTICE_FILE = "THIRD_PARTY_LICENSES.txt";
const RUNTIME_ENTRIES = [...RUNTIME_FILES, ...RUNTIME_DIRS];

const STALE_UI_ARTIFACTS = new Set(["dashboard.html", "cockpit-widget.js"]);
const STALE_RUNTIME_ARTIFACTS = new Set(["wait-jobs.mjs"]);
const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", ".build-info.json"]);
const TEST_ARTIFACT = /\.test\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const REQUIRED_SOURCE_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "LICENSE",
  "dist/server.mjs",
  "dist/daemon.mjs",
  "dist/hook-guard.mjs",
  "dist/acp-bridge.mjs",
  "dist/ui/side-panel.html",
  "sidecars/cockpit/sidecar.json",
  `dist/${NOTICE_FILE}`,
];
const REQUIRED_ARCHIVE_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "LICENSE",
  NOTICE_FILE,
  "dist/server.mjs",
  "dist/daemon.mjs",
  "dist/hook-guard.mjs",
  "dist/acp-bridge.mjs",
  "dist/ui/side-panel.html",
  "sidecars/cockpit/sidecar.json",
];

function usage(stream) {
  stream.write(
    [
      "Usage: npm run package:release -- [--skip-tests] [--tag <tag>]",
      "  --skip-tests  Rebuild runtime and UI, then pack without running tests.",
      "  --tag <tag>   Require the release tag to equal v<package.json version>.",
      "                GITHUB_REF_NAME is used when --tag is omitted.",
      "                Required when GITHUB_ACTIONS=true; optional for local dry runs.",
      "",
    ].join("\n"),
  );
}

function fail(message) {
  console.error(`[package-release] ERROR: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  let skipTests = false;
  let tag;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--skip-tests") {
      skipTests = true;
    } else if (arg === "--tag") {
      tag = argv[index + 1];
      index += 1;
      if (!tag || tag.startsWith("--")) fail("--tag requires a value such as v0.2.0-beta");
    } else if (arg.startsWith("--tag=")) {
      tag = arg.slice("--tag=".length);
      if (!tag) fail("--tag requires a value such as v0.2.0-beta");
    } else if (arg === "-h" || arg === "--help") {
      usage(process.stdout);
      process.exit(0);
    } else {
      console.error(`[package-release] Unknown option: ${arg}`);
      usage(process.stderr);
      process.exit(2);
    }
  }
  return { skipTests, tag };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function runNpm(args) {
  console.log(`[package-release] npm ${args.join(" ")}`);
  const result = spawnNpmSync(args, {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) fail(`could not run npm ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function shouldCopy(source) {
  const name = path.basename(source);
  if (IGNORED_NAMES.has(name)) return false;
  if (TEST_ARTIFACT.test(name)) return false;
  if (STALE_UI_ARTIFACTS.has(name) && path.basename(path.dirname(source)) === "ui") return false;
  if (STALE_RUNTIME_ARTIFACTS.has(name) && path.basename(path.dirname(source)) === "dist") return false;
  return true;
}

function stageRuntime(rootDir, stagingDir) {
  for (const entry of RUNTIME_ENTRIES) {
    if (!existsSync(path.join(rootDir, entry))) fail(`missing required runtime payload: ${entry}`);
  }
  for (const entry of RUNTIME_FILES) {
    cpSync(path.join(rootDir, entry), path.join(stagingDir, entry));
  }
  for (const entry of RUNTIME_DIRS) {
    cpSync(path.join(rootDir, entry), path.join(stagingDir, entry), {
      recursive: true,
      force: true,
      filter: shouldCopy,
    });
  }
}

function walkFiles(root, current = root, files = []) {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      walkFiles(root, full, files);
    } else if (entry.isFile()) {
      files.push(path.relative(root, full).replaceAll(path.sep, "/"));
    }
  }
  return files.sort();
}

function readStagedFiles(stagingDir) {
  return new Map(
    walkFiles(stagingDir).map((name) => [name, readFileSync(path.join(stagingDir, name))]),
  );
}

function buildIdIn(text) {
  return [...text.matchAll(/\bbuild_id\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
}

const SIDECAR_MANIFEST = "sidecars/cockpit/sidecar.json";
const SIDECAR_VIEW_ENTRYPOINT = "SIDECAR_UI_ENTRYPOINT_AUX_PANE";

function validateSidecarManifest(files, label) {
  const raw = files.get(SIDECAR_MANIFEST);
  if (!raw) fail(`${label} is missing ${SIDECAR_MANIFEST}`);
  let manifest;
  try {
    manifest = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    fail(`${label} ${SIDECAR_MANIFEST} is not valid JSON: ${error.message}`);
  }
  if (manifest.command !== "node") fail(`${label} ${SIDECAR_MANIFEST} command must be node`);
  if (
    !Array.isArray(manifest.args) ||
    manifest.args.length !== 1 ||
    manifest.args[0] !== "../../dist/daemon.mjs"
  ) {
    fail(`${label} ${SIDECAR_MANIFEST} args must be exactly ["../../dist/daemon.mjs"]`);
  }
  if (manifest.has_web_ui !== true) fail(`${label} ${SIDECAR_MANIFEST} must enable has_web_ui`);
  const views = manifest.ui_config?.views;
  if (!Array.isArray(views) || views[0]?.path !== "/") {
    fail(`${label} ${SIDECAR_MANIFEST} must expose the root web UI view`);
  }
  if (views[0]?.entrypoint !== SIDECAR_VIEW_ENTRYPOINT) {
    fail(`${label} ${SIDECAR_MANIFEST} must use the aux-pane entrypoint`);
  }
}

function assertArchive(archiveFiles, stagedFiles, label) {
  const archiveNames = [...archiveFiles.keys()].sort();
  const stagedNames = [...stagedFiles.keys()].sort();
  const expected = [...stagedNames, ...stagedNames.map((name) => `${name}/`)].sort();
  const unexpected = archiveNames.filter((name) => !expected.includes(name));
  if (unexpected.length > 0) fail(`${label} contains unexpected entries: ${unexpected.join(", ")}`);
  for (const name of stagedNames) {
    const archived = archiveFiles.get(name);
    if (!archived) fail(`${label} is missing ${name}`);
    if (!archived.equals(stagedFiles.get(name))) fail(`${label} corrupted ${name}`);
  }
  for (const name of archiveNames) {
    const base = path.basename(name);
    if (IGNORED_NAMES.has(base) || TEST_ARTIFACT.test(base)) {
      fail(`${label} contains a forbidden entry: ${name}`);
    }
    if (name.startsWith("dist/ui/") && STALE_UI_ARTIFACTS.has(base)) {
      fail(`${label} contains a stale UI artifact: ${name}`);
    }
    if (name.startsWith("dist/") && STALE_RUNTIME_ARTIFACTS.has(base)) {
      fail(`${label} contains a stale runtime artifact: ${name}`);
    }
  }
  for (const name of REQUIRED_ARCHIVE_FILES) {
    if (!archiveFiles.has(name)) fail(`${label} is missing required entry: ${name}`);
  }
  validateSidecarManifest(archiveFiles, label);
  if (archiveFiles.has(`dist/${NOTICE_FILE}`)) {
    fail(`${label} must promote dist/${NOTICE_FILE} to the archive root`);
  }

  const serverIds = buildIdIn(archiveFiles.get("dist/server.mjs").toString("utf8"));
  const uiIds = buildIdIn(archiveFiles.get("dist/ui/side-panel.html").toString("utf8"));
  if (serverIds.length !== 1 || uiIds.length !== 1 || serverIds[0] !== uiIds[0]) {
    fail(`${label} does not carry one paired backend/UI build_id`);
  }
}

async function main() {
  const { skipTests, tag } = parseArgs(process.argv.slice(2));
  const packageJson = readJson(path.join(REPO_ROOT, "package.json"));
  const pluginJson = readJson(path.join(REPO_ROOT, "plugin.json"));
  const uiPackageJson = readJson(path.join(REPO_ROOT, "ui", "package.json"));
  const version = String(packageJson.version ?? "");
  if (!version) fail("package.json has no version");
  if (version !== pluginJson.version) {
    fail(`package.json version ${version} does not match plugin.json version ${pluginJson.version}`);
  }
  if (version !== uiPackageJson.version) {
    fail(`package.json version ${version} does not match ui/package.json version ${uiPackageJson.version}`);
  }

  const releaseTag = tag ?? process.env.GITHUB_REF_NAME;
  const inGitHubActions = process.env.GITHUB_ACTIONS === "true";
  if (inGitHubActions && !releaseTag) {
    fail(
      "GITHUB_ACTIONS=true requires --tag <tag> or GITHUB_REF_NAME; " +
        "tagless packaging is only allowed for local dry runs",
    );
  }
  const expectedTag = `v${version}`;
  if (releaseTag && releaseTag !== expectedTag) {
    fail(`release tag ${releaseTag} does not match package version; expected ${expectedTag}`);
  }

  if (skipTests) {
    console.log("[package-release] Building runtime and UI (tests skipped)...");
    runNpm(["run", "build:all"]);
  } else {
    console.log("[package-release] Verifying: typecheck -> build:all -> test:unit...");
    runNpm(["run", "typecheck"]);
    runNpm(["run", "build:all"]);
    runNpm(["run", "test:unit"]);
  }

  writeThirdPartyLicenses({ rootDir: REPO_ROOT });
  for (const file of REQUIRED_SOURCE_FILES) {
    const full = path.join(REPO_ROOT, file);
    if (!existsSync(full) || statSync(full).size === 0) {
      fail(`missing or empty runtime file: ${file}; run npm run build:all first`);
    }
  }

  const stagingDir = mkdtempSync(path.join(os.tmpdir(), "brawn-release-"));
  const archiveBase = `brawn-v${version}`;
  const tarPath = path.join(RELEASE_DIR, `${archiveBase}.tar.gz`);
  const zipPath = path.join(RELEASE_DIR, `${archiveBase}.zip`);
  try {
    stageRuntime(REPO_ROOT, stagingDir);
    const stagedNotice = path.join(stagingDir, "dist", NOTICE_FILE);
    if (!existsSync(stagedNotice)) fail(`staged payload is missing dist/${NOTICE_FILE}`);
    renameSync(stagedNotice, path.join(stagingDir, NOTICE_FILE));
    const stagedFiles = readStagedFiles(stagingDir);
    for (const name of REQUIRED_ARCHIVE_FILES) {
      if (!stagedFiles.has(name)) fail(`staged payload is missing ${name}`);
    }

    const sourceEpoch = Number.parseInt(process.env.SOURCE_DATE_EPOCH ?? "", 10);
    const mtime = Number.isFinite(sourceEpoch) ? sourceEpoch : Math.floor(Date.now() / 1000);

    mkdirSync(RELEASE_DIR, { recursive: true });
    console.log(`[package-release] Writing ${path.basename(tarPath)}...`);
    writeTarGz(stagedFiles, tarPath, mtime);
    console.log(`[package-release] Writing ${path.basename(zipPath)}...`);
    writeZip(stagedFiles, zipPath, mtime);

    assertArchive(readTarGz(tarPath), stagedFiles, path.basename(tarPath));
    assertArchive(readZip(zipPath), stagedFiles, path.basename(zipPath));

    const checksums = [tarPath, zipPath]
      .map((file) => `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${path.basename(file)}`)
      .join("\n");
    writeFileSync(path.join(RELEASE_DIR, "SHA256SUMS.txt"), `${checksums}\n`, "utf8");

    const rawUrgency = String(process.env.BRAWN_UPDATE_URGENCY ?? "normal").trim().toLowerCase();
    const updateManifest = {
      schema_version: 1,
      version,
      tag: expectedTag,
      urgency: rawUrgency === "critical" ? "critical" : "normal",
      min_version: String(process.env.BRAWN_UPDATE_MIN_VERSION ?? "").trim() || null,
      summary: String(process.env.BRAWN_UPDATE_SUMMARY ?? "").trim() || null,
      published_at: new Date(mtime * 1000).toISOString(),
      release_url: `https://github.com/stn3-lab/brawn/releases/tag/${expectedTag}`,
      marketplace_id: String(process.env.BRAWN_MARKETPLACE_ID ?? "").trim() || null,
      marketplace_url: String(process.env.BRAWN_MARKETPLACE_URL ?? "").trim() || null,
      assets: {
        tar_gz: path.basename(tarPath),
        zip: path.basename(zipPath),
        sha256sums: "SHA256SUMS.txt",
      },
    };
    writeFileSync(
      path.join(RELEASE_DIR, "update-manifest.json"),
      `${JSON.stringify(updateManifest, null, 2)}\n`,
      "utf8",
    );

    const size = (file) => `${(statSync(file).size / 1024).toFixed(1)} KiB`;
    console.log(
      `[package-release] Verified ${stagedFiles.size} runtime files; wrote ${path.basename(tarPath)} (${size(tarPath)}), ${path.basename(zipPath)} (${size(zipPath)}), SHA256SUMS.txt, and update-manifest.json.`,
    );
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
