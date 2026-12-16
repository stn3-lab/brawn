import { test } from "vitest";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";

import {
  ALLOWED_DOWNLOAD_HOSTS,
  CRITICAL_CHECK_INTERVAL_SEC,
  NORMAL_CHECK_INTERVAL_SEC,
  assertAllowedUrl,
  checkForUpdate,
  cleanupLegacyUpgradeDirs,
  compareSemver,
  detectInstallSource,
  dismissUpdateVersion,
  getUpdateSnapshot,
  isCheckDue,
  parseGitHubRelease,
  parseReleaseBodyMarkers,
  parseUpdateManifest,
  performSelfUpgrade,
  prepareMarketplaceMigration,
  readUpdateCache,
  writeUpdateCache,
} from "./updater";
import {
  MAX_EXTRACTED_BYTES,
  extractTarGzToDir,
  extractZipToDir,
} from "./updater/archive";
import { updateUnifiedSettings } from "./settings";
import { preInvocationPanelPill } from "../guard/hook_guard";

function tmp(prefix = "brawn-updater-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function oct(value: number, width: number): string {
  return `${Math.max(0, Math.floor(value)).toString(8).padStart(width - 1, "0")}\0`;
}

function buildTarGz(files: Record<string, string | Buffer>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, raw] of Object.entries(files)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, "utf8");
    header.write(oct(0o644, 8), 100, 8, "ascii");
    header.write(oct(0, 8), 108, 8, "ascii");
    header.write(oct(0, 8), 116, 8, "ascii");
    header.write(oct(data.length, 12), 124, 12, "ascii");
    header.write(oct(1_700_000_000, 12), 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header, data);
    const rem = data.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function buildZip(files: Record<string, string | Buffer>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  let entryCount = 0;

  for (const [name, raw] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // store (method 0)
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10); // store (method 0)
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, data);
    centralParts.push(central);
    offset += local.length + data.length;
    entryCount += 1;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeFsError(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("detectInstallSource distinguishes dev_repo, marketplace, and github installs", () => {
  const base = tmp();
  try {
    const devRepo = path.join(base, "dev-brawn");
    fs.mkdirSync(path.join(devRepo, ".git"), { recursive: true });
    assert.equal(detectInstallSource(devRepo, { homeDir: base }), "dev_repo");

    const partnersDir = path.join(base, "antigravity-plugins-partners", "brawn");
    fs.mkdirSync(partnersDir, { recursive: true });
    assert.equal(detectInstallSource(partnersDir, { homeDir: base }), "marketplace");

    const catalogDir = path.join(base, "plugins", "123456", "brawn");
    fs.mkdirSync(catalogDir, { recursive: true });
    assert.equal(detectInstallSource(catalogDir, { homeDir: base }), "marketplace");

    const manualDir = path.join(base, ".gemini", "config", "plugins", "brawn");
    fs.mkdirSync(manualDir, { recursive: true });
    assert.equal(detectInstallSource(manualDir, { homeDir: base }), "github");

    // Provenance in ~/.gemini/config/config.json identifies Marketplace installs.
    const configFile = path.join(base, ".gemini", "config", "config.json");
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        plugins: {
          brawn: {
            installedFrom: {
              id: "antigravity-plugins-partners/plugin/brawn",
              marketplace: "antigravity-plugins-partners",
              version: "0.2.1",
            },
          },
        },
      }),
      "utf8",
    );
    assert.equal(detectInstallSource(manualDir, { homeDir: base }), "marketplace");
  } finally {
    cleanup(base);
  }
});

test("compareSemver orders pre-releases strictly below stable releases", () => {
  assert.equal(compareSemver("0.2.0-beta", "0.2.0"), -1);
  assert.equal(compareSemver("0.2.0", "0.2.1"), -1);
  assert.equal(compareSemver("0.2.0-alpha", "0.2.0-beta"), -1);
  assert.equal(compareSemver("0.2.0-beta.2", "0.2.0-beta.11"), -1);
  assert.equal(compareSemver("v0.2.0", "0.2.0"), 0);
  assert.equal(compareSemver("0.2.1", "0.2.0-beta"), 1);
});

test("release parser supports HTML body markers and update-manifest.json", () => {
  const markers = parseReleaseBodyMarkers(
    [
      "<!-- brawn-update: critical -->",
      "<!-- brawn-min-version: 0.2.0 -->",
      "<!-- brawn-marketplace-id: antigravity-plugins-partners/plugin/brawn -->",
      "<!-- brawn-marketplace-url: antigravity://plugin/brawn?marketplace=antigravity-plugins-partners -->",
      "",
      "## Hotfix",
      "- Fixes critical wake loop regression on macOS.",
    ].join("\n"),
  );
  assert.equal(markers.urgency, "critical");
  assert.equal(markers.min_version, "0.2.0");
  assert.equal(markers.marketplace_id, "antigravity-plugins-partners/plugin/brawn");
  assert.equal(
    markers.marketplace_url,
    "antigravity://plugin/brawn?marketplace=antigravity-plugins-partners",
  );
  assert.match(markers.summary ?? "", /Hotfix/);

  const manifest = parseUpdateManifest({
    schema_version: 1,
    version: "0.2.1",
    tag: "v0.2.1",
    urgency: "critical",
    min_version: "0.2.0",
    summary: "Security and stability fix",
    assets: {
      tar_gz: "brawn-v0.2.1.tar.gz",
      zip: "brawn-v0.2.1.zip",
      sha256sums: "SHA256SUMS.txt",
    },
  });
  assert.ok(manifest);
  assert.equal(manifest.version, "0.2.1");
  assert.equal(manifest.urgency, "critical");

  const parsed = parseGitHubRelease(
    [
      {
        tag_name: "v0.2.1",
        html_url: "https://github.com/stn3-lab/brawn/releases/tag/v0.2.1",
        body: "<!-- brawn-update: critical -->\nFixes crash.",
        published_at: "2026-12-15T00:00:00Z",
        assets: [
          {
            name: "brawn-v0.2.1.tar.gz",
            browser_download_url:
              "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/brawn-v0.2.1.tar.gz",
          },
          {
            name: "SHA256SUMS.txt",
            browser_download_url:
              "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/SHA256SUMS.txt",
          },
        ],
      },
    ],
    manifest,
  );
  assert.ok(parsed);
  assert.equal(parsed.version, "0.2.1");
  assert.equal(parsed.urgency, "critical");
  assert.equal(parsed.summary, "Security and stability fix");
  assert.equal(
    parsed.assets.tar_gz_url,
    "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/brawn-v0.2.1.tar.gz",
  );
});

