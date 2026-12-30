// Runtime Node.js >= 22.13.0 / `node:sqlite` guard, lazy loader, and one-hop
// GUI-PATH re-exec helper.
//
// Bundled entrypoints (`hook-guard.mjs`, `server.mjs`, `daemon.mjs`,
// `codex-cli.mjs`) MUST NOT have a static top-level `import ... from "node:sqlite"`
// statement, otherwise Node 18/20 throws `ERR_UNKNOWN_BUILTIN_MODULE` during
// ESM module parsing before any user-facing diagnostic can run.

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

export type NodeSqliteModule = typeof import("node:sqlite");
export type DatabaseSyncConstructor = NodeSqliteModule["DatabaseSync"];

export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 13;
export const MIN_NODE_PATCH = 0;
export const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}`;
export const NODE_REEXEC_ENV = "BRAWN_NODE_REEXEC";
export const SIMULATE_UNSUPPORTED_NODE_ENV = "BRAWN_SIMULATE_UNSUPPORTED_NODE";

const runtimeRequire = createRequire(import.meta.url);
let cachedSqliteModule: NodeSqliteModule | null | undefined;

export interface NodeSqliteSupportResult {
  supported: boolean;
  version: string;
  execPath: string;
  reason: "ok" | "simulated" | "version_too_old" | "missing_sqlite";
  message: string | null;
}

export interface CheckNodeSqliteOptions {
  env?: Record<string, string | undefined>;
  version?: string;
  execPath?: string;
  /** Test seam replacing `createRequire(import.meta.url)("node:sqlite")`. */
  loader?: () => NodeSqliteModule | null;
}

export interface DiscoverNodeCandidatesOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Record<string, string | undefined>;
}

export interface FindCompatibleNodeOptions extends DiscoverNodeCandidatesOptions {
  currentExecPath?: string;
  candidates?: readonly string[];
  probeVersion?: (candidatePath: string) => string | null;
  existsSync?: (target: string) => boolean;
}

export interface ReexecStdinLike extends NodeJS.ReadableStream {
  unref?: () => unknown;
}

export interface ReexecOptions extends CheckNodeSqliteOptions, FindCompatibleNodeOptions {
  mode?: "sync" | "async";
  argv?: readonly string[];
  allowInVitest?: boolean;
  setExitCode?: boolean;
  spawnSyncImpl?: typeof spawnSync;
  spawnImpl?: typeof spawn;
  /** Optional custom stdio streams (primarily for tests); production async mode uses `stdio: "inherit"`. */
  stdin?: ReexecStdinLike;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  /** Optional test seam replacing `process.kill(process.pid, signal)`. */
  killSelf?: (signal: NodeJS.Signals) => void;
}

export interface ReexecResult {
  reexeced: boolean;
  nodePath?: string;
  exitCode?: number;
  signal?: NodeJS.Signals | null;
}

/** Parse a Node semver string (`v22.13.0` or `22.13.0-rc1`) into `[major, minor, patch]`. */
export function parseNodeVersion(raw: string): [number, number, number] | null {
  if (typeof raw !== "string") return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:$|[+-])/.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compare two `[major, minor, patch]` tuples (`-1`, `0`, or `1`). */
export function compareNodeVersions(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]! ? 1 : -1;
  }
  return 0;
}

/** True when `version` is `>= 22.13.0`. */
export function isNodeVersionSupported(version: string): boolean {
  const parsed = parseNodeVersion(version);
  if (parsed === null) return false;
  return compareNodeVersions(parsed, [MIN_NODE_MAJOR, MIN_NODE_MINOR, MIN_NODE_PATCH]) >= 0;
}

/** Format a clear, actionable diagnostic when Node is too old or lacks `node:sqlite`. */
export function formatUnsupportedNodeMessage(
  execPath: string = process.execPath,
  version: string = process.versions.node,
): string {
  const cleanVersion =
    (typeof version === "string" ? version.trim().replace(/^v/i, "") : "") ||
    process.versions.node;
  const cleanExecPath = (typeof execPath === "string" ? execPath.trim() : "") || process.execPath;
  return (
    `Brawn requires Node.js >= ${MIN_NODE_VERSION} (with built-in node:sqlite), ` +
    `but the host launched Node v${cleanVersion} (${cleanExecPath}). ` +
    `Upgrade Node.js to 22.13+ (or ensure your >= 22.13 node binary is first on PATH) and reload Brawn.`
  );
}

function parseSimulatedUnsupportedVersion(
  env: Record<string, string | undefined>,
): string | null {
  const raw = env[SIMULATE_UNSUPPORTED_NODE_ENV]?.trim();
  if (!raw || /^(?:0|false|off|no)$/i.test(raw)) return null;
  if (parseNodeVersion(raw) !== null) {
    return raw.replace(/^v/i, "");
  }
  return "20.0.0";
}

function loadDefaultSqliteModule(): NodeSqliteModule | null {
  if (cachedSqliteModule !== undefined) {
    return cachedSqliteModule;
  }
  try {
    const mod = runtimeRequire("node:sqlite") as NodeSqliteModule;
    cachedSqliteModule = mod && typeof mod.DatabaseSync === "function" ? mod : null;
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

/**
 * Verify that this process runs Node `>= 22.13.0` and can load `node:sqlite`.
 * Supports deterministic simulation via `BRAWN_SIMULATE_UNSUPPORTED_NODE` or `options`.
 */
export function checkNodeSqliteSupport(
  options: CheckNodeSqliteOptions = {},
): NodeSqliteSupportResult {
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const simulatedVersion = parseSimulatedUnsupportedVersion(env);
  if (simulatedVersion !== null) {
    return {
      supported: false,
      version: simulatedVersion,
      execPath,
      reason: "simulated",
      message: formatUnsupportedNodeMessage(execPath, simulatedVersion),
    };
  }

  const version = (options.version ?? process.versions.node).trim().replace(/^v/i, "");
  if (!isNodeVersionSupported(version)) {
    return {
      supported: false,
      version,
      execPath,
      reason: "version_too_old",
      message: formatUnsupportedNodeMessage(execPath, version),
    };
  }

  let mod: NodeSqliteModule | null = null;
  try {
    mod = options.loader ? options.loader() : loadDefaultSqliteModule();
  } catch {
    mod = null;
  }
  if (!mod || typeof mod.DatabaseSync !== "function") {
    return {
      supported: false,
      version,
      execPath,
      reason: "missing_sqlite",
      message: formatUnsupportedNodeMessage(execPath, version),
    };
  }

  return {
    supported: true,
    version,
    execPath,
    reason: "ok",
    message: null,
  };
}

/** Lazily load `node:sqlite`'s `DatabaseSync` constructor, or `null` when unsupported. */
export function loadNodeSqliteDatabaseSync(
  options: CheckNodeSqliteOptions = {},
): DatabaseSyncConstructor | null {
  const support = checkNodeSqliteSupport(options);
  if (!support.supported) return null;
  try {
    const mod = options.loader ? options.loader() : loadDefaultSqliteModule();
    return mod && typeof mod.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
}

/** Load `node:sqlite`'s `DatabaseSync` constructor or throw an actionable message. */
export function requireNodeSqliteDatabaseSync(
  options: CheckNodeSqliteOptions = {},
): DatabaseSyncConstructor {
  const support = checkNodeSqliteSupport(options);
  if (!support.supported) {
    throw new Error(support.message ?? formatUnsupportedNodeMessage(support.execPath, support.version));
  }
  const ctor = loadNodeSqliteDatabaseSync(options);
  if (!ctor) {
    throw new Error(formatUnsupportedNodeMessage(support.execPath, support.version));
  }
  return ctor;
}

function listVersionedSubdirNodes(
  versionsRoot: string,
  tailSegments: readonly string[],
): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(versionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const parsedEntries: Array<{ version: [number, number, number]; binPath: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const parsed = parseNodeVersion(entry.name);
    if (!parsed || compareNodeVersions(parsed, [MIN_NODE_MAJOR, MIN_NODE_MINOR, MIN_NODE_PATCH]) < 0) {
      continue;
    }
    parsedEntries.push({
      version: parsed,
      binPath: path.join(versionsRoot, entry.name, ...tailSegments),
    });
  }
  parsedEntries.sort((a, b) => compareNodeVersions(b.version, a.version));
  return parsedEntries.map((item) => item.binPath);
}

/** Enumerate well-known Node binary locations often missed by GUI app `PATH`s. */
export function discoverCandidateNodeBinaries(
  options: DiscoverNodeCandidatesOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const candidates: string[] = [];

  if (platform === "win32") {
    const programFiles = env.ProgramFiles?.trim();
    if (programFiles) {
      candidates.push(path.win32.join(programFiles, "nodejs", "node.exe"));
    }
    candidates.push("C:\\Program Files\\nodejs\\node.exe");
    candidates.push(path.win32.join(homeDir, ".volta", "bin", "node.exe"));
  } else {
    candidates.push("/opt/homebrew/bin/node");
    candidates.push("/usr/local/bin/node");
    candidates.push(path.join(homeDir, ".volta", "bin", "node"));
    candidates.push(path.join(homeDir, ".asdf", "shims", "node"));
    candidates.push(
      ...listVersionedSubdirNodes(path.join(homeDir, ".nvm", "versions", "node"), ["bin", "node"]),
    );
    candidates.push(
      ...listVersionedSubdirNodes(
        path.join(homeDir, ".local", "share", "fnm", "node-versions"),
        ["installation", "bin", "node"],
      ),
    );
    if (platform === "darwin") {
      candidates.push(
        ...listVersionedSubdirNodes(
          path.join(homeDir, "Library", "Application Support", "fnm", "node-versions"),
          ["installation", "bin", "node"],
        ),
      );
    }
  }

  return [...new Set(candidates)];
}

function defaultProbeNodeVersion(candidatePath: string): string | null {
  try {
    const res = spawnSync(candidatePath, ["--version"], {
      encoding: "utf8",
      timeout: 1_500,
      windowsHide: true,
    });
    if (res.error || res.status !== 0) return null;
    const output = (res.stdout ?? "").trim();
    return output || null;
  } catch {
    return null;
  }
}

function canonicalPathKey(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** Find the first well-known Node binary reporting `--version` `>= 22.13.0`. */
export function findCompatibleNodeBinary(
  options: FindCompatibleNodeOptions = {},
): string | null {
  const currentKey = canonicalPathKey(options.currentExecPath ?? process.execPath);
  const exists = options.existsSync ?? fs.existsSync;
  const probe = options.probeVersion ?? defaultProbeNodeVersion;
  const candidates = options.candidates ?? discoverCandidateNodeBinaries(options);
  const seen = new Set<string>([currentKey]);

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (!exists(candidate)) continue;
    } catch {
      continue;
    }
    const key = options.candidates ? candidate : canonicalPathKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);

    const version = probe(candidate);
    if (version && isNodeVersionSupported(version)) {
      return candidate;
    }
  }
  return null;
}

/**
 * One-hop re-exec helper for CLI, hook, and MCP entrypoints launched under an
 * unsupported Node runtime (common when GUI apps inherit a minimal PATH).
 *
 * Strictly zero-loop: never runs when already supported, when
 * `BRAWN_NODE_REEXEC=1`, or under `VITEST`.
 */
export function maybeReexecWithCompatibleNode(
  options: ReexecOptions = {},
): ReexecResult {
  const env = options.env ?? process.env;
  if (env[NODE_REEXEC_ENV] === "1") {
    return { reexeced: false };
  }
  if (env.VITEST && options.allowInVitest !== true) {
    return { reexeced: false };
  }

  const support = checkNodeSqliteSupport({
    env,
    version: options.version,
    execPath: options.execPath,
    loader: options.loader,
  });
  if (support.supported) {
    return { reexeced: false };
  }
  if (support.reason === "simulated" && options.candidates === undefined) {
    return { reexeced: false };
  }

  const compatibleNode = findCompatibleNodeBinary({
    platform: options.platform,
    homeDir: options.homeDir,
    env,
    currentExecPath: options.currentExecPath ?? options.execPath ?? process.execPath,
    candidates: options.candidates,
    probeVersion: options.probeVersion,
    existsSync: options.existsSync,
  });
  if (!compatibleNode) {
    return { reexeced: false };
  }

  const args = [...(options.argv ?? process.argv.slice(1))];
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    [NODE_REEXEC_ENV]: "1",
  };
  const mode = options.mode ?? "sync";
  const killSelf =
    options.killSelf ?? ((signal: NodeJS.Signals) => process.kill(process.pid, signal));

  if (mode === "sync") {
    const runSync = options.spawnSyncImpl ?? spawnSync;
    const res = runSync(compatibleNode, args, {
      stdio: "inherit",
      env: childEnv,
      windowsHide: true,
    });
    if (res.error) {
      return { reexeced: false };
    }
    if (res.signal) {
      if (options.setExitCode !== false) {
        killSelf(res.signal);
      }
      return { reexeced: true, nodePath: compatibleNode, signal: res.signal };
    }
    const exitCode = res.status ?? 0;
    if (options.setExitCode !== false) {
      process.exitCode = exitCode;
    }
    return { reexeced: true, nodePath: compatibleNode, exitCode };
  }

  const runAsync = options.spawnImpl ?? spawn;
  const useCustomStreams =
    options.stdin !== undefined ||
    options.stdout !== undefined ||
    options.stderr !== undefined;
  const stdin = options.stdin ?? (process.stdin as ReexecStdinLike);
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  const child = runAsync(compatibleNode, args, {
    stdio: useCustomStreams ? ["pipe", "pipe", "pipe"] : "inherit",
    env: childEnv,
    windowsHide: true,
  });

  if (useCustomStreams) {
    child.stdin?.on("error", () => {});
    stdin.on("error", () => {});
    if (child.stdin) {
      stdin.pipe(child.stdin);
    }
    child.stdout?.pipe(stdout);
    child.stderr?.pipe(stderr);
  }

  const onSigTerm = (): void => {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  };
  const onSigInt = (): void => {
    try {
      child.kill("SIGINT");
    } catch {
      // ignore
    }
  };
  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);

  const detach = (): void => {
    process.off("SIGTERM", onSigTerm);
    process.off("SIGINT", onSigInt);
    if (useCustomStreams) {
      if (child.stdin) {
        try {
          stdin.unpipe(child.stdin);
        } catch {
          // ignore
        }
      }
      try {
        stdin.pause?.();
      } catch {
        // ignore
      }
      try {
        stdin.unref?.();
      } catch {
        // ignore
      }
    }
  };

  child.on("error", () => {
    detach();
    if (options.setExitCode !== false) {
      process.exitCode = 1;
    }
  });
  child.on("close", (code, signal) => {
    detach();
    if (options.setExitCode !== false) {
      if (signal) {
        killSelf(signal);
      } else {
        process.exitCode = code ?? 0;
      }
    }
  });

  return { reexeced: true, nodePath: compatibleNode };
}
