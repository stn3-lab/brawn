import { test } from "vitest";
import assert from "node:assert/strict";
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