test("checkForUpdate honors 24h normal / 4h critical cache, install_source, update_check_enabled, and offline fail-silent", async () => {
  const base = tmp();
  try {
    const stateDir = path.join(base, "state");
    const pluginRoot = path.join(base, "plugins", "brawn");
    fs.mkdirSync(pluginRoot, { recursive: true });
    let nowSec = 1_700_000_000;
    let fetches = 0;

    const mockFetch = async () => {
      fetches += 1;
      return jsonResponse([
        {
          tag_name: "v0.2.1",
          html_url: "https://github.com/stn3-lab/brawn/releases/tag/v0.2.1",
          body: "Normal polish release.",
          assets: [
            {
              name: "brawn-v0.2.1.tar.gz",
              browser_download_url:
                "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/brawn-v0.2.1.tar.gz",
            },
            {
              name: "SHA256SUMS.txt",
              browser_download_url:
                "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/SHA256SUMS.txt",
            },
          ],
        },
      ]);
    };

    const first = await checkForUpdate({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      homeDir: base,
      now: () => nowSec,
      fetchImpl: mockFetch,
      env: {},
    });
    assert.equal(fetches, 1);
    assert.equal(first.available, true);
    assert.equal(first.latest_version, "0.2.1");
    assert.equal(first.urgency, "normal");

    // Within 24h normal window: cache hit, zero extra fetches.
    nowSec += NORMAL_CHECK_INTERVAL_SEC - 60;
    await checkForUpdate({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      homeDir: base,
      now: () => nowSec,
      fetchImpl: mockFetch,
      env: {},
    });
    assert.equal(fetches, 1);

    // After 24h: refreshes.
    nowSec += 120;
    await checkForUpdate({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      homeDir: base,
      now: () => nowSec,
      fetchImpl: mockFetch,
      env: {},
    });
    assert.equal(fetches, 2);

    // Critical urgency uses 4h interval.
    const cache = readUpdateCache(stateDir);
    cache.urgency = "critical";
    cache.checked_at = nowSec;
    writeUpdateCache(stateDir, cache);
    assert.equal(isCheckDue(cache, nowSec + CRITICAL_CHECK_INTERVAL_SEC - 10, "0.2.0-beta"), false);
    assert.equal(isCheckDue(cache, nowSec + CRITICAL_CHECK_INTERVAL_SEC + 10, "0.2.0-beta"), true);

    // Dismissing a version hides normal updates, NOT critical ones.
    dismissUpdateVersion(stateDir, "0.2.1");
    const criticalSnap = getUpdateSnapshot({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      homeDir: base,
      env: {},
    });
    assert.equal(criticalSnap.dismissed, false);

    // Disabled update_check_enabled skips network.
    updateUnifiedSettings(stateDir, { update_check_enabled: false }, { env: {} });
    await checkForUpdate({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      homeDir: base,
      force: true,
      fetchImpl: mockFetch,
      env: {},
    });
    assert.equal(fetches, 2);

    // Non-github install (dev_repo) skips network.
    const devRepo = path.join(base, "dev");
    fs.mkdirSync(path.join(devRepo, ".git"), { recursive: true });
    updateUnifiedSettings(stateDir, { update_check_enabled: true }, { env: {} });
    await checkForUpdate({
      stateDir,
      pluginRoot: devRepo,
      currentVersion: "0.2.0-beta",
      homeDir: base,
      force: true,
      fetchImpl: mockFetch,
      env: {},
    });
    assert.equal(fetches, 2);

    // Offline / 403 rate-limit fails silently and returns cached state.
    const offline = await checkForUpdate({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      homeDir: base,
      force: true,
      fetchImpl: async () => {
        throw new Error("ENOTFOUND");
      },
      env: {},
    });
    assert.equal(offline.latest_version, "0.2.1");
  } finally {
    cleanup(base);
  }
});

