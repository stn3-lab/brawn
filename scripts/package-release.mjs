#!/usr/bin/env node
// Build deterministic, cross-platform Brawn release archives.
//
// The packager runs the verification gate, stages the Antigravity runtime
// whitelist and the Codex Desktop plugin/marketplace bundle into temporary
// directories, writes .tar.gz and .zip archives with pure Node.js (no tar,
// zip, or PowerShell dependency), and verifies all archives before publishing
// them under release/.

import {
  copyFileSync,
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
const AGY_EXCLUDED_DIST_ARTIFACTS = new Set(["codex-cli.mjs"]);
const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", ".build-info.json"]);
const TEST_ARTIFACT = /\.test\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const REQUIRED_SOURCE_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "README.md",
  "README.zh-CN.md",
  "LICENSE",
  "assets/logo.svg",
  "dist/server.mjs",
  "dist/daemon.mjs",
  "dist/hook-guard.mjs",
  "dist/acp-bridge.mjs",
  "dist/codex-cli.mjs",
  "dist/ui/side-panel.html",
  "sidecars/cockpit/sidecar.json",
  `dist/${NOTICE_FILE}`,
  "codex-plugin/.agents/plugins/marketplace.json",
  "codex-plugin/plugins/brawn/.codex-plugin/plugin.json",
  "codex-plugin/plugins/brawn/.mcp.json",
  "codex-plugin/plugins/brawn/skills/brawn/SKILL.md",
  "codex-plugin/plugins/brawn/AGENTS.codex.md",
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
const CODEX_DIST_FILES = [
  "server.mjs",
  "daemon.mjs",
  "hook-guard.mjs",
  "acp-bridge.mjs",
  "codex-cli.mjs",
  "ui/side-panel.html",
];
const REQUIRED_CODEX_ARCHIVE_FILES = [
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
  `plugins/brawn/${NOTICE_FILE}`,
  "install.mjs",
  "README.md",
  "README.zh-CN.md",
  "LICENSE",
  NOTICE_FILE,
];

const CODEX_INSTALLER_WRAPPER = `#!/usr/bin/env node
// Cross-platform installer wrapper for the Brawn Codex Desktop & CLI release archive.
// Usage: node install.mjs install [options] | uninstall | upgrade | status | doctor | cockpit

import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ARCHIVE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.join(ARCHIVE_ROOT, "plugins", "brawn", "dist", "codex-cli.mjs");

function parseWrapperArgs(argv) {
  let sourceOverride = null;
  let command = null;
  const forwarded = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--source") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("Missing value for --source");
      }
      sourceOverride = path.resolve(value);
      i += 1;
      continue;
    }
    if (arg.startsWith("--source=")) {
      const value = arg.slice("--source=".length);
      if (!value) throw new Error("Missing value for --source");
      sourceOverride = path.resolve(value);
      continue;
    }
    if (!command && !arg.startsWith("-")) {
      command = arg;
    }
    forwarded.push(arg);
  }
  return { sourceOverride, command, forwarded };
}

function buildSourceBridge(archiveRoot) {
  const bridgeDir = mkdtempSync(path.join(os.tmpdir(), "brawn-codex-src-"));
  try {
    const templateRoot = path.join(bridgeDir, "codex-plugin");
    const pluginSrc = path.join(archiveRoot, "plugins", "brawn");
    const pluginTemplateDest = path.join(templateRoot, "plugins", "brawn");

    mkdirSync(path.join(templateRoot, ".agents", "plugins"), { recursive: true });
    copyFileSync(
      path.join(archiveRoot, ".agents", "plugins", "marketplace.json"),
      path.join(templateRoot, ".agents", "plugins", "marketplace.json"),
    );

    mkdirSync(path.join(pluginTemplateDest, ".codex-plugin"), { recursive: true });
    const pluginManifestPath = path.join(pluginSrc, ".codex-plugin", "plugin.json");
    const pluginManifestRaw = readFileSync(pluginManifestPath, "utf8");
    writeFileSync(
      path.join(pluginTemplateDest, ".codex-plugin", "plugin.json"),
      pluginManifestRaw,
      "utf8",
    );
    copyFileSync(
      path.join(pluginSrc, ".mcp.json"),
      path.join(pluginTemplateDest, ".mcp.json"),
    );
    cpSync(path.join(pluginSrc, "skills"), path.join(pluginTemplateDest, "skills"), {
      recursive: true,
      force: true,
    });
    const agentsDoc = path.join(pluginSrc, "AGENTS.codex.md");
    if (existsSync(agentsDoc)) {
      copyFileSync(agentsDoc, path.join(pluginTemplateDest, "AGENTS.codex.md"));
    }

    const parsedManifest = JSON.parse(pluginManifestRaw);
    if (typeof parsedManifest?.version === "string" && parsedManifest.version.trim()) {
      writeFileSync(
        path.join(bridgeDir, "package.json"),
        \`\${JSON.stringify({ name: "com.stn3.brawn", version: parsedManifest.version.trim() }, null, 2)}\\n\`,
        "utf8",
      );
    }

    const assetsSrc = path.join(pluginSrc, "assets");
    if (existsSync(assetsSrc)) {
      cpSync(assetsSrc, path.join(bridgeDir, "assets"), { recursive: true, force: true });
    }
    const distSrc = path.join(pluginSrc, "dist");
    if (existsSync(distSrc)) {
      cpSync(distSrc, path.join(bridgeDir, "dist"), { recursive: true, force: true });
    }
    for (const notice of ["LICENSE", "THIRD_PARTY_LICENSES.txt"]) {
      const fromPlugin = path.join(pluginSrc, notice);
      const fromRoot = path.join(archiveRoot, notice);
      const chosen = existsSync(fromPlugin) ? fromPlugin : fromRoot;
      if (existsSync(chosen)) {
        copyFileSync(chosen, path.join(bridgeDir, notice));
      }
    }
    return bridgeDir;
  } catch (error) {
    rmSync(bridgeDir, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  if (!existsSync(CLI_ENTRY)) {
    process.stderr.write(\`Error: missing bundled CLI at \${CLI_ENTRY}\\n\`);
    process.exit(1);
  }

  let parsed;
  try {
    parsed = parseWrapperArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(\`Error: \${error instanceof Error ? error.message : String(error)}\\n\`);
    process.exit(2);
  }

  const cliModule = await import(pathToFileURL(CLI_ENTRY).href);
  if (typeof cliModule.runCodexCli !== "function") {
    process.stderr.write("Error: bundled codex-cli.mjs does not export runCodexCli\\n");
    process.exit(1);
  }

  let sourceRoot = parsed.sourceOverride ?? ARCHIVE_ROOT;
  let tempBridge = null;
  if (
    (parsed.command === "install" || parsed.command === "upgrade") &&
    !existsSync(path.join(sourceRoot, "codex-plugin", ".agents", "plugins", "marketplace.json"))
  ) {
    tempBridge = buildSourceBridge(sourceRoot);
    sourceRoot = tempBridge;
  }

  try {
    const code = await cliModule.runCodexCli(parsed.forwarded, {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
      env: process.env,
      sourceRoot,
    });
    if (code !== 0) process.exit(code);
  } finally {
    if (tempBridge) {
      rmSync(tempBridge, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  process.stderr.write(\`Error: \${error instanceof Error ? error.message : String(error)}\\n\`);
  process.exit(1);
});
`;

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

function shouldCopyCommon(source) {
  const name = path.basename(source);
  if (IGNORED_NAMES.has(name)) return false;
  if (TEST_ARTIFACT.test(name)) return false;
  if (STALE_UI_ARTIFACTS.has(name) && path.basename(path.dirname(source)) === "ui") return false;
  if (STALE_RUNTIME_ARTIFACTS.has(name) && path.basename(path.dirname(source)) === "dist") {
    return false;
  }
  return true;
}

function shouldCopyAgy(source) {
  if (!shouldCopyCommon(source)) return false;
  const name = path.basename(source);
  if (AGY_EXCLUDED_DIST_ARTIFACTS.has(name) && path.basename(path.dirname(source)) === "dist") {
    return false;
  }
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
      filter: shouldCopyAgy,
    });
  }
}

