// DeepSeek Harness (`dsh`) binary, profile, home, and Git common-dir discovery.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import {
  executableEnvValue,
  executableNames,
  findExecutableInPath,
  isExecutableFile,
  lookupWindowsEnv,
  pathFallbacksEnabled,
  withLiveWindowsPath,
} from "../../../shared/executable";
import { expandHomePath, safeRealpath, stripWindowsExtendedPrefix } from "../../../shared/utils";
import { runGit } from "../../git_ops";

export interface DshResolveOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Disable GUI/user fallback directories in PATH lookup. */
  fallbacks?: boolean;
  /** Injectable file check for deterministic cross-platform discovery tests. */
  probe?: (filePath: string) => boolean;
}

export interface DshProfileReadOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string | null;
  platform?: NodeJS.Platform;
}

function trimmedEnv(
  env: Record<string, string | undefined>,
  key: string,
): string | null {
  const value = env[key];
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function findOnPath(
  command: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
  options: { fallbacks?: boolean; probe?: (filePath: string) => boolean } = {},
): string | null {
  return findExecutableInPath(command, env, {
    platform,
    homeDir,
    fallbacks: options.fallbacks,
    probe: options.probe,
  });
}

/** Fallback locations used by the macOS DeepSeek Harness app bundle. */
export function dshBundleCandidates(homeDir = os.homedir()): string[] {
  return [
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    path.join(
      homeDir,
      "Applications",
      "DeepSeek Harness.app",
      "Contents",
      "Resources",
      "runtime",
      "cli",
      "bin",
      "dsh",
    ),
  ];
}

/** Fallback bin directories used by the Windows DeepSeek Harness desktop bundle. */
export function windowsDshBundleDirs(
  env: Record<string, string | undefined> = process.env,
  homeDir = os.homedir(),
): string[] {
  const windowsHome =
    lookupWindowsEnv(env, "USERPROFILE") || homeDir || os.homedir();
  const localAppData =
    lookupWindowsEnv(env, "LOCALAPPDATA") ||
    path.win32.join(windowsHome, "AppData", "Local");
  const allowHostDefaults = pathFallbacksEnabled(env);
  const programFiles =
    lookupWindowsEnv(env, "ProgramFiles") ||
    (allowHostDefaults ? "C:\\Program Files" : "");
  const programFilesX86 =
    lookupWindowsEnv(env, "ProgramFiles(x86)") ||
    (allowHostDefaults ? "C:\\Program Files (x86)" : "");

  const dirs: string[] = [];
  const seen = new Set<string>();
  const push = (dir: string): void => {
    const trimmed = dir.trim();
    if (!trimmed) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(trimmed);
    }
  };

  push(
    path.win32.join(
      localAppData,
      "Programs",
      "DeepSeek Harness",
      "resources",
      "runtime",
      "cli",
      "bin",
    ),
  );
  if (programFiles) {
    push(
      path.win32.join(
        programFiles,
        "DeepSeek Harness",
        "resources",
        "runtime",
        "cli",
        "bin",
      ),
    );
  }
  if (programFilesX86) {
    push(
      path.win32.join(
        programFilesX86,
        "DeepSeek Harness",
        "resources",
        "runtime",
        "cli",
        "bin",
      ),
    );
  }
  return dirs;
}

/**
 * Resolve the `dsh` binary.
 *
 * Order is part of the public contract:
 * BRAWN_DSH_BIN, DSH_BIN, PATH, then the macOS/Windows app bundle.
 */
export function resolveDshBin(options: DshResolveOptions = {}): string | null {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const platform = options.platform ?? process.platform;
  const homeDir =
    options.homeDir || executableEnvValue(env, "HOME", "USERPROFILE") || os.homedir();
  const probe = options.probe ?? ((candidate: string) => isExecutableFile(candidate, platform));

  for (const key of ["BRAWN_DSH_BIN", "DSH_BIN"]) {
    const override = trimmedEnv(env, key);
    if (override) {
      return probe(override) ? override : null;
    }
  }

  const onPath = findOnPath("dsh", env, platform, homeDir, {
    fallbacks: options.fallbacks,
    probe: options.probe,
  });
  if (onPath) {
    return onPath;
  }

  if (platform === "darwin") {
    for (const candidate of dshBundleCandidates(homeDir)) {
      if (probe(candidate)) {
        return candidate;
      }
    }
  }

  if (platform === "win32") {
    const names = executableNames("dsh", platform, env);
    for (const dir of windowsDshBundleDirs(env, homeDir)) {
      for (const name of names) {
        const candidate = path.win32.join(dir, name);
        if (probe(candidate)) {
          return candidate;
        }
        const foldedName = name.toLowerCase();
        if (foldedName !== name) {
          const folded = path.win32.join(dir, foldedName);
          if (probe(folded)) {
            return folded;
          }
        }
      }
    }
  }
  return null;
}

/** Profile selected for this process; defaults to the verified headless profile. */
export function resolveDshProfile(
  options: { env?: Record<string, string | undefined> } = {},
): string {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  return trimmedEnv(env, "BRAWN_DSH_PROFILE") ?? "headless";
}

/** Optional user patch layered after the profile's own config. */
export function resolveDshPatch(
  options: { env?: Record<string, string | undefined> } = {},
): string | null {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  return trimmedEnv(env, "BRAWN_DSH_PATCH");
}