test("performSelfUpgrade enforces strict HTTPS allowlist, SHA-256 verification, atomic swap, and preserves plugin_data", async () => {
  const base = tmp();
  try {
    const stateDir = path.join(base, "plugin_data", "brawn");
    const pluginRoot = path.join(base, "plugins", "brawn");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
    fs.writeFileSync(
      path.join(pluginRoot, "plugin.json"),
      JSON.stringify({ name: "brawn", version: "0.2.0-beta" }),
      "utf8",
    );
    fs.writeFileSync(path.join(pluginRoot, "old.txt"), "old-file", "utf8");

    // Host allowlist rejects HTTP and untrusted domains.
    assert.throws(
      () => assertAllowedUrl("http://github.com/stn3-lab/brawn/a.tar.gz", ALLOWED_DOWNLOAD_HOSTS),
      /Disallowed protocol/,
    );
    assert.throws(
      () => assertAllowedUrl("https://evil.example.com/brawn.tar.gz", ALLOWED_DOWNLOAD_HOSTS),
      /Disallowed host/,
    );

    const archive = buildTarGz({
      "plugin.json": JSON.stringify({ name: "brawn", version: "0.2.1" }),
      "dist/daemon.mjs": "// upgraded daemon\n",
    });
    const goodSha = createHash("sha256").update(archive).digest("hex");
    const badSha = "0".repeat(64);
    const archiveUrl =
      "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/brawn-v0.2.1.tar.gz";
    const sumsUrl =
      "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/SHA256SUMS.txt";

    writeUpdateCache(stateDir, {
      checked_at: 1_700_000_000,
      latest_version: "0.2.1",
      release_url: "https://github.com/stn3-lab/brawn/releases/tag/v0.2.1",
      summary: "Upgrade test",
      urgency: "normal",
      min_version: null,
      published_at: null,
      marketplace_id: null,
      marketplace_url: null,
      assets: {
        tar_gz_url: archiveUrl,
        zip_url: null,
        sha256sums_url: sumsUrl,
        manifest_url: null,
      },
      dismissed_version: null,
      announced_critical_version: null,
    });

    // 1) SHA-256 mismatch aborts BEFORE modifying pluginRoot.
    const badResult = await performSelfUpgrade({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      platform: "darwin",
      homeDir: base,
      env: {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === sumsUrl) return new Response(`${badSha}  brawn-v0.2.1.tar.gz\n`, { status: 200 });
        if (url === archiveUrl) return new Response(new Uint8Array(archive), { status: 200 });
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(badResult.ok, false);
    assert.match(badResult.error, /SHA-256/i);
    assert.equal(fs.existsSync(path.join(pluginRoot, "old.txt")), true);

    // 2) Redirect to disallowed host is rejected.
    const badRedirect = await performSelfUpgrade({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      platform: "darwin",
      homeDir: base,
      env: {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === sumsUrl) return new Response(`${goodSha}  brawn-v0.2.1.tar.gz\n`, { status: 200 });
        if (url === archiveUrl) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example.com/payload.tar.gz" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(badRedirect.ok, false);
    assert.match(badRedirect.error, /Disallowed host/i);

    // 3) Valid SHA-256 + allowed redirect performs atomic swap and preserves plugin_data.
    const cdnUrl = "https://objects.githubusercontent.com/brawn/brawn-v0.2.1.tar.gz";
    const okResult = await performSelfUpgrade({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      platform: "darwin",
      homeDir: base,
      env: {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === sumsUrl) return new Response(`${goodSha}  brawn-v0.2.1.tar.gz\n`, { status: 200 });
        if (url === archiveUrl) {
          return new Response(null, { status: 302, headers: { location: cdnUrl } });
        }
        if (url === cdnUrl) return new Response(new Uint8Array(archive), { status: 200 });
        return new Response("not found", { status: 404 });
      },
    });
    assert.deepEqual(okResult, { ok: true, version: "0.2.1", requires_reload: true });
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8")).version,
      "0.2.1",
    );
    assert.equal(fs.existsSync(path.join(pluginRoot, "old.txt")), false);
    assert.equal(fs.existsSync(path.join(stateDir, "config.json")), true);
    assert.deepEqual(fs.readdirSync(path.dirname(pluginRoot)), ["brawn"]);
    assert.equal(fs.existsSync(path.join(stateDir, ".upgrade-staging")), false);
    assert.equal(fs.existsSync(path.join(stateDir, ".upgrade-backup")), false);
  } finally {
    cleanup(base);
  }
});

test("performSelfUpgrade on win32 and on POSIX rename EPERM uses crash-safe in-place overlay and never pollutes plugins/", async () => {
  const base = tmp();
  try {
    // --- Part 1: Windows (platform: "win32") with ZIP archive + transient EBUSY retry ---
    const winStateDir = path.join(base, "win", "plugin_data", "brawn");
    const winPluginsDir = path.join(base, "win", "plugins");
    const winPluginRoot = path.join(winPluginsDir, "brawn");
    fs.mkdirSync(winStateDir, { recursive: true });
    fs.mkdirSync(path.join(winPluginRoot, "dist"), { recursive: true });
    fs.mkdirSync(path.join(winPluginRoot, "obsolete"), { recursive: true });
    fs.writeFileSync(path.join(winStateDir, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
    fs.writeFileSync(
      path.join(winPluginRoot, "plugin.json"),
      JSON.stringify({ name: "brawn", version: "0.2.0-beta" }),
      "utf8",
    );
    fs.writeFileSync(path.join(winPluginRoot, "dist", "daemon.mjs"), "// old daemon\n", "utf8");
    fs.writeFileSync(path.join(winPluginRoot, "old.txt"), "stale", "utf8");
    fs.writeFileSync(path.join(winPluginRoot, "obsolete", "nested.txt"), "stale-nested", "utf8");

    const zipArchive = buildZip({
      "plugin.json": JSON.stringify({ name: "brawn", version: "0.2.1" }),
      "README.md": "# Brawn 0.2.1\n",
      "dist/daemon.mjs": "// upgraded win daemon\n",
      "sidecars/panel.html": "<h1>upgraded</h1>\n",
    });
    const zipSha = createHash("sha256").update(zipArchive).digest("hex");
    const zipUrl = "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/brawn-v0.2.1.zip";
    const sumsUrl = "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/SHA256SUMS.txt";

    writeUpdateCache(winStateDir, {
      checked_at: 1_700_000_000,
      latest_version: "0.2.1",
      release_url: "https://github.com/stn3-lab/brawn/releases/tag/v0.2.1",
      summary: "Windows overlay test",
      urgency: "normal",
      min_version: null,
      published_at: null,
      marketplace_id: null,
      marketplace_url: null,
      assets: {
        tar_gz_url: null,
        zip_url: zipUrl,
        sha256sums_url: sumsUrl,
        manifest_url: null,
      },
      dismissed_version: null,
      announced_critical_version: null,
    });

    const writeOrder: string[] = [];
    const sleepCalls: number[] = [];
    let renameCalls = 0;
    let daemonBusyCount = 0;

    const winRes = await performSelfUpgrade({
      stateDir: winStateDir,
      pluginRoot: winPluginRoot,
      currentVersion: "0.2.0-beta",
      platform: "win32",
      homeDir: base,
      env: {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === sumsUrl) return new Response(`${zipSha}  brawn-v0.2.1.zip\n`, { status: 200 });
        if (url === zipUrl) return new Response(new Uint8Array(zipArchive), { status: 200 });
        return new Response("not found", { status: 404 });
      },
      fsOps: {
        renameSync: () => {
          renameCalls += 1;
          throw makeFsError("EPERM", "Windows dir lock");
        },
        writeFileSync: (filePath, data) => {
          assert.deepEqual(fs.readdirSync(winPluginsDir), ["brawn"]);
          const rel = path.relative(winPluginRoot, filePath).replace(/\\/g, "/");
          if (rel === "dist/daemon.mjs" && daemonBusyCount < 2) {
            daemonBusyCount += 1;
            throw makeFsError("EBUSY", "transient file lock");
          }
          writeOrder.push(rel);
          fs.writeFileSync(filePath, data);
        },
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      },
    });

    assert.deepEqual(winRes, { ok: true, version: "0.2.1", requires_reload: true });
    assert.equal(renameCalls, 0);
    assert.equal(daemonBusyCount, 2);
    assert.equal(sleepCalls.length, 2);
    assert.equal(writeOrder[writeOrder.length - 1], "plugin.json");
    assert.ok(writeOrder.indexOf("dist/daemon.mjs") < writeOrder.indexOf("plugin.json"));
    assert.ok(writeOrder.indexOf("README.md") < writeOrder.indexOf("plugin.json"));
    assert.ok(writeOrder.indexOf("sidecars/panel.html") < writeOrder.indexOf("plugin.json"));
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(winPluginRoot, "plugin.json"), "utf8")).version,
      "0.2.1",
    );
    assert.equal(
      fs.readFileSync(path.join(winPluginRoot, "dist", "daemon.mjs"), "utf8"),
      "// upgraded win daemon\n",
    );
    assert.equal(fs.existsSync(path.join(winPluginRoot, "old.txt")), false);
    assert.equal(fs.existsSync(path.join(winPluginRoot, "obsolete")), false);
    assert.equal(fs.existsSync(path.join(winStateDir, "config.json")), true);
    assert.deepEqual(fs.readdirSync(winPluginsDir), ["brawn"]);
    assert.equal(fs.existsSync(path.join(winStateDir, ".upgrade-staging")), false);
    assert.equal(fs.existsSync(path.join(winStateDir, ".upgrade-backup")), false);

    // --- Part 2: POSIX simulated EPERM on renameSync falls back to overlay cleanly ---
    const posixStateDir = path.join(base, "posix", "plugin_data", "brawn");
    const posixPluginsDir = path.join(base, "posix", "plugins");
    const posixPluginRoot = path.join(posixPluginsDir, "brawn");
    fs.mkdirSync(posixStateDir, { recursive: true });
    fs.mkdirSync(posixPluginRoot, { recursive: true });
    fs.writeFileSync(path.join(posixStateDir, "config.json"), JSON.stringify({ language: "en" }), "utf8");
    fs.writeFileSync(
      path.join(posixPluginRoot, "plugin.json"),
      JSON.stringify({ name: "brawn", version: "0.2.0-beta" }),
      "utf8",
    );
    fs.writeFileSync(path.join(posixPluginRoot, "stale.txt"), "remove-me", "utf8");

    const tarArchive = buildTarGz({
      "plugin.json": JSON.stringify({ name: "brawn", version: "0.2.1" }),
      "dist/daemon.mjs": "// posix fallback daemon\n",
    });
    const tarSha = createHash("sha256").update(tarArchive).digest("hex");
    const tarUrl = "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/brawn-v0.2.1.tar.gz";

    writeUpdateCache(posixStateDir, {
      checked_at: 1_700_000_000,
      latest_version: "0.2.1",
      release_url: "https://github.com/stn3-lab/brawn/releases/tag/v0.2.1",
      summary: "POSIX EPERM fallback test",
      urgency: "normal",
      min_version: null,
      published_at: null,
      marketplace_id: null,
      marketplace_url: null,
      assets: {
        tar_gz_url: tarUrl,
        zip_url: null,
        sha256sums_url: sumsUrl,
        manifest_url: null,
      },
      dismissed_version: null,
      announced_critical_version: null,
    });

    const posixWriteOrder: string[] = [];
    let posixRenameAttempts = 0;

    const posixRes = await performSelfUpgrade({
      stateDir: posixStateDir,
      pluginRoot: posixPluginRoot,
      currentVersion: "0.2.0-beta",
      platform: "darwin",
      homeDir: base,
      env: {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === sumsUrl) return new Response(`${tarSha}  brawn-v0.2.1.tar.gz\n`, { status: 200 });
        if (url === tarUrl) return new Response(new Uint8Array(tarArchive), { status: 200 });
        return new Response("not found", { status: 404 });
      },
      fsOps: {
        renameSync: () => {
          posixRenameAttempts += 1;
          assert.deepEqual(fs.readdirSync(posixPluginsDir), ["brawn"]);
          throw makeFsError("EPERM", "simulated EPERM on rename");
        },
        writeFileSync: (filePath, data) => {
          assert.deepEqual(fs.readdirSync(posixPluginsDir), ["brawn"]);
          posixWriteOrder.push(path.relative(posixPluginRoot, filePath).replace(/\\/g, "/"));
          fs.writeFileSync(filePath, data);
        },
        sleep: async () => {},
      },
    });

    assert.deepEqual(posixRes, { ok: true, version: "0.2.1", requires_reload: true });
    assert.equal(posixRenameAttempts, 1);
    assert.deepEqual(posixWriteOrder, ["dist/daemon.mjs", "plugin.json"]);
    assert.equal(fs.existsSync(path.join(posixPluginRoot, "stale.txt")), false);
    assert.equal(fs.existsSync(path.join(posixStateDir, "config.json")), true);
    assert.deepEqual(fs.readdirSync(posixPluginsDir), ["brawn"]);
  } finally {
    cleanup(base);
  }
});

