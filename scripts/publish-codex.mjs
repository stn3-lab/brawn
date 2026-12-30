#!/usr/bin/env node
// Build and install/manage Brawn for Codex Desktop & CLI.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readBuildInfoHandoff } from "./build-info.mjs";
import { spawnNpmSync } from "./npm-runner.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = canonicalizePath(path.resolve(SCRIPT_DIR, ".."));
const HOME_DIR = canonicalizePath(path.resolve(os.homedir()));
const CLI_BUNDLE_PATH = path.join(REPO_ROOT, "dist", "codex-cli.mjs");
const STATE_DIR = resolveStateDir();

const STALE_UI_ARTIFACTS = ["dashboard.html", "cockpit-widget.js"];
const STALE_RUNTIME_FILES = ["dist/wait-jobs.mjs"];

const SUBCOMMANDS = new Set([
  "install",
  "upgrade",
  "uninstall",
  "status",
  "doctor",
  "cockpit",
  "help",
]);
const BUILD_COMMANDS = new Set(["install", "upgrade"]);
const VALUE_FLAGS = new Set(["--codex-home", "--state-dir", "--mode"]);
const BOOLEAN_FLAGS = new Set(["--with-hooks", "--purge-state", "--no-open", "--dry-run", "--json"]);

function usage(stream) {
  stream.write(
    [
      "Usage: npm run publish:codex -- [subcommand] [options]",
      "",
      "Subcommands (default: install):",
      "  install               Build and install Brawn for Codex Desktop & CLI",
      "  upgrade               Build and upgrade an existing Codex installation",
      "  uninstall             Cleanly remove Brawn from Codex",
      "  status                Show Codex installation, Daemon, and executor status",
      "  doctor                Run Codex + Brawn diagnostic checks",
      "  cockpit               Ensure the Brawn Daemon is running and open the Cockpit UI",
      "",
      "Options:",
      "  --skip-tests          Skip typecheck/unit tests (install/upgrade still runs build:all)",
      "  --codex-home <path>   Override Codex home directory (default: $CODEX_HOME or ~/.codex)",
      "  --state-dir <path>    Override Brawn state directory",
      "  --mode <plugin|mcp>   Install mode: native Codex plugin (default) or standalone MCP",
      "  --with-hooks          Merge optional Brawn guard hooks into hooks.json",
      "  --purge-state         (uninstall) Also remove Brawn's state directory",
      "  --no-open             (cockpit) Print the Cockpit URL without opening a browser",
      "  --dry-run             Preview changes without writing to disk",
      "  --json                Emit machine-readable JSON output",
      "  -h, --help            Show this help message",
      "  -v, --version         Print version",
      "",
    ].join("\n"),
  );
}

function fail(message, code = 1) {
  console.error(`[publish-codex] ERROR: ${message}`);
  process.exit(code);
}

function realpath(pathname) {
  const native = fs.realpathSync.native;
  return typeof native === "function" ? native(pathname) : fs.realpathSync(pathname);
}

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

function normalizeForCompare(pathname) {
  const resolved = path.normalize(path.resolve(pathname));
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

function isWithin(child, parent) {
  const normalizedChild = normalizeForCompare(child);
  const normalizedParent = normalizeForCompare(parent);
  if (normalizedChild === normalizedParent) return true;
  const prefix = normalizedParent.endsWith(path.sep)
    ? normalizedParent
    : normalizedParent + path.sep;
  return normalizedChild.startsWith(prefix);
}

function expandHome(rawPath) {
  if (rawPath === "~") return HOME_DIR;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(HOME_DIR, rawPath.slice(2));
  }
  return rawPath;
}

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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function cycleIdleDaemonIfStale(json) {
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
      logInfo(
        `[publish-codex] Cycled idle Brawn Daemon (pid ${pid}, build ${currentBuildId || "unknown"} -> ${newBuildId}).`,
        json,
      );
    } else if (response.status === 409) {
      logInfo(
        `[publish-codex] Deferred Brawn Daemon restart (pid ${pid}) because active jobs are running; it will upgrade once idle.`,
        json,
      );
    }
  } catch {
    // Daemon may have exited or be unreachable; never fail publish.
  }
}

function assertSafeCodexHome(codexHomeArg) {
  const raw = (codexHomeArg ?? process.env.CODEX_HOME ?? "").trim();
  const resolvedRaw = raw ? expandHome(raw) : path.join(HOME_DIR, ".codex");
  const target = canonicalizePath(path.resolve(REPO_ROOT, resolvedRaw));
  const root = canonicalizePath(path.parse(target).root);

  if (normalizeForCompare(target) === normalizeForCompare(root)) {
    fail(`refusing to target the filesystem root as --codex-home: ${target}`);
  }
  if (isWithin(HOME_DIR, target)) {
    fail(`refusing to target ${target}, which contains the home directory`);
  }
  if (isWithin(REPO_ROOT, target) || isWithin(target, REPO_ROOT)) {
    fail(`refusing to target ${target}, which overlaps the source checkout`);
  }
}

