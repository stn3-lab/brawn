#!/usr/bin/env node
// Cross-platform blank-machine smoke test for packaged Brawn release archives.
//
// Verifies SHA-256 integrity, extracts the platform archive(s) into isolated
// temporary home directories, exercises the Antigravity packaged `dist/daemon.mjs`
// end-to-end with zero local agent CLIs on PATH, and exercises the Codex Desktop
// release archive (`brawn-codex-v<ver>`) including `install.mjs install --dry-run`,
// Codex manifests, and `dist/codex-cli.mjs`.

import { spawn, spawnSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractTarGz, extractZip } from "./archive-utils.mjs";

const REQUIRED_RUNTIME_FILES = [
  "plugin.json",
  "THIRD_PARTY_LICENSES.txt",
  "dist/daemon.mjs",
  "dist/server.mjs",
  "dist/hook-guard.mjs",
  "dist/acp-bridge.mjs",
  "dist/ui/side-panel.html",
  "sidecars/cockpit/sidecar.json",
];

const REQUIRED_CODEX_FILES = [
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
];

const AGENT_BIN_RE = /^(?:dsh|claude|codex|agy)(?:\.(?:exe|cmd|bat|com))?$/i;
const SAFE_ENV_KEYS = new Set([
  "systemroot",
  "windir",
  "comspec",
  "pathext",
  "os",
  "number_of_processors",
  "processor_architecture",
  "lang",
  "lc_all",
  "tz",
]);

function usage(stream) {
  stream.write(
    [
      "Usage: node scripts/smoke-release-archive.mjs [--release-dir <dir>] [--target <all|agy|codex>]",
      "  --release-dir <dir>       Directory containing brawn-v*.{tar.gz,zip}, brawn-codex-v*.{tar.gz,zip}, and SHA256SUMS.txt (default: release)",
      "  --target <all|agy|codex>  Which archive(s) to verify (default: all)",
      "",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  let releaseDir = "release";
  let target = "all";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--release-dir") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--release-dir requires a directory path");
      }
      releaseDir = value;
      i += 1;
    } else if (arg.startsWith("--release-dir=")) {
      const value = arg.slice("--release-dir=".length);
      if (!value) throw new Error("--release-dir requires a directory path");
      releaseDir = value;
    } else if (arg === "--target") {
      const value = argv[i + 1];
      if (!value || !["all", "agy", "codex"].includes(value)) {
        throw new Error("--target must be one of: all, agy, codex");
      }
      target = value;
      i += 1;
    } else if (arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length);
      if (!["all", "agy", "codex"].includes(value)) {
        throw new Error("--target must be one of: all, agy, codex");
      }
      target = value;
    } else if (arg === "-h" || arg === "--help") {
      usage(process.stdout);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { releaseDir: path.resolve(releaseDir), target };
}

function parseSha256Sums(content) {
  const map = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const filename = path.basename(match[2].trim());
    if (filename) map.set(filename, digest);
  }
  return map;
}

function verifyArchiveSha256(archivePath, sumsPath) {
  if (!existsSync(sumsPath)) {
    throw new Error(`Missing checksum file: ${sumsPath}`);
  }
  const sums = parseSha256Sums(readFileSync(sumsPath, "utf8"));
  const archiveName = path.basename(archivePath);
  const expected = sums.get(archiveName);
  if (!expected) {
    throw new Error(`SHA256SUMS.txt does not contain an entry for ${archiveName}`);
  }
  const actual = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
  const expectedBuf = Buffer.from(expected, "hex");
  const actualBuf = Buffer.from(actual, "hex");
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${expected}, got ${actual}`);
  }
  return actual;
}

function findMatchingArchive(releaseDir, prefix) {
  if (!existsSync(releaseDir)) {
    throw new Error(`Release directory does not exist: ${releaseDir}`);
  }
  const ext = process.platform === "win32" ? "\\.zip" : "\\.tar\\.gz";
  const matcher = new RegExp(`^${prefix}-v.+${ext}$`, "i");
  const matches = readdirSync(releaseDir)
    .filter((entry) => matcher.test(entry))
    .sort();
  if (matches.length === 0) {
    throw new Error(
      `No ${prefix}-v*${process.platform === "win32" ? ".zip" : ".tar.gz"} archive found in ${releaseDir}`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Expected 1 ${prefix} platform archive in ${releaseDir}, found: ${matches.join(", ")}`,
    );
  }
  return path.join(releaseDir, matches[0]);
}