test("performSelfUpgrade rolls back cleanly on mid-overlay write failure without polluting plugins/", async () => {
  const base = tmp();
  try {
    const stateDir = path.join(base, "plugin_data", "brawn");
    const pluginsDir = path.join(base, "plugins");
    const pluginRoot = path.join(pluginsDir, "brawn");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(path.join(pluginRoot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ language: "zh" }), "utf8");
    fs.writeFileSync(
      path.join(pluginRoot, "plugin.json"),
      JSON.stringify({ name: "brawn", version: "0.2.0-beta" }),
      "utf8",
    );
    fs.writeFileSync(path.join(pluginRoot, "dist", "daemon.mjs"), "// old daemon 0.2.0-beta\n", "utf8");
    fs.writeFileSync(path.join(pluginRoot, "keep-old.txt"), "still-here", "utf8");

    const zipArchive = buildZip({
      "plugin.json": JSON.stringify({ name: "brawn", version: "0.2.1" }),
      "dist/daemon.mjs": "// new daemon 0.2.1\n",
      "new-only/added.txt": "brand-new\n",
      "sidecars/panel.html": "<h1>fail here</h1>\n",
    });
    const zipSha = createHash("sha256").update(zipArchive).digest("hex");
    const zipUrl = "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/brawn-v0.2.1.zip";
    const sumsUrl = "https://github.com/stn3-lab/brawn/releases/download/v0.2.1/SHA256SUMS.txt";

    writeUpdateCache(stateDir, {
      checked_at: 1_700_000_000,
      latest_version: "0.2.1",
      release_url: "https://github.com/stn3-lab/brawn/releases/tag/v0.2.1",
      summary: "Rollback test",
      urgency: "normal",
      min_version: null,
      published_at: null,
      marketplace_id: null,
      marketplace_url: null,
      assets: {
        tar_gz_url: null,
        zip_url: zipUrl,
        sha256sums_url: sumsUrl,
        manifest_url: null,
      },
      dismissed_version: null,
      announced_critical_version: null,
    });

    const rollbackWrites: string[] = [];
    let failedTriggered = false;

    const result = await performSelfUpgrade({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      platform: "win32",
      homeDir: base,
      env: {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === sumsUrl) return new Response(`${zipSha}  brawn-v0.2.1.zip\n`, { status: 200 });
        if (url === zipUrl) return new Response(new Uint8Array(zipArchive), { status: 200 });
        return new Response("not found", { status: 404 });
      },
      fsOps: {
        writeFileSync: (filePath, data) => {
          // Strict invariant: plugins/ never gets any temp or backup dirs even during failure & rollback.
          assert.deepEqual(fs.readdirSync(pluginsDir), ["brawn"]);
          const rel = path.relative(pluginRoot, filePath).replace(/\\/g, "/");
          if (rel === "sidecars/panel.html") {
            failedTriggered = true;
            throw makeFsError("EPERM", "persistent write lock on sidecars/panel.html");
          }
          if (failedTriggered) {
            rollbackWrites.push(rel);
          }
          fs.writeFileSync(filePath, data);
        },
        sleep: async () => {},
      },
    });

    assert.equal(result.ok, false);
    assert.match(result.error, /persistent write lock/);
    // Rollback wrote plugin.json strictly last and restored previous version cleanly.
    assert.equal(rollbackWrites[rollbackWrites.length - 1], "plugin.json");
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8")).version,
      "0.2.0-beta",
    );
    assert.equal(
      fs.readFileSync(path.join(pluginRoot, "dist", "daemon.mjs"), "utf8"),
      "// old daemon 0.2.0-beta\n",
    );
    assert.equal(fs.existsSync(path.join(pluginRoot, "keep-old.txt")), true);
    assert.equal(fs.existsSync(path.join(pluginRoot, "new-only", "added.txt")), false);
    assert.equal(fs.existsSync(path.join(pluginRoot, "new-only")), false);
    assert.equal(fs.existsSync(path.join(stateDir, "config.json")), true);
    assert.deepEqual(fs.readdirSync(pluginsDir), ["brawn"]);
    assert.equal(fs.existsSync(path.join(stateDir, ".upgrade-staging")), false);
    assert.equal(fs.existsSync(path.join(stateDir, ".upgrade-backup")), false);
  } finally {
    cleanup(base);
  }
});