function stageCodexRelease(rootDir, stagingDir, version) {
  const templateRoot = path.join(rootDir, "codex-plugin");
  const pluginDest = path.join(stagingDir, "plugins", "brawn");

  // 1. Marketplace manifest
  const marketplaceDest = path.join(stagingDir, ".agents", "plugins", "marketplace.json");
  mkdirSync(path.dirname(marketplaceDest), { recursive: true });
  copyFileSync(
    path.join(templateRoot, ".agents", "plugins", "marketplace.json"),
    marketplaceDest,
  );

  // 2. Codex plugin manifest (version synced to package.json)
  const codexPluginManifest = readJson(
    path.join(templateRoot, "plugins", "brawn", ".codex-plugin", "plugin.json"),
  );
  codexPluginManifest.version = version;
  const codexPluginManifestDest = path.join(pluginDest, ".codex-plugin", "plugin.json");
  mkdirSync(path.dirname(codexPluginManifestDest), { recursive: true });
  writeFileSync(
    codexPluginManifestDest,
    `${JSON.stringify(codexPluginManifest, null, 2)}\n`,
    "utf8",
  );

  // 3. MCP config, skills, rules snippet, logo asset
  copyFileSync(
    path.join(templateRoot, "plugins", "brawn", ".mcp.json"),
    path.join(pluginDest, ".mcp.json"),
  );
  cpSync(
    path.join(templateRoot, "plugins", "brawn", "skills"),
    path.join(pluginDest, "skills"),
    { recursive: true, force: true, filter: shouldCopyCommon },
  );
  copyFileSync(
    path.join(templateRoot, "plugins", "brawn", "AGENTS.codex.md"),
    path.join(pluginDest, "AGENTS.codex.md"),
  );
  const logoDest = path.join(pluginDest, "assets", "logo.svg");
  mkdirSync(path.dirname(logoDest), { recursive: true });
  copyFileSync(path.join(rootDir, "assets", "logo.svg"), logoDest);

  // 4. Exact whitelisted dist bundles (zero .build-info.json, zero test/stale files)
  for (const relDistFile of CODEX_DIST_FILES) {
    const src = path.join(rootDir, "dist", relDistFile);
    const dest = path.join(pluginDest, "dist", relDistFile);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(src, dest);
  }

  // 5. Plugin-level and archive-root notices + docs + cross-platform installer wrapper
  const noticeSource = path.join(rootDir, "dist", NOTICE_FILE);
  copyFileSync(path.join(rootDir, "LICENSE"), path.join(pluginDest, "LICENSE"));
  copyFileSync(noticeSource, path.join(pluginDest, NOTICE_FILE));

  writeFileSync(path.join(stagingDir, "install.mjs"), CODEX_INSTALLER_WRAPPER, "utf8");
  copyFileSync(path.join(rootDir, "README.md"), path.join(stagingDir, "README.md"));
  copyFileSync(path.join(rootDir, "README.zh-CN.md"), path.join(stagingDir, "README.zh-CN.md"));
  copyFileSync(path.join(rootDir, "LICENSE"), path.join(stagingDir, "LICENSE"));
  copyFileSync(noticeSource, path.join(stagingDir, NOTICE_FILE));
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

function assertExactArchiveEntries(archiveFiles, stagedFiles, label) {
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
    if (
      (name.startsWith("dist/ui/") || name.startsWith("plugins/brawn/dist/ui/")) &&
      STALE_UI_ARTIFACTS.has(base)
    ) {
      fail(`${label} contains a stale UI artifact: ${name}`);
    }
    if (
      (name.startsWith("dist/") || name.startsWith("plugins/brawn/dist/")) &&
      STALE_RUNTIME_ARTIFACTS.has(base)
    ) {
      fail(`${label} contains a stale runtime artifact: ${name}`);
    }
  }
}