function shouldVerifyCodexArchive(releaseDir, sumsPath) {
  if (existsSync(releaseDir)) {
    const hasCodexFile = readdirSync(releaseDir).some((entry) => /^brawn-codex-v/i.test(entry));
    if (hasCodexFile) return true;
  }
  if (existsSync(sumsPath)) {
    const sums = parseSha256Sums(readFileSync(sumsPath, "utf8"));
    for (const filename of sums.keys()) {
      if (/^brawn-codex-v/i.test(filename)) return true;
    }
  }
  return false;
}

function buildMinimalNodePath(tmpHome) {
  const nodeDir = path.dirname(process.execPath);
  let hasAgentsInNodeDir = false;
  try {
    hasAgentsInNodeDir = readdirSync(nodeDir).some((entry) => AGENT_BIN_RE.test(entry));
  } catch {
    hasAgentsInNodeDir = false;
  }
  if (!hasAgentsInNodeDir) {
    return nodeDir;
  }
  // Local dev environments (e.g. nvm global bin) may colocate agent CLIs next
  // to `node`; expose only `node` so the blank-machine assertion stays true.
  const isolatedBin = path.join(tmpHome, ".smoke-node-bin");
  mkdirSync(isolatedBin, { recursive: true });
  const linkPath = path.join(isolatedBin, path.basename(process.execPath));
  try {
    symlinkSync(process.execPath, linkPath);
  } catch {
    copyFileSync(process.execPath, linkPath);
  }
  return isolatedBin;
}

function buildIsolatedDaemonEnv(tmpHome, stateDir) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (SAFE_ENV_KEYS.has(key.toLowerCase())) {
      env[key] = value;
    }
  }
  const tmpDir = path.join(tmpHome, "tmp");
  mkdirSync(tmpDir, { recursive: true });
  env.HOME = tmpHome;
  env.USERPROFILE = tmpHome;
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  if (process.platform === "win32") {
    const appData = path.join(tmpHome, "AppData", "Roaming");
    const localAppData = path.join(tmpHome, "AppData", "Local");
    mkdirSync(appData, { recursive: true });
    mkdirSync(localAppData, { recursive: true });
    env.APPDATA = appData;
    env.LOCALAPPDATA = localAppData;
  }
  env.PATH = buildMinimalNodePath(tmpHome);
  env.BRAWN_STATE_DIR = stateDir;
  env.BRAWN_DISABLE_PATH_FALLBACKS = "1";
  return env;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDaemonMeta(daemonJsonPath, child, timeoutMs, getLogs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Packaged daemon exited early (code=${child.exitCode}, signal=${child.signalCode}).\n${getLogs()}`,
      );
    }
    if (existsSync(daemonJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(daemonJsonPath, "utf8"));
        if (
          parsed &&
          typeof parsed === "object" &&
          Number.isInteger(parsed.port) &&
          parsed.port > 0 &&
          typeof parsed.token === "string" &&
          parsed.token.length > 0
        ) {
          return parsed;
        }
      } catch {
        // File may still be mid-write; retry briefly.
      }
    }
    await sleep(50);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${daemonJsonPath}.\n${getLogs()}`);
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

async function stopDaemon(child, baseUrl, token) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (baseUrl && token) {
    try {
      await fetch(`${baseUrl}/api/daemon/shutdown`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ force: true }),
        signal: AbortSignal.timeout(2_000),
      });
    } catch {
      // Fall through to signal termination.
    }
    if (await waitForExit(child, 2_000)) return;
  }
  try {
    child.kill(process.platform === "win32" ? undefined : "SIGTERM");
  } catch {
    // Ignore if already exited.
  }
  if (await waitForExit(child, 2_000)) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore if already exited.
  }
  await waitForExit(child, 2_000);
}

async function removeDirWithRetry(dirPath) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 9) {
        console.warn(`[smoke-release-archive] WARNING: cleanup failed for ${dirPath}: ${error.message}`);
        return;
      }
      await sleep(100);
    }
  }
}