test("cleanupLegacyUpgradeDirs sweeps .brawn-upgrade-* and .brawn-backup-* without touching unrelated sibling plugins", () => {
  const base = tmp();
  try {
    const pluginsDir = path.join(base, "plugins");
    const pluginRoot = path.join(pluginsDir, "brawn");
    const legacyUpgrade = path.join(pluginsDir, ".brawn-upgrade-1234-1700000000");
    const legacyBackup = path.join(pluginsDir, ".brawn-backup-1234-1700000000");
    const otherPlugin = path.join(pluginsDir, "other-plugin");
    const otherHidden = path.join(pluginsDir, ".other-hidden-plugin");

    for (const dir of [pluginRoot, legacyUpgrade, legacyBackup, otherPlugin, otherHidden]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: path.basename(dir) }), "utf8");
    }

    const removed = cleanupLegacyUpgradeDirs(pluginRoot);
    assert.deepEqual(
      [...removed].sort(),
      [".brawn-backup-1234-1700000000", ".brawn-upgrade-1234-1700000000"],
    );
    assert.deepEqual(
      fs.readdirSync(pluginsDir).sort(),
      [".other-hidden-plugin", "brawn", "other-plugin"],
    );
  } finally {
    cleanup(base);
  }
});

test("prepareMarketplaceMigration removes only the manual plugin dir and preserves plugin_data", () => {
  const base = tmp();
  try {
    const stateDir = path.join(base, "plugin_data", "brawn");
    const pluginRoot = path.join(base, ".gemini", "config", "plugins", "brawn");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ language: "en" }), "utf8");
    fs.writeFileSync(
      path.join(pluginRoot, "plugin.json"),
      JSON.stringify({ name: "brawn", version: "0.2.0-beta" }),
      "utf8",
    );

    // Refuses dev_repo
    const devRepo = path.join(base, "dev");
    fs.mkdirSync(path.join(devRepo, ".git"), { recursive: true });
    const devRes = prepareMarketplaceMigration({ stateDir, pluginRoot: devRepo, homeDir: base });
    assert.equal(devRes.ok, false);

    // Succeeds for manual github install
    const res = prepareMarketplaceMigration({ stateDir, pluginRoot, homeDir: base });
    assert.deepEqual(res, {
      ok: true,
      deep_link: "antigravity://plugin/brawn?marketplace=antigravity-plugins-partners",
      cli_command: "agy plugin install brawn@antigravity-plugins-partners",
    });
    assert.equal(fs.existsSync(pluginRoot), false);
    assert.equal(fs.existsSync(path.join(stateDir, "config.json")), true);
  } finally {
    cleanup(base);
  }
});

