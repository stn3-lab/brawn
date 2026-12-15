// Install-source detection, GitHub Releases parsing, update cache, and update checker.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { CockpitUpdateWire, UpdateInstallSource, UpdateUrgency } from "../../../shared/contracts/cockpit";
import { PLUGIN_ROOT, SERVER_VERSION } from "../constants";
import { resolveUpdateCheckEnabled } from "../settings";
import { applyPrivateFileMode, atomicWriteJson, safeRealpath } from "../utils";
import { compareSemver, isUpdateAvailable, normalizeVersion, parseSemver } from "./semver";
import {
  ALLOWED_API_HOSTS,
  ALLOWED_DOWNLOAD_HOSTS,
  CRITICAL_CHECK_INTERVAL_SEC,
  DEFAULT_FETCH_TIMEOUT_MS,
  EMPTY_ASSETS,
  EMPTY_CACHE,
  GITHUB_RELEASES_API_URL,
  MAX_REDIRECT_HOPS,
  NORMAL_CHECK_INTERVAL_SEC,
  asNonEmptyString,
  isRecord,
  isTestEnvironment,
  nowEpoch,
  optionalEpoch,
  type DetectInstallSourceOptions,
  type FetchLike,
  type ParsedReleaseInfo,
  type UpdateAssetsCache,
  type UpdateCheckCache,
  type UpdateCheckOptions,
} from "./types";

// ---------------------------------------------------------------------------
// Install source detection
// ---------------------------------------------------------------------------

export function resolveHomeDir(options: DetectInstallSourceOptions = {}): string {
  const env = options.env ?? process.env;
  return (
    asNonEmptyString(options.homeDir) ??
    asNonEmptyString(env.HOME) ??
    asNonEmptyString(env.USERPROFILE) ??
    os.homedir()
  );
}

