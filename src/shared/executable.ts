// Cross-platform executable discovery for the external agent CLIs.
//
// PATH lookup differs enough between POSIX and Windows to deserve one shared
// implementation: Windows needs PATHEXT ordering and quoted PATH entries, and
// GUI-launched processes on every platform need the common user binary
// directories that a login shell would otherwise add.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

const WINDOWS_REG_USER_KEY = "HKCU\\Environment";
const WINDOWS_REG_MACHINE_KEY =
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";
const WINDOWS_REG_QUERY_TIMEOUT_MS = 700;
const WINDOWS_REG_CACHE_TTL_MS = 30_000;

export interface WindowsRegistryPathSnapshot {
  user: string;
  machine: string;
}

export type WindowsRegistryPathReader = (
  env: Record<string, string | undefined>,
) => WindowsRegistryPathSnapshot;

export interface WindowsLivePathOptions {
  platform?: NodeJS.Platform;
  /** Disable live Registry lookup (isolated tests and locked-down hosts). */
  fallbacks?: boolean;
  /** Bypass the in-process Registry PATH cache. */
  forceRefresh?: boolean;
  /** Injectable clock (ms) for deterministic cache tests. */
  now?: () => number;
  /** Cache TTL in ms (defaults to 30 s). */
  ttlMs?: number;
  /** Injectable registry reader for deterministic cross-platform tests. */
  registryReader?: WindowsRegistryPathReader;
}

export interface ExecutableSearchOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Disable GUI/user fallback directories (isolated tests and locked-down hosts). */
  fallbacks?: boolean;
  /** Injectable file check for deterministic discovery tests. */
  probe?: (filePath: string) => boolean;
}

let windowsRegistryCache: { at: number; value: WindowsRegistryPathSnapshot } | null = null;
let windowsRegistryReaderOverride: WindowsRegistryPathReader | null = null;

/** Case-insensitive env lookup for Windows variables (`ProgramFiles`, `LocalAppData`, ...). */
export function lookupWindowsEnv(
  env: Record<string, string | undefined>,
  ...keys: string[]
): string {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === "string" && value) {
      return value;
    }
  }
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  for (const [key, value] of Object.entries(env)) {
    if (wanted.has(key.toLowerCase()) && typeof value === "string" && value) {
      return value;
    }
  }
  return "";
}

/** Parse a `Path` value from `reg.exe query <key> /v Path` output. */
export function parseWindowsRegQueryPath(stdout: string): string {
  const match = /^\s*Path\s+REG_(?:EXPAND_)?SZ[ \t]+(.*)$/im.exec(stdout);
  return match ? match[1].trim() : "";
}

/**
 * Expand `%VAR%` references in a Windows Registry `REG_EXPAND_SZ` string safely.
 *
 * Uses case-insensitive env matching, bounds expansion to two passes, leaves
 * unknown variables untouched, and never expands `%PATH%` recursively.
 */
export function expandWindowsEnvRefs(
  value: string,
  env: Record<string, string | undefined>,
): string {
  const lookup = new Map<string, string>();
  for (const [key, val] of Object.entries(env)) {
    if (typeof val === "string" && val && key.toLowerCase() !== "path") {
      lookup.set(key.toLowerCase(), val);
    }
  }
  const userProfile = lookup.get("userprofile");
  if (userProfile) {
    if (!lookup.has("appdata")) {
      lookup.set("appdata", path.win32.join(userProfile, "AppData", "Roaming"));
    }
    if (!lookup.has("localappdata")) {
      lookup.set("localappdata", path.win32.join(userProfile, "AppData", "Local"));
    }
  }
  let current = value;
  for (let pass = 0; pass < 2; pass += 1) {
    let changed = false;
    const next = current.replace(/%([^%\r\n]+)%/g, (match, rawName: string) => {
      const name = rawName.trim().toLowerCase();
      if (!name || name === "path") {
        return match;
      }
      const replacement = lookup.get(name);
      if (replacement !== undefined) {
        changed = true;
        return replacement;
      }
      return match;
    });
    current = next;
    if (!changed) {
      break;
    }
  }
  return current;
}