test("hook_guard injects a 1-time critical update reminder and stamps announced_critical_version", () => {
  const base = tmp();
  try {
    const stateDir = path.join(base, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    writeUpdateCache(stateDir, {
      checked_at: 1_700_000_000,
      latest_version: "0.2.5",
      release_url: "https://github.com/stn3-lab/brawn/releases/tag/v0.2.5",
      summary: "Critical hook fix",
      urgency: "critical",
      min_version: null,
      published_at: null,
      marketplace_id: null,
      marketplace_url: null,
      assets: { tar_gz_url: null, zip_url: null, sha256sums_url: null, manifest_url: null },
      dismissed_version: null,
      announced_critical_version: null,
    });

    const env = {
      BRAWN_STATE_DIR: stateDir,
      BRAWN_CURRENT_VERSION: "0.2.0-beta",
      HOME: base,
    };
    const convId = "11111111-2222-4333-8444-555555555555";
    const first = preInvocationPanelPill({ conversationId: convId }, env);
    assert.ok(first && Array.isArray(first.injectSteps));
    const injectedText = first.injectSteps
      .map((s: { systemMessage?: { systemMessage?: string } }) => s.systemMessage?.systemMessage ?? "")
      .join("\n");
    assert.match(injectedText, /Brawn Critical Update/);
    assert.match(injectedText, /v0\.2\.5/);
    assert.equal(readUpdateCache(stateDir).announced_critical_version, "0.2.5");

    // Second invocation does NOT repeat the 1-time reminder.
    const second = preInvocationPanelPill({ conversationId: convId }, env);
    const secondText = (second?.injectSteps ?? [])
      .map((s: { systemMessage?: { systemMessage?: string } }) => s.systemMessage?.systemMessage ?? "")
      .join("\n");
    assert.doesNotMatch(secondText, /Brawn Critical Update/);
  } finally {
    cleanup(base);
  }
});

test("performSelfUpgrade succeeds while a live child process holds sidecars/cockpit as cwd", async () => {
  const base = tmp();
  let child: ChildProcess | null = null;
  try {
    const stateDir = path.join(base, "plugin_data", "brawn");
    const pluginsDir = path.join(base, "plugins");
    const pluginRoot = path.join(pluginsDir, "brawn");
    const sidecarDir = path.join(pluginRoot, "sidecars", "cockpit");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(path.join(pluginRoot, "dist"), { recursive: true });
    fs.mkdirSync(sidecarDir, { recursive: true });

    const originalConfig = JSON.stringify({ language: "en", default_executor: "dsh" });
    fs.writeFileSync(path.join(stateDir, "config.json"), originalConfig, "utf8");
    fs.writeFileSync(
      path.join(pluginRoot, "plugin.json"),
      JSON.stringify({ name: "brawn", version: "0.2.0-beta" }),
      "utf8",
    );
    fs.writeFileSync(path.join(pluginRoot, "dist", "daemon.mjs"), "// daemon 0.2.0-beta\n", "utf8");
    fs.writeFileSync(
      path.join(sidecarDir, "sidecar.json"),
      JSON.stringify({ command: "node", args: ["../../dist/daemon.mjs"] }),
      "utf8",
    );
    fs.writeFileSync(path.join(pluginRoot, "obsolete.txt"), "remove-on-upgrade", "utf8");

    // Spawn a real live child process with cwd pinned to sidecars/cockpit
    // (on Windows this holds a real NTFS directory handle that blocks dir rename).
    child = spawn(
      process.execPath,
      ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"],
      {
        cwd: sidecarDir,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        shell: false,
      },
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for child process")), 5_000);
      timer.unref?.();
      child?.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child?.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`child exited before ready (code=${code}, signal=${signal})`));
      });
      child?.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("ready")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    assert.equal(child.exitCode, null);

    const isWin = process.platform === "win32";
    const archiveFilename = isWin ? "brawn-v0.2.1-beta.zip" : "brawn-v0.2.1-beta.tar.gz";
    const payloadFiles = {
      "plugin.json": JSON.stringify({ name: "brawn", version: "0.2.1-beta" }),
      "dist/daemon.mjs": "// upgraded daemon 0.2.1-beta payload\n",
      "sidecars/cockpit/sidecar.json": JSON.stringify({
        command: "node",
        args: ["../../dist/daemon.mjs"],
      }),
    };
    const archiveBuf = isWin ? buildZip(payloadFiles) : buildTarGz(payloadFiles);
    const archiveSha = createHash("sha256").update(archiveBuf).digest("hex");
    const archiveUrl = `https://github.com/stn3-lab/brawn/releases/download/v0.2.1-beta/${archiveFilename}`;
    const sumsUrl = "https://github.com/stn3-lab/brawn/releases/download/v0.2.1-beta/SHA256SUMS.txt";

    writeUpdateCache(stateDir, {
      checked_at: 1_700_000_000,
      latest_version: "0.2.1-beta",
      release_url: "https://github.com/stn3-lab/brawn/releases/tag/v0.2.1-beta",
      summary: "Live child cwd upgrade test",
      urgency: "normal",
      min_version: null,
      published_at: null,
      marketplace_id: null,
      marketplace_url: null,
      assets: {
        tar_gz_url: isWin ? null : archiveUrl,
        zip_url: isWin ? archiveUrl : null,
        sha256sums_url: sumsUrl,
        manifest_url: null,
      },
      dismissed_version: null,
      announced_critical_version: null,
    });

    const result = await performSelfUpgrade({
      stateDir,
      pluginRoot,
      currentVersion: "0.2.0-beta",
      platform: process.platform,
      homeDir: base,
      env: {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === sumsUrl) return new Response(`${archiveSha}  ${archiveFilename}\n`, { status: 200 });
        if (url === archiveUrl) return new Response(new Uint8Array(archiveBuf), { status: 200 });
        return new Response("not found", { status: 404 });
      },
    });

    assert.deepEqual(result, { ok: true, version: "0.2.1-beta", requires_reload: true });
    assert.equal(child.exitCode, null);
    assert.deepEqual(fs.readdirSync(pluginsDir), ["brawn"]);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8")).version,
      "0.2.1-beta",
    );
    assert.equal(
      fs.readFileSync(path.join(pluginRoot, "dist", "daemon.mjs"), "utf8"),
      "// upgraded daemon 0.2.1-beta payload\n",
    );
    assert.equal(fs.readFileSync(path.join(stateDir, "config.json"), "utf8"), originalConfig);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child?.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 3_000);
        timer.unref?.();
        child?.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child?.kill();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    cleanup(base);
  }
});

