// Cross-platform executable discovery for the external agent CLIs.
//
// PATH lookup differs enough between POSIX and Windows to deserve one shared
// implementation: Windows needs PATHEXT ordering and quoted PATH entries, and
// GUI-launched processes on every platform need the common user binary
// directories that a login shell would otherwise add.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

export interface ExecutableSearchOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Disable GUI/user fallback directories (isolated tests and locked-down hosts). */
  fallbacks?: boolean;
  /** Injectable file check for deterministic discovery tests. */
  probe?: (filePath: string) => boolean;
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
      executableEnvValue(env, "USERPROFILE") || homeDir || os.homedir();
    const appData =
      executableEnvValue(env, "APPDATA") ||
      path.win32.join(windowsHome, "AppData", "Roaming");
    const localAppData =
      executableEnvValue(env, "LOCALAPPDATA") ||
      path.win32.join(windowsHome, "AppData", "Local");
    dirs.push(
      path.win32.join(appData, "npm"),
      path.win32.join(localAppData, "Programs"),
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
    pathApi.join(homeDir, ".asdf", "shims"),
    pathApi.join(homeDir, ".mise", "shims"),
    ...nvmBinDirs(homeDir, pathApi),
  );
  return dirs;
}

function pathFallbacksEnabled(env: Record<string, string | undefined>): boolean {
  const value = executableEnvValue(env, "BRAWN_DISABLE_PATH_FALLBACKS");
  return !/^(?:1|true|yes|on)$/i.test(value.trim());
}

/** PATH entries first, then GUI/user fallback directories. */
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