function queryWindowsRegistryKeyPath(regBin: string, key: string): string {
  try {
    const result = spawnSync(regBin, ["query", key, "/v", "Path"], {
      encoding: "utf8",
      timeout: WINDOWS_REG_QUERY_TIMEOUT_MS,
      windowsHide: true,
      shell: false,
    });
    if (result.status !== 0 || result.error) {
      return "";
    }
    return parseWindowsRegQueryPath(String(result.stdout ?? ""));
  } catch {
    return "";
  }
}

function readWindowsRegistryPathFromHost(
  env: Record<string, string | undefined>,
): WindowsRegistryPathSnapshot {
  if (process.platform !== "win32") {
    return { user: "", machine: "" };
  }
  const systemRoot = lookupWindowsEnv(env, "SystemRoot", "WINDIR");
  const regBin = systemRoot
    ? path.win32.join(systemRoot, "System32", "reg.exe")
    : "reg.exe";
  return {
    user: queryWindowsRegistryKeyPath(regBin, WINDOWS_REG_USER_KEY),
    machine: queryWindowsRegistryKeyPath(regBin, WINDOWS_REG_MACHINE_KEY),
  };
}

function usesRealHostPath(env: Record<string, string | undefined>): boolean {
  if (env === process.env) {
    return true;
  }
  const hostPath = executableEnvValue(process.env, "PATH", "Path", "path");
  if (!hostPath) {
    return false;
  }
  const envPath = executableEnvValue(env, "PATH", "Path", "path");
  return envPath === hostPath;
}

/** Clear the cached Windows Registry PATH snapshot (called on force-refresh / Recheck). */
export function clearWindowsRegistryPathCache(): void {
  windowsRegistryCache = null;
}

/** Test seam: override the Windows Registry PATH reader (pass null to restore). */
export function setWindowsRegistryPathReader(
  reader: WindowsRegistryPathReader | null,
): void {
  windowsRegistryReaderOverride = reader;
  windowsRegistryCache = null;
}

/**
 * Read live User + Machine `Path` entries from Windows Registry.
 *
 * Returns empty strings on non-win32 platforms, when fallbacks are disabled,
 * or when an isolated test env does not use the real host PATH (unless a test
 * reader is injected). Never throws.
 */
export function readWindowsRegistryPath(
  env: Record<string, string | undefined>,
  options: WindowsLivePathOptions = {},
): WindowsRegistryPathSnapshot {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { user: "", machine: "" };
  }
  if (options.fallbacks === false || !pathFallbacksEnabled(env)) {
    return { user: "", machine: "" };
  }
  const customReader = options.registryReader ?? windowsRegistryReaderOverride;
  if (!customReader && !usesRealHostPath(env)) {
    return { user: "", machine: "" };
  }
  if (options.registryReader) {
    try {
      const raw = options.registryReader(env);
      return {
        user: typeof raw?.user === "string" ? raw.user : "",
        machine: typeof raw?.machine === "string" ? raw.machine : "",
      };
    } catch {
      return { user: "", machine: "" };
    }
  }
  const now = (options.now ?? (() => Date.now()))();
  const ttlMs = options.ttlMs ?? WINDOWS_REG_CACHE_TTL_MS;
  if (
    !options.forceRefresh &&
    windowsRegistryCache !== null &&
    now - windowsRegistryCache.at >= 0 &&
    now - windowsRegistryCache.at < ttlMs
  ) {
    return { ...windowsRegistryCache.value };
  }
  const reader = windowsRegistryReaderOverride ?? readWindowsRegistryPathFromHost;
  let snapshot: WindowsRegistryPathSnapshot;
  try {
    const raw = reader(env);
    snapshot = {
      user: typeof raw?.user === "string" ? raw.user : "",
      machine: typeof raw?.machine === "string" ? raw.machine : "",
    };
  } catch {
    snapshot = { user: "", machine: "" };
  }
  windowsRegistryCache = { at: now, value: snapshot };
  return { ...snapshot };
}