function hasMarketplaceConfigProvenance(
  pluginRoot: string,
  options: DetectInstallSourceOptions,
): boolean {
  const homeDir = resolveHomeDir(options);
  const explicitConfigPath = asNonEmptyString(options.configPath);
  const defaultPluginsDir = path.resolve(homeDir, ".gemini", "config", "plugins");
  const resolvedRoot = path.resolve(pluginRoot);
  const insideDefaultPlugins =
    resolvedRoot === defaultPluginsDir ||
    resolvedRoot.startsWith(`${defaultPluginsDir}${path.sep}`);
  const configFile =
    explicitConfigPath ??
    (insideDefaultPlugins
      ? path.join(homeDir, ".gemini", "config", "config.json")
      : null);
  if (!configFile) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
    if (!isRecord(parsed) || !isRecord(parsed.plugins)) return false;
    const pluginEntry = parsed.plugins.brawn;
    if (!isRecord(pluginEntry)) return false;
    const installedFrom = pluginEntry.installedFrom;
    if (isRecord(installedFrom)) {
      if (
        asNonEmptyString(installedFrom.marketplace) ||
        asNonEmptyString(installedFrom.id)
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Determine how Brawn was installed:
 * - `"dev_repo"`: git checkout (`.git` dir or worktree file present)
 * - `"marketplace"`: Antigravity Marketplace install dir / numeric catalog ID /
 *   `antigravity-plugins-*` path segment / Marketplace `installedFrom` metadata
 * - `"github"`: manual plugin installation (e.g. `~/.gemini/config/plugins/brawn`)
 */
export function detectInstallSource(
  pluginRoot: string = PLUGIN_ROOT,
  options: DetectInstallSourceOptions = {},
): UpdateInstallSource {
  const resolved = path.resolve(pluginRoot);
  try {
    if (fs.existsSync(path.join(resolved, ".git"))) {
      return "dev_repo";
    }
  } catch {
    // ignore filesystem errors
  }

  const normalized = resolved.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const lower = seg.toLowerCase();
    if (lower.startsWith("antigravity-plugins-")) {
      return "marketplace";
    }
    if (lower === "marketplace" || lower === "marketplaces") {
      return "marketplace";
    }
    // Numeric catalog ID under a plugins/catalog directory (e.g. .../plugins/123456/brawn or .../plugins/123456)
    if (/^\d{3,}$/.test(seg)) {
      const prev = (segments[i - 1] ?? "").toLowerCase();
      if (
        prev === "plugins" ||
        prev === "marketplace" ||
        prev === "marketplaces" ||
        prev === "catalog" ||
        prev.startsWith("antigravity-plugins-")
      ) {
        return "marketplace";
      }
    }
  }

  try {
    if (
      fs.existsSync(path.join(resolved, ".marketplace")) ||
      fs.existsSync(path.join(resolved, "installedFrom.json"))
    ) {
      return "marketplace";
    }
  } catch {
    // ignore
  }

  if (hasMarketplaceConfigProvenance(resolved, options)) {
    return "marketplace";
  }

  return "github";
}

// ---------------------------------------------------------------------------
// Release body markers & manifest parsing
// ---------------------------------------------------------------------------

export interface ReleaseBodyMarkers {
  urgency: UpdateUrgency;
  min_version: string | null;
  marketplace_id: string | null;
  marketplace_url: string | null;
  summary: string | null;
}

function extractMarker(body: string, name: string): string | null {
  const re = new RegExp(`<!--\\s*${name}\\s*:\\s*([^>]+?)\\s*-->`, "i");
  const match = re.exec(body);
  return match ? asNonEmptyString(match[1]) : null;
}

function extractReleaseSummary(body: string): string | null {
  if (!body.trim()) return null;
  const cleaned = body.replace(/<!--[\s\S]*?-->/g, "");
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^#+\s*/, "")
      .replace(/^[-*]\s+/, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .trim();
    if (!line || /^[-=]{3,}$/.test(line)) continue;
    return line.length > 220 ? `${line.slice(0, 217)}...` : line;
  }
  return null;
}

export function parseReleaseBodyMarkers(body: string): ReleaseBodyMarkers {
  const updateFlag = (extractMarker(body, "brawn-update") ?? "").toLowerCase();
  const urgency: UpdateUrgency = updateFlag === "critical" ? "critical" : "normal";
  const minVersion = normalizeVersion(extractMarker(body, "brawn-min-version"));
  const marketplaceId = extractMarker(body, "brawn-marketplace-id");
  const marketplaceUrl = extractMarker(body, "brawn-marketplace-url");
  return {
    urgency,
    min_version: minVersion,
    marketplace_id: marketplaceId,
    marketplace_url: marketplaceUrl,
    summary: extractReleaseSummary(body),
  };
}

export interface ParsedUpdateManifest {
  version: string;
  tag: string;
  urgency: UpdateUrgency;
  min_version: string | null;
  summary: string | null;
  published_at: string | null;
  release_url: string | null;
  marketplace_id: string | null;
  marketplace_url: string | null;
  assets: {
    tar_gz: string | null;
    zip: string | null;
    sha256sums: string | null;
  };
}

export function parseUpdateManifest(data: unknown): ParsedUpdateManifest | null {
  if (!isRecord(data)) return null;
  const version = normalizeVersion(asNonEmptyString(data.version) ?? asNonEmptyString(data.tag));
  if (!version) return null;
  const tag = asNonEmptyString(data.tag) ?? `v${version}`;
  const rawUrgency = (asNonEmptyString(data.urgency) ?? "").toLowerCase();
  const urgency: UpdateUrgency = rawUrgency === "critical" ? "critical" : "normal";
  const assetsRaw = isRecord(data.assets) ? data.assets : {};
  return {
    version,
    tag,
    urgency,
    min_version: normalizeVersion(asNonEmptyString(data.min_version)),
    summary: asNonEmptyString(data.summary),
    published_at: asNonEmptyString(data.published_at),
    release_url: asNonEmptyString(data.release_url),
    marketplace_id: asNonEmptyString(data.marketplace_id),
    marketplace_url: asNonEmptyString(data.marketplace_url),
    assets: {
      tar_gz: asNonEmptyString(assetsRaw.tar_gz),
      zip: asNonEmptyString(assetsRaw.zip),
      sha256sums: asNonEmptyString(assetsRaw.sha256sums),
    },
  };
}

export function parseGitHubRelease(
  payload: unknown,
  manifestData?: unknown,
): ParsedReleaseInfo | null {
  const release = Array.isArray(payload) ? payload[0] : payload;
  const manifest = parseUpdateManifest(manifestData);

  if (!isRecord(release)) {
    if (!manifest) return null;
    return {
      version: manifest.version,
      tag: manifest.tag,
      release_url: manifest.release_url,
      summary: manifest.summary,
      urgency: manifest.urgency,
      min_version: manifest.min_version,
      published_at: manifest.published_at,
      marketplace_id: manifest.marketplace_id,
      marketplace_url: manifest.marketplace_url,
      assets: { ...EMPTY_ASSETS },
    };
  }

  const tagName = asNonEmptyString(release.tag_name) ?? manifest?.tag ?? null;
  const version = normalizeVersion(manifest?.version ?? tagName);
  if (!version) return null;

  const body = typeof release.body === "string" ? release.body : "";
  const markers = parseReleaseBodyMarkers(body);

  const rawAssets = Array.isArray(release.assets) ? release.assets : [];
  let tarGzUrl: string | null = null;
  let zipUrl: string | null = null;
  let sha256SumsUrl: string | null = null;
  let manifestUrl: string | null = null;

  for (const item of rawAssets) {
    if (!isRecord(item)) continue;
    const name = asNonEmptyString(item.name);
    const downloadUrl = asNonEmptyString(item.browser_download_url);
    if (!name || !downloadUrl) continue;
    if (/^brawn-v.*\.tar\.gz$/i.test(name) || (manifest?.assets.tar_gz && name === manifest.assets.tar_gz)) {
      tarGzUrl = downloadUrl;
    } else if (/^brawn-v.*\.zip$/i.test(name) || (manifest?.assets.zip && name === manifest.assets.zip)) {
      zipUrl = downloadUrl;
    } else if (name === "SHA256SUMS.txt" || (manifest?.assets.sha256sums && name === manifest.assets.sha256sums)) {
      sha256SumsUrl = downloadUrl;
    } else if (name === "update-manifest.json") {
      manifestUrl = downloadUrl;
    }
  }

  const urgency: UpdateUrgency =
    manifest?.urgency === "critical" || markers.urgency === "critical"
      ? "critical"
      : "normal";

  return {
    version,
    tag: tagName ?? `v${version}`,
    release_url: asNonEmptyString(release.html_url) ?? manifest?.release_url ?? null,
    summary: manifest?.summary ?? markers.summary ?? asNonEmptyString(release.name) ?? null,
    urgency,
    min_version: manifest?.min_version ?? markers.min_version ?? null,
    published_at: asNonEmptyString(release.published_at) ?? manifest?.published_at ?? null,
    marketplace_id: manifest?.marketplace_id ?? markers.marketplace_id ?? null,
    marketplace_url: manifest?.marketplace_url ?? markers.marketplace_url ?? null,
    assets: {
      tar_gz_url: tarGzUrl,
      zip_url: zipUrl,
      sha256sums_url: sha256SumsUrl,
      manifest_url: manifestUrl,
    },
  };
}

// ---------------------------------------------------------------------------
// Cache persistence (<stateDir>/update_check.json)
// ---------------------------------------------------------------------------

export function updateCachePath(stateDir: string): string {
  return path.join(stateDir, "update_check.json");
}

export function readUpdateCache(stateDir: string): UpdateCheckCache {
  try {
    const raw = fs.readFileSync(updateCachePath(stateDir), "utf8");
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return { ...EMPTY_CACHE, assets: { ...EMPTY_ASSETS } };
    const assetsRaw = isRecord(parsed.assets) ? parsed.assets : {};
    return {
      checked_at: optionalEpoch(parsed.checked_at),
      latest_version: normalizeVersion(asNonEmptyString(parsed.latest_version)),
      release_url: asNonEmptyString(parsed.release_url),
      summary: asNonEmptyString(parsed.summary),
      urgency: parsed.urgency === "critical" ? "critical" : "normal",
      min_version: normalizeVersion(asNonEmptyString(parsed.min_version)),
      published_at: asNonEmptyString(parsed.published_at),
      marketplace_id: asNonEmptyString(parsed.marketplace_id),
      marketplace_url: asNonEmptyString(parsed.marketplace_url),
      assets: {
        tar_gz_url: asNonEmptyString(assetsRaw.tar_gz_url),
        zip_url: asNonEmptyString(assetsRaw.zip_url),
        sha256sums_url: asNonEmptyString(assetsRaw.sha256sums_url),
        manifest_url: asNonEmptyString(assetsRaw.manifest_url),
      },
      dismissed_version: normalizeVersion(asNonEmptyString(parsed.dismissed_version)),
      announced_critical_version: normalizeVersion(
        asNonEmptyString(parsed.announced_critical_version),
      ),
    };
  } catch {
    return { ...EMPTY_CACHE, assets: { ...EMPTY_ASSETS } };
  }
}

export function writeUpdateCache(
  stateDir: string,
  cache: UpdateCheckCache,
): UpdateCheckCache {
  const target = updateCachePath(stateDir);
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    atomicWriteJson(target, cache);
    applyPrivateFileMode(target);
  } catch {
    // Best-effort cache write; never break runtime flows.
  }
  return cache;
}

export function dismissUpdateVersion(
  stateDir: string,
  version: string,
): UpdateCheckCache {
  const normalized = normalizeVersion(version);
  const current = readUpdateCache(stateDir);
  if (!normalized) return current;
  return writeUpdateCache(stateDir, {
    ...current,
    dismissed_version: normalized,
  });
}

export function markCriticalUpdateAnnounced(
  stateDir: string,
  version: string,
): UpdateCheckCache {
  const normalized = normalizeVersion(version);
  const current = readUpdateCache(stateDir);
  if (!normalized) return current;
  return writeUpdateCache(stateDir, {
    ...current,
    announced_critical_version: normalized,
  });
}

export function effectiveUrgencyFor(
  currentVersion: string,
  cache: Pick<UpdateCheckCache, "urgency" | "min_version">,
): UpdateUrgency {
  if (cache.urgency === "critical") return "critical";
  if (
    cache.min_version &&
    parseSemver(currentVersion) &&
    compareSemver(currentVersion, cache.min_version) < 0
  ) {
    return "critical";
  }
  return "normal";
}

export function buildUpgradeCommand(
  latestVersion: string | null,
  assets: UpdateAssetsCache,
  platform: NodeJS.Platform = process.platform,
): string {
  const tag = latestVersion ? `v${latestVersion}` : "latest";
  if (platform === "win32") {
    const zipUrl =
      assets.zip_url ??
      (latestVersion
        ? `https://github.com/stn3-lab/brawn/releases/download/${tag}/brawn-${tag}.zip`
        : "https://github.com/stn3-lab/brawn/releases/latest");
    return `irm "${zipUrl}" -OutFile "$env:TEMP\\brawn.zip"; Expand-Archive -Force "$env:TEMP\\brawn.zip" "$HOME\\.gemini\\config\\plugins\\brawn"`;
  }
  const tarUrl =
    assets.tar_gz_url ??
    (latestVersion
      ? `https://github.com/stn3-lab/brawn/releases/download/${tag}/brawn-${tag}.tar.gz`
      : "https://github.com/stn3-lab/brawn/releases/latest");
  return `curl -fsSL "${tarUrl}" -o /tmp/brawn.tar.gz && mkdir -p ~/.gemini/config/plugins/brawn && tar -xzf /tmp/brawn.tar.gz -C ~/.gemini/config/plugins/brawn`;
}

export function buildUpdateSnapshot(
  cache: UpdateCheckCache,
  options: {
    currentVersion?: string;
    installSource: UpdateInstallSource;
    platform?: NodeJS.Platform;
  },
): CockpitUpdateWire {
  const currentVersion = options.currentVersion ?? SERVER_VERSION;
  const available = isUpdateAvailable(currentVersion, cache.latest_version);
  const urgency = available ? effectiveUrgencyFor(currentVersion, cache) : "normal";
  // Critical updates ignore prior normal dismissals.
  const dismissed =
    available &&
    urgency !== "critical" &&
    cache.dismissed_version !== null &&
    cache.dismissed_version === cache.latest_version;
  const platform = options.platform ?? process.platform;
  const hasPlatformArchive =
    platform === "win32"
      ? Boolean(cache.assets.zip_url)
      : Boolean(cache.assets.tar_gz_url);
  const canSelfUpgrade =
    options.installSource === "github" &&
    available &&
    hasPlatformArchive &&
    Boolean(cache.assets.sha256sums_url);

  return {
    current_version: currentVersion,
    latest_version: cache.latest_version,
    available,
    urgency,
    summary: cache.summary,
    release_url: cache.release_url,
    checked_at: cache.checked_at,
    install_source: options.installSource,
    can_self_upgrade: canSelfUpgrade,
    dismissed,
    marketplace_id: cache.marketplace_id,
    marketplace_url: cache.marketplace_url,
    upgrade_command: buildUpgradeCommand(cache.latest_version, cache.assets, platform),
  };
}

/** Pure synchronous read of cached update state for `buildCockpitState` / hooks. */
export function getUpdateSnapshot(
  options: Omit<UpdateCheckOptions, "force" | "fetchImpl">,
): CockpitUpdateWire {
  const pluginRoot = options.pluginRoot ?? PLUGIN_ROOT;
  const installSource = detectInstallSource(pluginRoot, options);
  const cache = readUpdateCache(options.stateDir);
  return buildUpdateSnapshot(cache, {
    currentVersion: options.currentVersion ?? SERVER_VERSION,
    installSource,
    platform: options.platform,
  });
}

/**
 * Return the pending 1-time critical update announcement if one is cached and
 * has not yet been announced for this version.
 */
export function readPendingCriticalUpdateAnnouncement(
  stateDir: string,
  options: {
    currentVersion?: string;
    pluginRoot?: string;
    env?: Record<string, string | undefined>;
    homeDir?: string | null;
    configPath?: string | null;
  } = {},
): { version: string; summary: string | null; releaseUrl: string | null } | null {
  const currentVersion = options.currentVersion ?? SERVER_VERSION;
  const cache = readUpdateCache(stateDir);
  if (!cache.latest_version) return null;
  if (!isUpdateAvailable(currentVersion, cache.latest_version)) return null;
  const urgency = effectiveUrgencyFor(currentVersion, cache);
  if (urgency !== "critical") return null;
  if (cache.announced_critical_version === cache.latest_version) return null;
  return {
    version: cache.latest_version,
    summary: cache.summary,
    releaseUrl: cache.release_url,
  };
}

// ---------------------------------------------------------------------------
// Strict HTTPS allowlist & bounded fetch
// ---------------------------------------------------------------------------

export function assertAllowedUrl(
  rawUrl: string,
  allowedHosts: ReadonlySet<string> = ALLOWED_DOWNLOAD_HOSTS,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid update URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Disallowed protocol '${parsed.protocol}' for update URL`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(hostname)) {
    throw new Error(`Disallowed host '${hostname}' for update download`);
  }
  return parsed;
}

export async function fetchWithAllowlist(
  rawUrl: string,
  options: {
    allowedHosts: ReadonlySet<string>;
    fetchImpl?: FetchLike;
    headers?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<Response> {
  const fetcher: FetchLike =
    options.fetchImpl ?? ((input, init) => fetch(input, init));
  let currentUrl = assertAllowedUrl(rawUrl, options.allowedHosts).toString();

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
    );
    timer.unref?.();
    let response: Response;
    try {
      response = await fetcher(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": `brawn-updater/${SERVER_VERSION}`,
          ...options.headers,
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`Redirect (${response.status}) missing Location header`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = assertAllowedUrl(nextUrl, options.allowedHosts).toString();
      continue;
    }

    // If a custom fetch implementation followed redirects internally, verify its final URL.
    if (response.url) {
      assertAllowedUrl(response.url, options.allowedHosts);
    }
    return response;
  }

  throw new Error("Too many redirects while fetching update resource");
}

// ---------------------------------------------------------------------------
// Update checker
// ---------------------------------------------------------------------------

export function isCheckDue(
  cache: UpdateCheckCache,
  nowSec: number,
  currentVersion: string = SERVER_VERSION,
): boolean {
  if (cache.checked_at === null) return true;
  const urgency = effectiveUrgencyFor(currentVersion, cache);
  const interval =
    urgency === "critical"
      ? CRITICAL_CHECK_INTERVAL_SEC
      : NORMAL_CHECK_INTERVAL_SEC;
  return nowSec - cache.checked_at >= interval;
}

/**
 * Check GitHub Releases for updates, respecting cache intervals (24h normal,
 * 4h critical), `install_source === "github"`, `update_check_enabled`, and
 * test-environment offline isolation. Always fails silently when offline or
 * rate-limited.
 */
export async function checkForUpdate(
  options: UpdateCheckOptions,
): Promise<CockpitUpdateWire> {
  const env = options.env ?? process.env;
  const pluginRoot = options.pluginRoot ?? PLUGIN_ROOT;
  const currentVersion = options.currentVersion ?? SERVER_VERSION;
  const installSource = detectInstallSource(pluginRoot, options);
  const cached = readUpdateCache(options.stateDir);
  const snapshotFrom = (entry: UpdateCheckCache): CockpitUpdateWire =>
    buildUpdateSnapshot(entry, {
      currentVersion,
      installSource,
      platform: options.platform,
    });

  // Only manual GitHub installs run update checks.
  if (installSource !== "github") {
    return snapshotFrom(cached);
  }

  // Respect the user's update_check_enabled preference (and BRAWN_UPDATE_CHECK env).
  const enabled = resolveUpdateCheckEnabled(options.stateDir, { env });
  if (!enabled) {
    return snapshotFrom(cached);
  }

  // Never trigger real network calls automatically in unit tests.
  if (!options.fetchImpl && isTestEnvironment(env)) {
    return snapshotFrom(cached);
  }

  const nowSec = nowEpoch(options.now);
  if (!options.force && !isCheckDue(cached, nowSec, currentVersion)) {
    return snapshotFrom(cached);
  }

  try {
    const apiUrl = options.releaseApiUrl ?? GITHUB_RELEASES_API_URL;
    const response = await fetchWithAllowlist(apiUrl, {
      allowedHosts: ALLOWED_API_HOSTS,
      fetchImpl: options.fetchImpl,
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!response.ok) {
      return snapshotFrom(cached);
    }
    const releaseJson: unknown = await response.json();
    let parsed = parseGitHubRelease(releaseJson);
    if (!parsed) {
      return snapshotFrom(cached);
    }

    if (parsed.assets.manifest_url) {
      try {
        const manifestRes = await fetchWithAllowlist(parsed.assets.manifest_url, {
          allowedHosts: ALLOWED_DOWNLOAD_HOSTS,
          fetchImpl: options.fetchImpl,
          headers: { Accept: "application/json" },
        });
        if (manifestRes.ok) {
          const manifestJson: unknown = await manifestRes.json();
          const merged = parseGitHubRelease(releaseJson, manifestJson);
          if (merged) parsed = merged;
        }
      } catch {
        // Manifest is optional enhancement; keep GitHub release body parse.
      }
    }

    const updated: UpdateCheckCache = {
      checked_at: nowSec,
      latest_version: parsed.version,
      release_url: parsed.release_url,
      summary: parsed.summary,
      urgency: parsed.urgency,
      min_version: parsed.min_version,
      published_at: parsed.published_at,
      marketplace_id: parsed.marketplace_id,
      marketplace_url: parsed.marketplace_url,
      assets: parsed.assets,
      dismissed_version: cached.dismissed_version,
      announced_critical_version: cached.announced_critical_version,
    };
    writeUpdateCache(options.stateDir, updated);
    return snapshotFrom(updated);
  } catch {
    // Offline, DNS error, timeout, or rate limit: fail silently.
    return snapshotFrom(cached);
  }
}

