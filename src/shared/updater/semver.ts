// SemVer parsing and comparison backed by the standard `semver` package.

import * as semver from "semver";

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^[vV]/, "");
  const parsed = semver.parse(cleaned);
  if (!parsed) return null;
  return {
    major: parsed.major,
    minor: parsed.minor,
    patch: parsed.patch,
    prerelease: parsed.prerelease.map((part) => String(part)),
  };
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
 * Pre-releases sort strictly below the corresponding stable release.
 */
export function compareSemver(a: string, b: string): number {
  const na = normalizeVersion(a);
  const nb = normalizeVersion(b);
  if (!na && !nb) return 0;
  if (!na) return -1;
  if (!nb) return 1;
  return semver.compare(na, nb);
}

export function isUpdateAvailable(
  currentVersion: string,
  latestVersion: string | null | undefined,
): boolean {
  if (!latestVersion) return false;
  if (!parseSemver(currentVersion) || !parseSemver(latestVersion)) return false;
  return compareSemver(currentVersion, latestVersion) < 0;
}
