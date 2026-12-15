// Tiered GitHub release update checker, SHA-256 verified self-upgrade,
// and pre-wired GitHub -> Marketplace migration helper.

export {
  ALLOWED_API_HOSTS,
  ALLOWED_DOWNLOAD_HOSTS,
  CRITICAL_CHECK_INTERVAL_SEC,
  DEFAULT_MARKETPLACE_CATALOG,
  GITHUB_RELEASES_API_URL,
  NORMAL_CHECK_INTERVAL_SEC,
  isTestEnvironment,
  type DetectInstallSourceOptions,
  type FetchLike,
  type MarketplaceMigrationOptions,
  type MarketplaceMigrationResult,
  type ParsedReleaseInfo,
  type SelfUpgradeFsOps,
  type SelfUpgradeOptions,
  type SelfUpgradeResult,
  type UpdateAssetsCache,
  type UpdateCheckCache,
  type UpdateCheckOptions,
  type UpdateInstallSource,
  type UpdateUrgency,
} from "./updater/types";

export {
  compareSemver,
  isUpdateAvailable,
  normalizeVersion,
  parseSemver,
  type ParsedSemver,
} from "./updater/semver";

export {
  parseSha256Sums,
  verifySha256,
} from "./updater/archive";

export {
  assertAllowedUrl,
  buildUpdateSnapshot,
  buildUpgradeCommand,
  checkForUpdate,
  detectInstallSource,
  dismissUpdateVersion,
  effectiveUrgencyFor,
  getUpdateSnapshot,
  isCheckDue,
  markCriticalUpdateAnnounced,
  parseGitHubRelease,
  parseReleaseBodyMarkers,
  parseUpdateManifest,
  readPendingCriticalUpdateAnnouncement,
  readUpdateCache,
  updateCachePath,
  writeUpdateCache,
  type ParsedUpdateManifest,
  type ReleaseBodyMarkers,
} from "./updater/github";

export {
  cleanupLegacyUpgradeDirs,
  performSelfUpgrade,
  prepareMarketplaceMigration,
} from "./updater/upgrade";