function buildTarEntry(name: string, typeFlag: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name.slice(0, 100), 0, 100, "utf8");
  header.write(oct(0o644, 8), 100, 8, "ascii");
  header.write(oct(0, 8), 108, 8, "ascii");
  header.write(oct(0, 8), 116, 8, "ascii");
  header.write(oct(payload.length, 12), 124, 12, "ascii");
  header.write(oct(1_700_000_000, 12), 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const rem = payload.length % 512;
  const pad = rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem, 0);
  return Buffer.concat([header, payload, pad]);
}

function buildPaxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, "utf8");
  let len = body.length + 1;
  while (true) {
    const candidate = `${len}`;
    const total = Buffer.byteLength(candidate, "ascii") + body.length;
    if (total === len) {
      return Buffer.concat([Buffer.from(candidate, "ascii"), body]);
    }
    len = total;
  }
}

test("extractTarGzToDir handles global PAX (g), PAX path overrides (x), GNU LongLink (L), and blocks traversal", () => {
  const base = tmp("brawn-tar-pax-");
  try {
    const longPaxPath =
      "deeply/nested/release/assets/components/subdir-with-a-very-long-name-exceeding-one-hundred-bytes-easily/pax-file.txt";
    const longGnuPath =
      "deeply/nested/release/assets/components/another-very-long-directory-name-exceeding-one-hundred-bytes/gnu-file.txt";

    const archive = gzipSync(
      Buffer.concat([
        // Global PAX header ('g') must be skipped cleanly.
        buildTarEntry("pax_global_header", "g", buildPaxRecord("comment", "global-metadata")),
        // PAX extended header ('x') on a directory ('5') must NOT bleed into the next file.
        buildTarEntry("PaxHeader/dir", "x", buildPaxRecord("path", "ignored-dir-name/")),
        buildTarEntry("ignored-dir-name/", "5", Buffer.alloc(0)),
        // PAX extended header with metadata only (no path=) preserves regular ustar name.
        buildTarEntry(
          "PaxHeader/short.txt",
          "x",
          buildPaxRecord("LIBARCHIVE.xattr.user.test", "1"),
        ),
        buildTarEntry("short.txt", "0", Buffer.from("short-content", "utf8")),
        // PAX extended header ('x') overriding path (>100 chars).
        buildTarEntry(
          "PaxHeader/pax-file",
          "x",
          Buffer.concat([
            buildPaxRecord("mtime", "1700000000.123"),
            buildPaxRecord("path", longPaxPath),
          ]),
        ),
        buildTarEntry("truncated-pax-name", "0", Buffer.from("pax-body", "utf8")),
        // GNU LongLink ('L') overriding path (>100 chars, NUL-terminated).
        buildTarEntry("././@LongLink", "L", Buffer.from(`${longGnuPath}\0`, "utf8")),
        buildTarEntry("truncated-gnu-name", "0", Buffer.from("gnu-body", "utf8")),
        Buffer.alloc(1024, 0),
      ]),
    );

    const outDir = path.join(base, "out");
    fs.mkdirSync(outDir, { recursive: true });
    extractTarGzToDir(archive, outDir);

    assert.equal(fs.readFileSync(path.join(outDir, "short.txt"), "utf8"), "short-content");
    assert.equal(fs.readFileSync(path.join(outDir, longPaxPath), "utf8"), "pax-body");
    assert.equal(fs.readFileSync(path.join(outDir, longGnuPath), "utf8"), "gnu-body");

    // Path traversal via PAX ('x') must be rejected by safeExtractPath.
    const evilPax = gzipSync(
      Buffer.concat([
        buildTarEntry("PaxHeader/evil", "x", buildPaxRecord("path", "../escaped.txt")),
        buildTarEntry("safe-looking.txt", "0", Buffer.from("pwn", "utf8")),
        Buffer.alloc(1024, 0),
      ]),
    );
    assert.throws(() => extractTarGzToDir(evilPax, outDir), /Path traversal/);

    // Path traversal via GNU LongLink ('L') must be rejected by safeExtractPath.
    const evilGnu = gzipSync(
      Buffer.concat([
        buildTarEntry("././@LongLink", "L", Buffer.from("../../escaped-gnu.txt\0", "utf8")),
        buildTarEntry("safe-looking.txt", "0", Buffer.from("pwn", "utf8")),
        Buffer.alloc(1024, 0),
      ]),
    );
    assert.throws(() => extractTarGzToDir(evilGnu, outDir), /Path traversal/);
  } finally {
    cleanup(base);
  }
});