function parseArgs(argv) {
  let command = null;
  let skipTests = false;
  let dryRun = false;
  let json = false;
  let version = false;
  let codexHome;
  let stateDir;
  const forwarded = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-tests") {
      skipTests = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      usage(process.stdout);
      process.exit(0);
    }
    if (arg === "-v" || arg === "--version") {
      version = true;
      forwarded.push(arg);
      continue;
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      if (arg === "--dry-run") dryRun = true;
      if (arg === "--json") json = true;
      forwarded.push(arg);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        console.error(`[publish-codex] Missing value for ${arg}`);
        usage(process.stderr);
        process.exit(2);
      }
      if (arg === "--codex-home") codexHome = value;
      if (arg === "--state-dir") stateDir = value;
      if (arg === "--mode" && value !== "plugin" && value !== "mcp") {
        console.error(`[publish-codex] Invalid --mode "${value}" (expected "plugin" or "mcp")`);
        process.exit(2);
      }
      forwarded.push(arg, value);
      i += 1;
      continue;
    }
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0 && VALUE_FLAGS.has(arg.slice(0, eqIndex))) {
      const flag = arg.slice(0, eqIndex);
      const value = arg.slice(eqIndex + 1);
      if (!value) {
        console.error(`[publish-codex] Missing value for ${flag}`);
        usage(process.stderr);
        process.exit(2);
      }
      if (flag === "--codex-home") codexHome = value;
      if (flag === "--state-dir") stateDir = value;
      if (flag === "--mode" && value !== "plugin" && value !== "mcp") {
        console.error(`[publish-codex] Invalid --mode "${value}" (expected "plugin" or "mcp")`);
        process.exit(2);
      }
      forwarded.push(arg);
      continue;
    }
    if (arg.startsWith("-")) {
      console.error(`[publish-codex] Unknown option: ${arg}`);
      usage(process.stderr);
      process.exit(2);
    }
    if (command === null && SUBCOMMANDS.has(arg)) {
      command = arg;
      continue;
    }
    console.error(`[publish-codex] Unexpected argument: ${arg}`);
    usage(process.stderr);
    process.exit(2);
  }

  if (command === "help") {
    usage(process.stdout);
    process.exit(0);
  }

  return {
    command: command ?? (version ? null : "install"),
    skipTests,
    dryRun,
    json,
    version,
    codexHome,
    stateDir,
    forwarded,
  };
}

function logInfo(message, json) {
  if (json) {
    process.stderr.write(`${message}\n`);
  } else {
    console.log(message);
  }
}

function removeStaleArtifacts(root) {
  for (const artifact of STALE_UI_ARTIFACTS) {
    const stale = path.join(root, "dist", "ui", artifact);
    if (fs.existsSync(stale)) {
      fs.rmSync(stale, { force: true });
    }
  }
  for (const relative of STALE_RUNTIME_FILES) {
    const stale = path.join(root, relative);
    if (fs.existsSync(stale)) {
      fs.rmSync(stale, { force: true });
    }
  }
}

function runNpm(args, json) {
  logInfo(`[publish-codex] npm ${args.join(" ")}`, json);
  const result = spawnNpmSync(args, {
    cwd: REPO_ROOT,
    env: process.env,
    // Keep stdout clean when --json is requested so callers can parse JSON.
    stdio: json ? ["inherit", "pipe", "inherit"] : "inherit",
    encoding: json ? "utf8" : undefined,
  });
  if (json && result.stdout) {
    process.stderr.write(result.stdout);
  }
  if (result.error) fail(`could not run npm ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

async function main() {
  const { command, skipTests, dryRun, json, version, codexHome, stateDir, forwarded } = parseArgs(
    process.argv.slice(2),
  );

  if (command === "install" || command === "upgrade" || command === "uninstall") {
    assertSafeCodexHome(codexHome);
  }

  if (command !== null && BUILD_COMMANDS.has(command)) {
    removeStaleArtifacts(REPO_ROOT);
    if (skipTests) {
      logInfo(
        "[publish-codex] Building Node entrypoints and UI bundle (tests skipped)...",
        json,
      );
      runNpm(["run", "build:all"], json);
    } else {
      logInfo("[publish-codex] Typechecking, building, and running unit tests...", json);
      runNpm(["run", "typecheck"], json);
      runNpm(["run", "build:all"], json);
      runNpm(["run", "test:unit"], json);
    }
  } else if (!fs.existsSync(CLI_BUNDLE_PATH)) {
    logInfo("[publish-codex] dist/codex-cli.mjs not built yet; running build:all...", json);
    runNpm(["run", "build:all"], json);
  }

  if (!fs.existsSync(CLI_BUNDLE_PATH)) {
    fail("dist/codex-cli.mjs is missing after build; run npm run build:all");
  }

  const cliModule = await import(pathToFileURL(CLI_BUNDLE_PATH).href);
  if (typeof cliModule.runCodexCli !== "function") {
    fail("dist/codex-cli.mjs does not export runCodexCli");
  }

  const cliArgv = command ? [command, ...forwarded] : forwarded;
  const exitCode = await cliModule.runCodexCli(cliArgv, {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
    sourceRoot: REPO_ROOT,
  });

  if (exitCode !== 0) {
    process.exit(exitCode);
  }

  if (
    command === "install" &&
    !dryRun &&
    !codexHome &&
    !process.env.CODEX_HOME?.trim() &&
    !stateDir
  ) {
    await cycleIdleDaemonIfStale(json);
  }

  if (!version && !dryRun && !json && (command === "install" || command === "upgrade")) {
    console.log("");
    console.log("[publish-codex] Next steps:");
    console.log(
      "  1. Restart/reopen ChatGPT Desktop (or toggle 'Brawn' in Settings -> Plugins) so Codex loads the updated plugin.",
    );
    console.log(
      "  2. Open the live Brawn Cockpit anytime with: node dist/codex-cli.mjs cockpit",
    );
  }
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