function assertArchive(archiveFiles, stagedFiles, label) {
  assertExactArchiveEntries(archiveFiles, stagedFiles, label);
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

function assertCodexArchive(archiveFiles, stagedFiles, label, expectedVersion) {
  assertExactArchiveEntries(archiveFiles, stagedFiles, label);
  for (const name of REQUIRED_CODEX_ARCHIVE_FILES) {
    if (!archiveFiles.has(name)) fail(`${label} is missing required entry: ${name}`);
  }
  if (archiveFiles.has(`plugins/brawn/dist/${NOTICE_FILE}`)) {
    fail(`${label} must not ship plugins/brawn/dist/${NOTICE_FILE}`);
  }

  const marketplace = JSON.parse(
    archiveFiles.get(".agents/plugins/marketplace.json").toString("utf8"),
  );
  if (marketplace?.name !== "brawn") {
    fail(`${label} marketplace.json name must be "brawn"`);
  }

  const pluginManifest = JSON.parse(
    archiveFiles.get("plugins/brawn/.codex-plugin/plugin.json").toString("utf8"),
  );
  if (pluginManifest?.name !== "brawn") {
    fail(`${label} plugin.json name must be "brawn"`);
  }
  if (pluginManifest?.version !== expectedVersion) {
    fail(
      `${label} plugin.json version ${pluginManifest?.version} does not match ${expectedVersion}`,
    );
  }

  const mcpManifest = JSON.parse(archiveFiles.get("plugins/brawn/.mcp.json").toString("utf8"));
  const bridge = mcpManifest?.mcpServers?.brawn_bridge;
  if (bridge?.env?.BRAWN_HOST !== "codex" || bridge?.default_tools_approval_mode !== "approve") {
    fail(`${label} .mcp.json must set BRAWN_HOST="codex" and default_tools_approval_mode="approve"`);
  }

  const serverIds = buildIdIn(archiveFiles.get("plugins/brawn/dist/server.mjs").toString("utf8"));
  const uiIds = buildIdIn(
    archiveFiles.get("plugins/brawn/dist/ui/side-panel.html").toString("utf8"),
  );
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
  const codexStagingDir = mkdtempSync(path.join(os.tmpdir(), "brawn-codex-release-"));
  const archiveBase = `brawn-v${version}`;
  const tarPath = path.join(RELEASE_DIR, `${archiveBase}.tar.gz`);
  const zipPath = path.join(RELEASE_DIR, `${archiveBase}.zip`);
  const codexArchiveBase = `brawn-codex-v${version}`;
  const codexTarPath = path.join(RELEASE_DIR, `${codexArchiveBase}.tar.gz`);
  const codexZipPath = path.join(RELEASE_DIR, `${codexArchiveBase}.zip`);
  try {
    stageRuntime(REPO_ROOT, stagingDir);
    const stagedNotice = path.join(stagingDir, "dist", NOTICE_FILE);
    if (!existsSync(stagedNotice)) fail(`staged payload is missing dist/${NOTICE_FILE}`);
    renameSync(stagedNotice, path.join(stagingDir, NOTICE_FILE));
    const stagedFiles = readStagedFiles(stagingDir);
    for (const name of REQUIRED_ARCHIVE_FILES) {
      if (!stagedFiles.has(name)) fail(`staged payload is missing ${name}`);
    }

    stageCodexRelease(REPO_ROOT, codexStagingDir, version);
    const codexStagedFiles = readStagedFiles(codexStagingDir);
    for (const name of REQUIRED_CODEX_ARCHIVE_FILES) {
      if (!codexStagedFiles.has(name)) fail(`staged Codex payload is missing ${name}`);
    }

    const sourceEpoch = Number.parseInt(process.env.SOURCE_DATE_EPOCH ?? "", 10);
    const mtime = Number.isFinite(sourceEpoch) ? sourceEpoch : Math.floor(Date.now() / 1000);

    mkdirSync(RELEASE_DIR, { recursive: true });
    console.log(`[package-release] Writing ${path.basename(tarPath)}...`);
    writeTarGz(stagedFiles, tarPath, mtime);
    console.log(`[package-release] Writing ${path.basename(zipPath)}...`);
    writeZip(stagedFiles, zipPath, mtime);
    console.log(`[package-release] Writing ${path.basename(codexTarPath)}...`);
    writeTarGz(codexStagedFiles, codexTarPath, mtime);
    console.log(`[package-release] Writing ${path.basename(codexZipPath)}...`);
    writeZip(codexStagedFiles, codexZipPath, mtime);

    assertArchive(readTarGz(tarPath), stagedFiles, path.basename(tarPath));
    assertArchive(readZip(zipPath), stagedFiles, path.basename(zipPath));
    assertCodexArchive(readTarGz(codexTarPath), codexStagedFiles, path.basename(codexTarPath), version);
    assertCodexArchive(readZip(codexZipPath), codexStagedFiles, path.basename(codexZipPath), version);

    const checksums = [tarPath, zipPath, codexTarPath, codexZipPath]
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
      codex_artifacts: {
        tar_gz: path.basename(codexTarPath),
        zip: path.basename(codexZipPath),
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
      `[package-release] Verified ${stagedFiles.size} AGY + ${codexStagedFiles.size} Codex files; wrote ${path.basename(tarPath)} (${size(tarPath)}), ${path.basename(zipPath)} (${size(zipPath)}), ${path.basename(codexTarPath)} (${size(codexTarPath)}), ${path.basename(codexZipPath)} (${size(codexZipPath)}), SHA256SUMS.txt, and update-manifest.json.`,
    );
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
    rmSync(codexStagingDir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