/** Resolve candidate `dsh` home directories in precedence order. */
export function resolveDshHomeDirs(
  options: DshProfileReadOptions = {},
): string[] {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const platform = options.platform ?? process.platform;
  const homeDir =
    (options.homeDir && options.homeDir.trim()) ||
    (typeof env.HOME === "string" && env.HOME.trim()) ||
    lookupWindowsEnv(env, "USERPROFILE").trim() ||
    os.homedir();

  const homes: string[] = [];
  const pushUnique = (dir: string): void => {
    const trimmed = dir.trim();
    if (!trimmed) return;
    const resolved = path.resolve(expandHomePath(trimmed, homeDir));
    if (!homes.includes(resolved)) {
      homes.push(resolved);
    }
  };

  const envDshHome = lookupWindowsEnv(env, "DSH_HOME").trim();
  if (envDshHome) {
    pushUnique(envDshHome);
    return homes;
  }

  if (homeDir) {
    pushUnique(path.join(homeDir, ".dsh"));
  }
  const userProfile = lookupWindowsEnv(env, "USERPROFILE").trim();
  if (userProfile) {
    pushUnique(path.join(userProfile, ".dsh"));
  }
  const windowsHome =
    (options.homeDir && options.homeDir.trim()) || userProfile || homeDir;
  const appData =
    lookupWindowsEnv(env, "APPDATA").trim() ||
    (platform === "win32" && windowsHome
      ? path.join(windowsHome, "AppData", "Roaming")
      : "");
  const localAppData =
    lookupWindowsEnv(env, "LOCALAPPDATA").trim() ||
    (platform === "win32" && windowsHome
      ? path.join(windowsHome, "AppData", "Local")
      : "");
  if (appData) {
    pushUnique(path.join(appData, "DeepSeek Harness"));
  }
  if (localAppData) {
    pushUnique(path.join(localAppData, "DeepSeek Harness"));
  }
  return homes;
}

/** True when a `dsh` `tui` profile directory exists under any resolved DSH home. */
export function hasDshTuiProfile(
  options: DshProfileReadOptions & {
    existsSync?: (target: string) => boolean;
  } = {},
): boolean {
  const exists = options.existsSync ?? fs.existsSync;
  for (const dshHome of resolveDshHomeDirs(options)) {
    try {
      if (exists(path.join(dshHome, "profiles", "tui"))) {
        return true;
      }
    } catch {
      // ignore inaccessible candidates
    }
  }
  return false;
}

function physicalPath(value: string): string {
  try {
    return stripWindowsExtendedPrefix(fs.realpathSync.native(value));
  } catch {
    return safeRealpath(value);
  }
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function evaluateGitCommonDir(
  effective: string,
  rawCommon: string,
  rawTopLevel: string,
): string | null {
  const trimmed = rawCommon.trim();
  if (!trimmed) return null;
  const common = physicalPath(
    path.isAbsolute(trimmed) ? trimmed : path.join(effective, trimmed),
  );
  const topLevel = rawTopLevel.trim() ? physicalPath(rawTopLevel.trim()) : "";
  let gitPointer = false;
  if (topLevel) {
    try {
      gitPointer = fs.lstatSync(path.join(topLevel, ".git")).isFile();
    } catch {
      gitPointer = false;
    }
  }
  return gitPointer || !isInside(effective, common) ? common : null;
}

/**
 * Resolve the shared `.git` directory asynchronously for a worktree/subdirectory.
 * When `topLevelHint` is `null` (already known non-Git), spawns zero subprocesses.
 */
export async function resolveGitCommonDirAsync(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  topLevelHint?: string | null,
): Promise<string | null> {
  if (topLevelHint === null) return null;
  const effective = physicalPath(cwd);
  const gitEnv = withLiveWindowsPath(env) as NodeJS.ProcessEnv;
  const commonPromise = runGit(effective, ["rev-parse", "--git-common-dir"], 10_000, gitEnv);
  const topPromise =
    topLevelHint !== undefined
      ? Promise.resolve({ returncode: 0, stdout: topLevelHint, stderr: "" })
      : runGit(effective, ["rev-parse", "--show-toplevel"], 10_000, gitEnv);
  const [commonRes, topRes] = await Promise.all([commonPromise, topPromise]);
  if (commonRes.returncode !== 0) return null;
  return evaluateGitCommonDir(
    effective,
    commonRes.stdout,
    topRes.returncode === 0 ? topRes.stdout : "",
  );
}

/**
 * Resolve the shared `.git` directory for a worktree/subdirectory (sync fallback).
 */
export function resolveGitCommonDir(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const effective = physicalPath(cwd);
  const gitEnv = withLiveWindowsPath(env);
  const gitBin = findExecutableInPath("git", gitEnv) || "git";
  const run = (args: string[]): string | null => {
    try {
      const res = spawnSync(gitBin, args, {
        cwd: effective,
        env: gitEnv as NodeJS.ProcessEnv,
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
      });
      return res.status === 0 ? String(res.stdout ?? "") : null;
    } catch {
      return null;
    }
  };
  const rawCommon = run(["rev-parse", "--git-common-dir"]);
  if (rawCommon === null) return null;
  const rawTop = run(["rev-parse", "--show-toplevel"]) ?? "";
  return evaluateGitCommonDir(effective, rawCommon, rawTop);
}