test("extractZipToDir blocks zip-slip traversal, rejects corrupt/truncated zips, and enforces MAX_EXTRACTED_BYTES", () => {
  const base = tmp("brawn-zip-hardening-");
  try {
    assert.equal(MAX_EXTRACTED_BYTES, 256 * 1024 * 1024);

    // 1. Zip-slip path traversal (relative .., POSIX absolute, Windows drive path)
    for (const [label, evilPath] of [
      ["relative traversal", "../escaped.txt"],
      ["nested traversal", "dist/../../escaped.txt"],
      ["posix absolute", "/etc/evil.txt"],
      ["windows drive", "C:\\evil.txt"],
    ] as const) {
      const outDir = path.join(base, `slip-${label.replace(/\s+/g, "-")}`);
      fs.mkdirSync(outDir, { recursive: true });
      const evilZip = buildZip({
        "safe.txt": "must not be written if archive is malicious",
        [evilPath]: "pwned",
      });
      assert.throws(
        () => extractZipToDir(evilZip, outDir),
        /Path traversal|Unsafe absolute path|escapes destination/,
        `expected rejection for ${label}`,
      );
      assert.equal(fs.existsSync(path.join(base, "escaped.txt")), false);
      assert.equal(fs.existsSync(path.join(outDir, "safe.txt")), false);
    }

    // 2. Corrupt and truncated ZIP archives throw cleanly without writing files.
    const corruptOut = path.join(base, "corrupt");
    fs.mkdirSync(corruptOut, { recursive: true });
    assert.throws(() => extractZipToDir(Buffer.from("not a zip archive", "utf8"), corruptOut));

    const validZip = buildZip({ "hello.txt": "world-content-1234567890" });
    const truncatedZip = validZip.subarray(0, Math.floor(validZip.length / 2));
    assert.throws(() => extractZipToDir(truncatedZip, corruptOut));
    assert.deepEqual(fs.readdirSync(corruptOut), []);

    // 3. Uncompressed size cap prevents decompression bombs in both ZIP and tar.gz.
    const capOut = path.join(base, "cap");
    fs.mkdirSync(capOut, { recursive: true });
    const oversizePayload = "A".repeat(2048);
    const oversizeZip = buildZip({ "big.txt": oversizePayload });
    assert.throws(
      () => extractZipToDir(oversizeZip, capOut, 1024),
      /exceeds maximum extracted size/i,
    );
    assert.equal(fs.existsSync(path.join(capOut, "big.txt")), false);

    const oversizeTarGz = buildTarGz({ "big.txt": oversizePayload });
    assert.throws(
      () => extractTarGzToDir(oversizeTarGz, capOut, 1024),
      /exceeds maximum extracted size/i,
    );
    assert.equal(fs.existsSync(path.join(capOut, "big.txt")), false);

    // Valid archive within the cap extracts normally.
    extractZipToDir(oversizeZip, capOut, 4096);
    assert.equal(fs.readFileSync(path.join(capOut, "big.txt"), "utf8"), oversizePayload);
  } finally {
    cleanup(base);
  }
});
