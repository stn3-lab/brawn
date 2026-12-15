// Shared types, constants, and pure helpers for the Brawn updater.

import type {
  UpdateInstallSource,
  UpdateUrgency,
} from "../../../shared/contracts/cockpit";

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

export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
export const MAX_REDIRECT_HOPS = 5;
export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024; // 50 MiB safety cap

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

export interface SelfUpgradeFsOps {
  renameSync?: (oldPath: string, newPath: string) => void;
  writeFileSync?: (filePath: string, data: Buffer) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface SelfUpgradeOptions extends UpdateCheckOptions {
  /** Test seam for injecting filesystem rename/write failures or fast retries. */
  fsOps?: SelfUpgradeFsOps;
}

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

export const EMPTY_ASSETS: UpdateAssetsCache = {
  tar_gz_url: null,
  zip_url: null,
  sha256sums_url: null,
  manifest_url: null,
};

export const EMPTY_CACHE: UpdateCheckCache = {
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function optionalEpoch(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

export function nowEpoch(now?: () => number): number {
  const value = now ? now() : Date.now() / 1000;
  return Math.trunc(Number.isFinite(value) ? value : Date.now() / 1000);
}

export function isTestEnvironment(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.NODE_ENV === "test" || Boolean(env.VITEST);
}