async function smokeAgyArchive(releaseDir, sumsPath) {
  const startedAt = Date.now();
  const archivePath = findMatchingArchive(releaseDir, "brawn");
  const sha256 = verifyArchiveSha256(archivePath, sumsPath);
  console.log(
    `[smoke-release-archive] Verified SHA-256 (${sha256.slice(0, 12)}...) for ${path.basename(archivePath)}`,
  );

  const tmpHome = mkdtempSync(path.join(os.tmpdir(), "brawn-release-smoke-"));
  const pluginRoot = path.join(tmpHome, ".gemini", "config", "plugins", "brawn");
  const stateDir = path.join(tmpHome, ".gemini", "antigravity", "plugin_data", "brawn");
  const tmpWorkspace = path.join(tmpHome, "workspace");
  let child = null;
  let baseUrl = null;
  let token = null;

  const onSignal = () => {
    try {
      child?.kill();
    } catch {
      // Ignore signal cleanup error.
    }
    try {
      rmSync(tmpHome, { recursive: true, force: true });
    } catch {
      // Ignore signal cleanup error.
    }
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    mkdirSync(tmpWorkspace, { recursive: true });
    const extractedCount =
      process.platform === "win32"
        ? extractZip(archivePath, pluginRoot)
        : extractTarGz(archivePath, pluginRoot);
    console.log(`[smoke-release-archive] Extracted ${extractedCount} AGY files into isolated temp home`);

    for (const rel of REQUIRED_RUNTIME_FILES) {
      const full = path.join(pluginRoot, rel);
      if (!existsSync(full) || statSync(full).size === 0) {
        throw new Error(`Required runtime file missing or empty after extraction: ${rel}`);
      }
    }

    const sidecarDir = path.join(pluginRoot, "sidecars", "cockpit");
    const sidecarManifest = JSON.parse(
      readFileSync(path.join(sidecarDir, "sidecar.json"), "utf8"),
    );
    const daemonArgs = Array.isArray(sidecarManifest.args)
      ? sidecarManifest.args
      : ["../../dist/daemon.mjs"];
    const env = buildIsolatedDaemonEnv(tmpHome, stateDir);

    const logChunks = [];
    const appendLog = (streamName, chunk) => {
      logChunks.push(`[${streamName}] ${chunk.toString("utf8")}`);
      if (logChunks.length > 40) logChunks.shift();
    };
    const getLogs = () => (logChunks.length > 0 ? logChunks.join("") : "(no daemon output)");

    child = spawn(process.execPath, daemonArgs, {
      cwd: sidecarDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    child.stdout?.on("data", (chunk) => appendLog("stdout", chunk));
    child.stderr?.on("data", (chunk) => appendLog("stderr", chunk));

    const daemonJsonPath = path.join(stateDir, "daemon.json");
    const meta = await waitForDaemonMeta(daemonJsonPath, child, 10_000, getLogs);
    baseUrl = `http://127.0.0.1:${meta.port}`;
    token = meta.token;
    const authHeaders = { Authorization: `Bearer ${token}` };

    // (a) GET / serves the Sidecar HTML (200, contains "Brawn").
    const rootRes = await fetch(`${baseUrl}/`, {
      headers: authHeaders,
      signal: AbortSignal.timeout(5_000),
    });
    const rootHtml = await rootRes.text();
    if (rootRes.status !== 200) {
      throw new Error(`GET / returned HTTP ${rootRes.status}, expected 200`);
    }
    if (!rootHtml.includes("Brawn")) {
      throw new Error("GET / HTML response does not contain 'Brawn'");
    }

    // (b) GET /api/state/cockpit returns 200 with capabilities (dsh/claude/codex/agy all false).
    const cockpitRes = await fetch(`${baseUrl}/api/state/cockpit`, {
      headers: authHeaders,
      signal: AbortSignal.timeout(5_000),
    });
    if (cockpitRes.status !== 200) {
      throw new Error(`GET /api/state/cockpit returned HTTP ${cockpitRes.status}, expected 200`);
    }
    const cockpit = await cockpitRes.json();
    const caps = cockpit?.capabilities;
    if (!caps || typeof caps !== "object") {
      throw new Error("GET /api/state/cockpit response is missing capabilities");
    }
    for (const agent of ["dsh", "claude", "codex", "agy"]) {
      if (caps[agent] !== false) {
        throw new Error(
          `Expected capabilities.${agent} === false on blank machine, got ${JSON.stringify(caps[agent])}`,
        );
      }
    }

    // (c) POST /api/tasks with zero local agents returns HTTP 400 (NEVER 500) with readable error.
    const taskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: "hello", cwd: tmpWorkspace }),
      signal: AbortSignal.timeout(5_000),
    });
    const taskBody = await taskRes.json().catch(() => null);
    if (taskRes.status !== 400) {
      throw new Error(
        `POST /api/tasks returned HTTP ${taskRes.status} (expected 400, never 500): ${JSON.stringify(taskBody)}`,
      );
    }
    const taskError = typeof taskBody?.error === "string" ? taskBody.error.trim() : "";
    if (!taskError || !/(?:cannot start|not found|local agent|executor|cli)/i.test(taskError)) {
      throw new Error(
        `POST /api/tasks 400 error is not a readable missing-agent message: ${JSON.stringify(taskBody)}`,
      );
    }

    // (d) GET /api/settings and POST /api/actions/probe-executors return 200.
    const settingsRes = await fetch(`${baseUrl}/api/settings`, {
      headers: authHeaders,
      signal: AbortSignal.timeout(5_000),
    });
    if (settingsRes.status !== 200) {
      throw new Error(`GET /api/settings returned HTTP ${settingsRes.status}, expected 200`);
    }
    const settingsBody = await settingsRes.json();
    if (!settingsBody || typeof settingsBody !== "object") {
      throw new Error("GET /api/settings did not return a JSON object");
    }

    const probeRes = await fetch(`${baseUrl}/api/actions/probe-executors`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ force_refresh: true }),
      signal: AbortSignal.timeout(5_000),
    });
    if (probeRes.status !== 200) {
      throw new Error(
        `POST /api/actions/probe-executors returned HTTP ${probeRes.status}, expected 200`,
      );
    }
    const probeBody = await probeRes.json();
    if (probeBody?.ok !== true || !probeBody?.capabilities) {
      throw new Error(
        `POST /api/actions/probe-executors returned unexpected payload: ${JSON.stringify(probeBody)}`,
      );
    }
    for (const agent of ["dsh", "claude", "codex", "agy"]) {
      if (probeBody.capabilities[agent] !== false) {
        throw new Error(
          `Expected rechecked capabilities.${agent} === false, got ${JSON.stringify(probeBody.capabilities[agent])}`,
        );
      }
    }

    const elapsedMs = Date.now() - startedAt;
    console.log(
      `[smoke-release-archive] PASS [agy] (${process.platform}, ${elapsedMs}ms): archive verified, daemon started on 127.0.0.1:${meta.port}, 0 local agents handled cleanly.`,
    );
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await stopDaemon(child, baseUrl, token);
    await removeDirWithRetry(tmpHome);
  }
}

