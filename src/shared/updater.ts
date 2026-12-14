// Tiered GitHub release update checker, SHA-256 verified self-upgrade,
// and pre-wired GitHub -> Marketplace migration helper.

import { createHash, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";

import type {
  CockpitUpdateWire,
  UpdateInstallSource,
  UpdateUrgency,
} from "../../shared/contracts/cockpit";
import { PLUGIN_ROOT, SERVER_VERSION } from "./constants";
import { resolveUpdateCheckEnabled } from "./settings";
import { applyPrivateFileMode, atomicWriteJson, safeRealpath } from "./utils";

export type { UpdateInstallSource, UpdateUrgency };

export const GITHUB_RELEASES_API_URL =
  "https://api.github.com/repos/stn3-lab/brawn/releases?per_page=1";
export const DEFAULT_MARKETPLACE_CATALOG = "antigravity-plugins-partners";
export const NORMAL_CHECK_INTERVAL_SEC = 24 * 60 * 60;
export const CRITICAL_CHECK_INTERVAL_SEC = 4 * 60 * 60;
export const ALLOWED_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
export const ALLOWED_API_HOSTS = new Set([
  "api.github.com",
  ...ALLOWED_DOWNLOAD_HOSTS,
]);

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECT_HOPS = 5;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024; // 50 MiB safety cap

export interface UpdateAssetsCache {
  tar_gz_url: string | null;
  zip_url: string | null;
  sha256sums_url: string | null;
  manifest_url: string | null;
}

export interface UpdateCheckCache {
  checked_at: number | null;
  latest_version: string | null;
  release_url: string | null;
  summary: string | null;
  urgency: UpdateUrgency;
  min_version: string | null;
  published_at: string | null;
  marketplace_id: string | null;
  marketplace_url: string | null;
  assets: UpdateAssetsCache;
  dismissed_version: string | null;
  announced_critical_version: string | null;
}

export interface ParsedReleaseInfo {
  version: string;
  tag: string;
  release_url: string | null;
  summary: string | null;
  urgency: UpdateUrgency;
  min_version: string | null;
  published_at: string | null;
  marketplace_id: string | null;
  marketplace_url: string | null;
  assets: UpdateAssetsCache;
}

export interface DetectInstallSourceOptions {
  homeDir?: string | null;
  configPath?: string | null;
  env?: Record<string, string | undefined>;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface UpdateCheckOptions extends DetectInstallSourceOptions {
  stateDir: string;
  pluginRoot?: string;
  currentVersion?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
  force?: boolean;
  fetchImpl?: FetchLike;
  releaseApiUrl?: string;
}

export interface SelfUpgradeOptions extends UpdateCheckOptions {}

export type SelfUpgradeResult =
  | { ok: true; version: string; requires_reload: true }
  | { ok: false; error: string };

export interface MarketplaceMigrationOptions extends DetectInstallSourceOptions {
  stateDir: string;
  pluginRoot?: string;
  marketplaceId?: string | null;
}

export type MarketplaceMigrationResult =
  | { ok: true; deep_link: string; cli_command: string }
  | { ok: false; error: string };

const EMPTY_ASSETS: UpdateAssetsCache = {
  tar_gz_url: null,
  zip_url: null,
  sha256sums_url: null,
  manifest_url: null,
};

const EMPTY_CACHE: UpdateCheckCache = {
  checked_at: null,
  latest_version: null,
  release_url: null,
  summary: null,
  urgency: "normal",
  min_version: null,
  published_at: null,
  marketplace_id: null,
  marketplace_url: null,
  assets: { ...EMPTY_ASSETS },
  dismissed_version: null,
  announced_critical_version: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function optionalEpoch(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : null;
}

function nowEpoch(now?: () => number): number {
  const value = now ? now() : Date.now() / 1000;
  return Math.trunc(Number.isFinite(value) ? value : Date.now() / 1000);
}

export function isTestEnvironment(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.NODE_ENV === "test" || Boolean(env.VITEST);
}

// ---------------------------------------------------------------------------
// Semver parsing & comparison (with pre-release support)
// ---------------------------------------------------------------------------

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE =
  /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }
  const prerelease = match[4]
    ? match[4].split(".").filter((part) => part.length > 0)
    : [];
  return { major, minor, patch, prerelease };
}

export function normalizeVersion(raw: string | null | undefined): string | null {
  const parsed = parseSemver(raw);
  if (!parsed) return null;
  const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.prerelease.length > 0
    ? `${base}-${parsed.prerelease.join(".")}`
    : base;
}

/**
 * Compare two SemVer strings (`-1` if a < b, `0` if equal, `1` if a > b).
 * Pre-releases sort strictly below the corresponding stable release
 * (`0.2.0-beta < 0.2.0 < 0.2.1`).
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function isUpdateAvailable(
  currentVersion: string,
  latestVersion: string | null | undefined,
): boolean {
  if (!latestVersion) return false;
  if (!parseSemver(currentVersion) || !parseSemver(latestVersion)) return false;
  return compareSemver(currentVersion, latestVersion) < 0;
}

// ---------------------------------------------------------------------------
// Install source detection
// ---------------------------------------------------------------------------

function resolveHomeDir(options: DetectInstallSourceOptions = {}): string {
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

async function fetchWithAllowlist(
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

// ---------------------------------------------------------------------------
// SHA-256 verification & pure-Node archive extraction
// ---------------------------------------------------------------------------

export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const filename = path.basename(match[2].trim());
    if (filename) sums.set(filename, digest);
  }
  return sums;
}

export function verifySha256(buffer: Buffer, expectedHex: string): boolean {
  const expected = expectedHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) return false;
  const actual = createHash("sha256").update(buffer).digest("hex");
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function safeExtractPath(destRoot: string, rawEntryName: string): string | null {
  const normalized = rawEntryName.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.endsWith("/")) return null;
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Unsafe absolute path in archive: ${rawEntryName}`);
  }
  const parts = normalized.split("/");
  if (parts.some((part) => part === "..")) {
    throw new Error(`Path traversal detected in archive: ${rawEntryName}`);
  }
  const resolvedRoot = path.resolve(destRoot);
  const target = path.resolve(resolvedRoot, normalized);
  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Archive entry escapes destination: ${rawEntryName}`);
  }
  return target;
}

function extractTarGzToDir(archiveBuffer: Buffer, destDir: string): void {
  const tar = gunzipSync(archiveBuffer);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    if (tar[offset] === 0) break;
    const name = tar.toString("utf8", offset, offset + 100).replace(/\0.*$/, "");
    const prefix = tar.toString("utf8", offset + 345, offset + 500).replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${name}` : name;
    const sizeRaw = tar
      .toString("ascii", offset + 124, offset + 136)
      .replace(/\0.*$/, "")
      .trim();
    const size = Number.parseInt(sizeRaw || "0", 8);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`Invalid tar entry size for ${fullName}`);
    }
    const typeFlag = String.fromCharCode(tar[offset + 156] || 0x30);
    offset += 512;
    const content = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (typeFlag === "5") {
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new Error(`Unsupported tar entry type '${typeFlag}' for ${fullName}`);
    }
    const target = safeExtractPath(destDir, fullName);
    if (!target) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function extractZipToDir(archiveBuffer: Buffer, destDir: string): void {
  let end = -1;
  for (
    let index = archiveBuffer.length - 22;
    index >= Math.max(0, archiveBuffer.length - 65_557);
    index -= 1
  ) {
    if (archiveBuffer.readUInt32LE(index) === 0x06054b50) {
      end = index;
      break;
    }
  }
  if (end < 0) throw new Error("ZIP end-of-central-directory record not found");
  const entries = archiveBuffer.readUInt16LE(end + 10);
  let offset = archiveBuffer.readUInt32LE(end + 16);
  for (let entry = 0; entry < entries; entry += 1) {
    if (archiveBuffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("Invalid ZIP central directory");
    }
    const method = archiveBuffer.readUInt16LE(offset + 10);
    const compressedSize = archiveBuffer.readUInt32LE(offset + 20);
    const nameLength = archiveBuffer.readUInt16LE(offset + 28);
    const extraLength = archiveBuffer.readUInt16LE(offset + 30);
    const commentLength = archiveBuffer.readUInt16LE(offset + 32);
    const localOffset = archiveBuffer.readUInt32LE(offset + 42);
    const name = archiveBuffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    const localNameLength = archiveBuffer.readUInt16LE(localOffset + 26);
    const localExtraLength = archiveBuffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = archiveBuffer.subarray(dataStart, dataStart + compressedSize);
    offset += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith("/")) continue;
    if (method !== 0 && method !== 8) {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    const content = method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed);
    const target = safeExtractPath(destDir, name);
    if (!target) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function isSameOrParentPath(candidateParent: string, child: string): boolean {
  const normParent = safeRealpath(path.resolve(candidateParent)).replace(/\\/g, "/").replace(/\/+$/, "");
  const normChild = safeRealpath(path.resolve(child)).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32" || process.platform === "darwin") {
    const p = normParent.toLowerCase();
    const c = normChild.toLowerCase();
    return c === p || c.startsWith(`${p}/`);
  }
  return normChild === normParent || normChild.startsWith(`${normParent}/`);
}

function assertSafePluginTarget(pluginRoot: string, stateDir: string): string {
  const resolved = path.resolve(pluginRoot);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    throw new Error("Refusing to modify filesystem root");
  }
  if (isSameOrParentPath(resolved, stateDir)) {
    throw new Error("Refusing to modify a directory containing plugin_data");
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Self-upgrade & Marketplace migration
// ---------------------------------------------------------------------------

/**
 * Download, SHA-256 verify, extract, validate, and atomically swap a manual
 * GitHub installation of Brawn. Never touches `plugin_data/brawn`.
 */
export async function performSelfUpgrade(
  options: SelfUpgradeOptions,
): Promise<SelfUpgradeResult> {
  const pluginRoot = path.resolve(options.pluginRoot ?? PLUGIN_ROOT);
  const installSource = detectInstallSource(pluginRoot, options);
  if (installSource !== "github") {
    return {
      ok: false,
      error: `Self-upgrade is only supported for manual GitHub installs (detected: ${installSource}).`,
    };
  }

  let safeRoot: string;
  try {
    safeRoot = assertSafePluginTarget(pluginRoot, options.stateDir);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let cache = readUpdateCache(options.stateDir);
  const platform = options.platform ?? process.platform;
  const archiveUrlFor = (entry: UpdateCheckCache): string | null =>
    platform === "win32" ? entry.assets.zip_url : entry.assets.tar_gz_url;

  if (!archiveUrlFor(cache) || !cache.assets.sha256sums_url) {
    await checkForUpdate({ ...options, force: true });
    cache = readUpdateCache(options.stateDir);
  }

  const archiveUrl = archiveUrlFor(cache);
  const sha256Url = cache.assets.sha256sums_url;
  if (!archiveUrl || !sha256Url) {
    return {
      ok: false,
      error: "No verifiable release archive or SHA256SUMS.txt found for this platform.",
    };
  }

  let parsedArchiveUrl: URL;
  try {
    assertAllowedUrl(sha256Url, ALLOWED_DOWNLOAD_HOSTS);
    parsedArchiveUrl = assertAllowedUrl(archiveUrl, ALLOWED_DOWNLOAD_HOSTS);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let shaText: string;
  let archiveBuffer: Buffer;
  try {
    const shaRes = await fetchWithAllowlist(sha256Url, {
      allowedHosts: ALLOWED_DOWNLOAD_HOSTS,
      fetchImpl: options.fetchImpl,
      timeoutMs: 15_000,
    });
    if (!shaRes.ok) {
      return { ok: false, error: `Failed to download SHA256SUMS.txt (HTTP ${shaRes.status}).` };
    }
    shaText = await shaRes.text();

    const archiveRes = await fetchWithAllowlist(archiveUrl, {
      allowedHosts: ALLOWED_DOWNLOAD_HOSTS,
      fetchImpl: options.fetchImpl,
      timeoutMs: 60_000,
    });
    if (!archiveRes.ok) {
      return { ok: false, error: `Failed to download release archive (HTTP ${archiveRes.status}).` };
    }
    archiveBuffer = Buffer.from(await archiveRes.arrayBuffer());
    if (archiveBuffer.length === 0 || archiveBuffer.length > MAX_ARCHIVE_BYTES) {
      return { ok: false, error: "Downloaded release archive has an invalid size." };
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const expectedFilename = path.basename(parsedArchiveUrl.pathname);
  const sums = parseSha256Sums(shaText);
  const expectedDigest = sums.get(expectedFilename);
  if (!expectedDigest) {
    return {
      ok: false,
      error: `SHA256SUMS.txt does not list ${expectedFilename}.`,
    };
  }
  if (!verifySha256(archiveBuffer, expectedDigest)) {
    return {
      ok: false,
      error: `SHA-256 verification failed for ${expectedFilename}.`,
    };
  }

  // Extract into a sibling temp directory so rename is atomic on the same volume.
  const parentDir = path.dirname(safeRoot);
  fs.mkdirSync(parentDir, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const tempDir = path.join(parentDir, `.brawn-upgrade-${stamp}`);
  const backupDir = path.join(parentDir, `.brawn-backup-${stamp}`);

  try {
    fs.mkdirSync(tempDir, { recursive: true });
    if (platform === "win32" || expectedFilename.toLowerCase().endsWith(".zip")) {
      extractZipToDir(archiveBuffer, tempDir);
    } else {
      extractTarGzToDir(archiveBuffer, tempDir);
    }

    const pluginJsonPath = path.join(tempDir, "plugin.json");
    if (!fs.existsSync(pluginJsonPath)) {
      throw new Error("Extracted archive is missing plugin.json.");
    }
    const manifest = JSON.parse(fs.readFileSync(pluginJsonPath, "utf8"));
    if (
      !isRecord(manifest) ||
      manifest.name !== "brawn" ||
      !asNonEmptyString(manifest.version)
    ) {
      throw new Error("Extracted plugin.json is invalid.");
    }
    const installedVersion = normalizeVersion(String(manifest.version)) ?? String(manifest.version);

    const hadExisting = fs.existsSync(safeRoot);
    if (hadExisting) {
      fs.renameSync(safeRoot, backupDir);
    }
    try {
      fs.renameSync(tempDir, safeRoot);
    } catch (swapError) {
      if (hadExisting && fs.existsSync(backupDir) && !fs.existsSync(safeRoot)) {
        try {
          fs.renameSync(backupDir, safeRoot);
        } catch {
          // best-effort rollback
        }
      }
      throw swapError;
    }

    if (fs.existsSync(backupDir)) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Backup cleanup is best-effort.
      }
    }

    return {
      ok: true,
      version: installedVersion,
      requires_reload: true,
    };
  } catch (error) {
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup failure
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Safely prepare a manual GitHub installation for Antigravity Marketplace
 * installation by removing ONLY the manual plugin directory (never touching
 * `plugin_data/brawn`) and returning the Marketplace deep link + CLI command.
 */
export function prepareMarketplaceMigration(
  options: MarketplaceMigrationOptions,
): MarketplaceMigrationResult {
  const pluginRoot = path.resolve(options.pluginRoot ?? PLUGIN_ROOT);
  const installSource = detectInstallSource(pluginRoot, options);
  if (installSource !== "github") {
    return {
      ok: false,
      error: `Marketplace migration is only needed for manual GitHub installs (detected: ${installSource}).`,
    };
  }

  let safeRoot: string;
  try {
    safeRoot = assertSafePluginTarget(pluginRoot, options.stateDir);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const homeDir = resolveHomeDir(options);
  if (safeRealpath(safeRoot) === safeRealpath(path.resolve(homeDir))) {
    return { ok: false, error: "Refusing to remove home directory." };
  }

  if (fs.existsSync(safeRoot)) {
    const manifestPath = path.join(safeRoot, "plugin.json");
    if (!fs.existsSync(manifestPath)) {
      return {
        ok: false,
        error: "Target directory does not contain plugin.json; refusing to remove.",
      };
    }
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (!isRecord(manifest) || manifest.name !== "brawn") {
        return {
          ok: false,
          error: "Target directory is not a Brawn plugin installation; refusing to remove.",
        };
      }
    } catch {
      return {
        ok: false,
        error: "Could not validate plugin.json before migration; refusing to remove.",
      };
    }
    fs.rmSync(safeRoot, { recursive: true, force: true });
  }

  const rawMarketplace = asNonEmptyString(options.marketplaceId);
  // Extract catalog slug if an ID like "antigravity-plugins-partners/plugin/brawn" was passed.
  const catalog =
    rawMarketplace && /^[A-Za-z0-9._-]+(?:\/.*)?$/.test(rawMarketplace)
      ? rawMarketplace.split("/")[0]
      : DEFAULT_MARKETPLACE_CATALOG;

  return {
    ok: true,
    deep_link: `antigravity://plugin/brawn?marketplace=${encodeURIComponent(catalog)}`,
    cli_command: `agy plugin install brawn@${catalog}`,
  };
}