/** Merge existing Windows PATH with live Registry User + Machine PATH, deduplicating case-insensitively. */
export function mergeWindowsPathEntries(
  existingPath: string,
  registry: WindowsRegistryPathSnapshot,
  env: Record<string, string | undefined>,
): string {
  const entries: string[] = [];
  const seen = new Set<string>();
  const addRaw = (rawList: string, expand: boolean): void => {
    if (!rawList) {
      return;
    }
    const expanded = expand ? expandWindowsEnvRefs(rawList, env) : rawList;
    for (const segment of expanded.split(";")) {
      const unquoted = stripPathQuotes(segment);
      if (!unquoted) {
        continue;
      }
      const key = unquoted.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        entries.push(unquoted);
      }
    }
  };
  addRaw(existingPath, false);
  addRaw(registry.user, true);
  addRaw(registry.machine, true);
  return entries.join(";");
}

function setEnvPathValue<T extends Record<string, string | undefined>>(
  env: T,
  pathValue: string,
  platform: NodeJS.Platform,
): T {
  const copy: Record<string, string | undefined> = { ...env };
  if (platform === "win32") {
    let primaryKey: string | null = null;
    for (const key of Object.keys(copy)) {
      if (key.toLowerCase() === "path") {
        if (primaryKey === null) {
          primaryKey = key;
        } else {
          delete copy[key];
        }
      }
    }
    copy[primaryKey ?? "PATH"] = pathValue;
  } else {
    copy.PATH = pathValue;
  }
  return copy as T;
}

/**
 * Return an env copy whose PATH merges live Windows Registry User + Machine
 * PATH entries on `win32` (so newly installed CLIs/Node/Git work immediately
 * without restarting Antigravity). Returns `env` unchanged on non-win32 or when
 * fallbacks are disabled / no new entries are found.
 */
export function withLiveWindowsPath<T extends Record<string, string | undefined>>(
  env: T,
  options: WindowsLivePathOptions = {},
): T {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return env;
  }
  if (options.fallbacks === false || !pathFallbacksEnabled(env)) {
    return env;
  }
  const hasPathVariable = Object.keys(env).some((key) => key.toLowerCase() === "path");
  if (!hasPathVariable && env !== process.env) {
    return env;
  }
  const snapshot = readWindowsRegistryPath(env, options);
  if (!snapshot.user && !snapshot.machine) {
    return env;
  }
  const existingPath = executableEnvValue(env, "PATH", "Path", "path");
  const mergedPath = mergeWindowsPathEntries(existingPath, snapshot, env);
  if (!mergedPath || mergedPath === existingPath) {
    return env;
  }
  return setEnvPathValue(env, mergedPath, platform);
}

export function executableEnvValue(
  env: Record<string, string | undefined>,
  ...keys: string[]
): string {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === "string" && value) {
      return value;
    }
  }
  return "";
}