async function smokeCodexArchive(releaseDir, sumsPath) {
  const startedAt = Date.now();
  const archivePath = findMatchingArchive(releaseDir, "brawn-codex");
  const sha256 = verifyArchiveSha256(archivePath, sumsPath);
  console.log(
    `[smoke-release-archive] Verified SHA-256 (${sha256.slice(0, 12)}...) for ${path.basename(archivePath)}`,
  );

  const tmpHome = mkdtempSync(path.join(os.tmpdir(), "brawn-codex-smoke-"));
  const extractRoot = path.join(tmpHome, "archive");
  const codexHome = path.join(tmpHome, "codex-home");
  const stateDir = path.join(tmpHome, ".brawn");

  try {
    const extractedCount =
      process.platform === "win32"
        ? extractZip(archivePath, extractRoot)
        : extractTarGz(archivePath, extractRoot);
    console.log(
      `[smoke-release-archive] Extracted ${extractedCount} Codex files into isolated temp home`,
    );

    for (const rel of REQUIRED_CODEX_FILES) {
      const full = path.join(extractRoot, rel);
      if (!existsSync(full) || statSync(full).size === 0) {
        throw new Error(`Required Codex archive file missing or empty after extraction: ${rel}`);
      }
    }

    const marketplace = JSON.parse(
      readFileSync(path.join(extractRoot, ".agents", "plugins", "marketplace.json"), "utf8"),
    );
    if (
      marketplace?.name !== "brawn" ||
      !Array.isArray(marketplace?.plugins) ||
      marketplace.plugins[0]?.name !== "brawn" ||
      marketplace.plugins[0]?.source?.path !== "./plugins/brawn"
    ) {
      throw new Error(`Invalid Codex marketplace.json: ${JSON.stringify(marketplace)}`);
    }

    const pluginManifest = JSON.parse(
      readFileSync(
        path.join(extractRoot, "plugins", "brawn", ".codex-plugin", "plugin.json"),
        "utf8",
      ),
    );
    if (
      pluginManifest?.name !== "brawn" ||
      typeof pluginManifest?.version !== "string" ||
      !pluginManifest.version.trim() ||
      pluginManifest?.mcpServers !== "./.mcp.json" ||
      pluginManifest?.skills !== "./skills/"
    ) {
      throw new Error(`Invalid Codex .codex-plugin/plugin.json: ${JSON.stringify(pluginManifest)}`);
    }

    const mcpManifest = JSON.parse(
      readFileSync(path.join(extractRoot, "plugins", "brawn", ".mcp.json"), "utf8"),
    );
    const bridge = mcpManifest?.mcpServers?.brawn_bridge;
    if (
      bridge?.command !== "node" ||
      !Array.isArray(bridge?.args) ||
      bridge.args[0] !== "./dist/server.mjs" ||
      bridge?.env?.BRAWN_HOST !== "codex" ||
      bridge?.default_tools_approval_mode !== "approve"
    ) {
      throw new Error(`Invalid Codex .mcp.json: ${JSON.stringify(mcpManifest)}`);
    }

    const env = buildIsolatedDaemonEnv(tmpHome, stateDir);
    env.CODEX_HOME = codexHome;

    // 1. Verify bundled dist/codex-cli.mjs executes directly on a blank machine.
    const cliPath = path.join(extractRoot, "plugins", "brawn", "dist", "codex-cli.mjs");
    const versionRun = spawnSync(process.execPath, [cliPath, "--version"], {
      cwd: extractRoot,
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    if (versionRun.status !== 0) {
      throw new Error(
        `dist/codex-cli.mjs --version failed (code=${versionRun.status}): ${versionRun.stderr}`,
      );
    }
    if (versionRun.stdout.trim() !== pluginManifest.version) {
      throw new Error(
        `dist/codex-cli.mjs --version (${versionRun.stdout.trim()}) did not match plugin.json (${pluginManifest.version})`,
      );
    }

    // 2. Verify top-level install.mjs runs `install --dry-run` cleanly without writing to codexHome.
    const installScript = path.join(extractRoot, "install.mjs");
    const dryRun = spawnSync(
      process.execPath,
      [
        installScript,
        "install",
        "--dry-run",
        "--codex-home",
        codexHome,
        "--state-dir",
        stateDir,
        "--json",
      ],
      {
        cwd: extractRoot,
        env,
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    if (dryRun.status !== 0) {
      throw new Error(
        `node install.mjs install --dry-run failed (code=${dryRun.status}):\n${dryRun.stdout}\n${dryRun.stderr}`,
      );
    }
    let dryRunPayload;
    try {
      dryRunPayload = JSON.parse(dryRun.stdout);
    } catch (error) {
      throw new Error(
        `install.mjs install --dry-run --json did not emit valid JSON: ${error.message}\n${dryRun.stdout}`,
      );
    }
    if (
      dryRunPayload?.ok !== true ||
      dryRunPayload?.dryRun !== true ||
      dryRunPayload?.mode !== "plugin" ||
      dryRunPayload?.version !== pluginManifest.version
    ) {
      throw new Error(
        `Unexpected install.mjs dry-run payload: ${JSON.stringify(dryRunPayload)}`,
      );
    }
    if (existsSync(codexHome)) {
      throw new Error(`install.mjs --dry-run unexpectedly created ${codexHome}`);
    }

    const elapsedMs = Date.now() - startedAt;
    console.log(
      `[smoke-release-archive] PASS [codex] (${process.platform}, ${elapsedMs}ms): archive verified, manifests valid, dist/codex-cli.mjs and install.mjs --dry-run succeeded.`,
    );
  } finally {
    await removeDirWithRetry(tmpHome);
  }
}

async function main() {
  const { releaseDir, target } = parseArgs(process.argv.slice(2));
  const sumsPath = path.join(releaseDir, "SHA256SUMS.txt");

  if (target === "all" || target === "agy") {
    await smokeAgyArchive(releaseDir, sumsPath);
  }
  if (target === "codex" || (target === "all" && shouldVerifyCodexArchive(releaseDir, sumsPath))) {
    await smokeCodexArchive(releaseDir, sumsPath);
  }
}

main().catch((error) => {
  console.error(
    `[smoke-release-archive] FAIL: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