export function stripPathQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** True when `filePath` is an executable file for the given platform. */
export function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) {
      return false;
    }
    // X_OK is a no-op on Windows; F_OK plus isFile is the meaningful check.
    fs.accessSync(
      filePath,
      platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

function pathApiFor(platform: NodeJS.Platform): typeof path.win32 {
  return platform === "win32" ? path.win32 : path.posix;
}

function pathDelimiterFor(platform: NodeJS.Platform): string {
  return pathApiFor(platform).delimiter;
}

/** Executable names to try, honouring PATHEXT on Windows. */
export function executableNames(
  command: string,
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): string[] {
  if (platform !== "win32") {
    return [command];
  }
  return windowsExecutableNames(
    command,
    executableEnvValue(env, "PATHEXT", "Pathext") || DEFAULT_PATHEXT,
  );
}

/**
 * Apply PATHEXT ordering to a bare command name.
 *
 * Windows resolves an extensionless command through PATHEXT first, so a bare
 * file is only a candidate when `.` is explicitly present in PATHEXT. This
 * matters in `%APPDATA%\npm`, where npm installs both a POSIX `claude` shell
 * script and `claude.cmd` next to each other.
 */
export function windowsExecutableNames(command: string, pathext?: string): string[] {
  if (path.win32.extname(command)) {
    return [command];
  }
  const extensions = (pathext && pathext.trim() ? pathext : DEFAULT_PATHEXT)
    .split(";")
    .map((item) => item.trim())
    .filter(Boolean);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const rawExtension of extensions) {
    const extension = rawExtension.startsWith(".") ? rawExtension : `.${rawExtension}`;
    const name = extension === "." ? command : `${command}${extension}`;
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

function nvmBinDirs(homeDir: string, pathApi: typeof path.win32): string[] {
  const versionsDir = pathApi.join(homeDir, ".nvm", "versions", "node");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(versionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => pathApi.join(versionsDir, entry.name, "bin"))
    .filter((binDir) => {
      try {
        return fs.statSync(binDir).isDirectory();
      } catch {
        return false;
      }
    })
    .sort()
    .reverse();
}

/** Common binary directories a GUI-launched process would not inherit. */
export function fallbackBinaryDirs(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
): string[] {
  const pathApi = pathApiFor(platform);
  const dirs: string[] = [];

  if (platform === "win32") {
    const windowsHome =
      lookupWindowsEnv(env, "USERPROFILE") || homeDir || os.homedir();
    const appData =
      lookupWindowsEnv(env, "APPDATA") ||
      path.win32.join(windowsHome, "AppData", "Roaming");
    const localAppData =
      lookupWindowsEnv(env, "LOCALAPPDATA") ||
      path.win32.join(windowsHome, "AppData", "Local");
    const programFiles =
      lookupWindowsEnv(env, "ProgramFiles") || "C:\\Program Files";
    const programFilesX86 =
      lookupWindowsEnv(env, "ProgramFiles(x86)") || "C:\\Program Files (x86)";
    const nvmSymlink = stripPathQuotes(lookupWindowsEnv(env, "NVM_SYMLINK"));
    const pnpmHome = stripPathQuotes(lookupWindowsEnv(env, "PNPM_HOME"));
    const voltaHome = stripPathQuotes(lookupWindowsEnv(env, "VOLTA_HOME"));

    dirs.push(
      path.win32.join(appData, "npm"),
      ...(pnpmHome ? [pnpmHome] : []),
      path.win32.join(localAppData, "pnpm"),
      ...(voltaHome ? [path.win32.join(voltaHome, "bin")] : []),
      path.win32.join(localAppData, "Volta", "bin"),
      ...(nvmSymlink ? [nvmSymlink] : []),
      path.win32.join(localAppData, "Programs", "nodejs"),
      path.win32.join(programFiles, "nodejs"),
      path.win32.join(localAppData, "Programs", "Git", "cmd"),
      path.win32.join(programFiles, "Git", "cmd"),
      path.win32.join(programFilesX86, "Git", "cmd"),
      path.win32.join(windowsHome, ".bun", "bin"),
      path.win32.join(windowsHome, ".cargo", "bin"),
      path.win32.join(windowsHome, "scoop", "shims"),
      path.win32.join(localAppData, "Programs"),
      path.win32.join(localAppData, "Programs", "Antigravity", "bin"),
      path.win32.join(
        localAppData,
        "Programs",
        "Antigravity",
        "resources",
        "app",
        "bin",
      ),
      path.win32.join(windowsHome, ".antigravity", "bin"),
      path.win32.join(windowsHome, ".gemini", "antigravity", "bin"),
      path.win32.join(windowsHome, ".local", "bin"),
      path.win32.join(windowsHome, ".claude", "local"),
    );
  }

  dirs.push(
    "/opt/homebrew/bin",
    "/usr/local/bin",
    pathApi.join(homeDir, ".local", "bin"),
    pathApi.join(homeDir, ".npm-global", "bin"),
    pathApi.join(homeDir, ".volta", "bin"),
    pathApi.join(homeDir, ".bun", "bin"),
    pathApi.join(homeDir, ".cargo", "bin"),
    pathApi.join(homeDir, ".local", "share", "pnpm"),
    ...(platform === "darwin"
      ? [
          pathApi.join(homeDir, "Library", "pnpm"),
          "/Applications/Antigravity.app/Contents/Resources/app/bin",
          pathApi.join(
            homeDir,
            "Applications",
            "Antigravity.app",
            "Contents",
            "Resources",
            "app",
            "bin",
          ),
        ]
      : []),
    pathApi.join(homeDir, ".antigravity", "bin"),
    pathApi.join(homeDir, ".gemini", "antigravity", "bin"),
    pathApi.join(homeDir, ".asdf", "shims"),
    pathApi.join(homeDir, ".mise", "shims"),
    ...nvmBinDirs(homeDir, pathApi),
  );
  return dirs;
}

export function pathFallbacksEnabled(env: Record<string, string | undefined>): boolean {
  const value = executableEnvValue(env, "BRAWN_DISABLE_PATH_FALLBACKS");
  return !/^(?:1|true|yes|on)$/i.test(value.trim());
}

/** PATH entries first, then live Windows Registry PATH (win32), then GUI/user fallback directories. */
export function pathSearchDirs(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
  options: { fallbacks?: boolean } = {},
): string[] {
  const pathValue = executableEnvValue(env, "PATH", "Path", "path");
  const dirs: string[] = [];
  const seen = new Set<string>();
  const push = (dir: string): void => {
    const trimmed = dir.trim();
    if (!trimmed) {
      return;
    }
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(trimmed);
    }
  };

  for (const rawDir of pathValue.split(pathDelimiterFor(platform))) {
    push(stripPathQuotes(rawDir));
  }
  // An environment object with no PATH variable describes an intentionally
  // empty search space (tests, embedding hosts), not a GUI process missing the
  // login-shell additions. Only augment a real PATH.
  const hasPathVariable = ["PATH", "Path", "path"].some((key) =>
    Object.prototype.hasOwnProperty.call(env, key),
  );
  const includeFallbacks = (options.fallbacks ?? true) && hasPathVariable;
  if (includeFallbacks && pathFallbacksEnabled(env)) {
    if (platform === "win32") {
      const registry = readWindowsRegistryPath(env, {
        platform,
        fallbacks: options.fallbacks,
      });
      for (const rawList of [registry.user, registry.machine]) {
        if (!rawList) continue;
        const expanded = expandWindowsEnvRefs(rawList, env);
        for (const rawDir of expanded.split(";")) {
          push(stripPathQuotes(rawDir));
        }
      }
    }
    for (const dir of fallbackBinaryDirs(env, platform, homeDir)) {
      push(dir);
    }
  }
  return dirs;
}

/** Find an executable by name across PATH and the platform fallback dirs. */
export function findExecutableInPath(
  command: string,
  env: Record<string, string | undefined>,
  options: ExecutableSearchOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const pathApi = pathApiFor(platform);
  const probe = options.probe ?? ((candidate: string) => isExecutableFile(candidate, platform));

  if (pathApi.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return probe(command) ? command : null;
  }

  const homeDir =
    options.homeDir || executableEnvValue(env, "HOME", "USERPROFILE") || os.homedir();
  const dirs = pathSearchDirs(env, platform, homeDir, {
    fallbacks: options.fallbacks,
  });
  const names = executableNames(command, platform, env);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = pathApi.join(dir, name);
      if (probe(candidate)) {
        return candidate;
      }
      // Windows filesystems are case-insensitive; retry the executable name
      // folded so a case-sensitive CI volume behaves like the real platform.
      const foldedName = name.toLowerCase();
      if (platform === "win32" && foldedName !== name) {
        const folded = pathApi.join(dir, foldedName);
        if (probe(folded)) {
          return folded;
        }
      }
    }
  }
  return null;
}
