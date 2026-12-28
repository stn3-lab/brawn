// Small, dependency-light helpers shared by the job orchestrator modules.
//
// Everything here is pure or filesystem-local: path/cwd validation, project
// identity resolution, persisted-settings wrappers, timeout normalisation, and
// the timestamp and shell helpers. Keeping them out of `jobs.ts` makes the
// facade and the stateful modules easier to follow.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { orbState, orbStatusText } from "../telemetry/parsers/activity";
import { modelProvider as parserModelProvider, vendor as parserVendor } from "../telemetry/parsers/model";
import {
  PLUGIN_ROOT,
  PACKAGE_ID,
  migrateLegacyStateDirIfNeeded,
  resolveStateDir,
} from "../shared/constants";
import {
  normalizeGranularity as normalizeGranularitySetting,
  resolveDefaultExecutor as resolveDefaultExecutorSetting,
  resolveDefaultExecutorSafe as resolveDefaultExecutorSafeSetting,
  resolveGranularity,
  setDefaultExecutor as setDefaultExecutorSetting,
} from "../shared/settings";
import {
  coerceInt,
  WALL_TIMEOUT_DEFAULT_SEC,
  WALL_TIMEOUT_MIN_SEC,
  WALL_TIMEOUT_MAX_SEC,
  IDLE_TIMEOUT_DEFAULT_SEC,
  IDLE_TIMEOUT_MIN_SEC,
  IDLE_TIMEOUT_MAX_SEC,
} from "../telemetry/limits";
import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  applyPrivateDirMode,
  applyPrivateFileMode,
  expandHomePath,
  isDict,
  parseIsoTimestamp,
  safeRealpath,
} from "../shared/utils";
import {
  BLOCKED_ROOTS,
  IDLE_STATE_STALL_SEC,
  IDLE_STATE_WARN_SEC,
  MODE_SET,
  VALID_EXECUTORS,
  VALID_MODES,
  type Dict,
} from "./types";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export { isDict, resolveStateDir };

export function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function expandUser(value: string): string {
  return expandHomePath(value);
}

/** Count Unicode code points rather than UTF-16 code units. */
export function cpLength(text: string): number {
  return Array.from(text).length;
}

export function cpSlice(text: string, start: number, end?: number): string {
  return Array.from(text).slice(start, end).join("");
}

const FLOAT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How long a hook-written conversation binding stays authoritative. */
export const CONVERSATION_BINDING_TTL_SEC = 2 * 60 * 60;
const REVIEWER_TIMEOUT_DEFAULT_SEC = 300;
const REVIEWER_IDLE_TIMEOUT_DEFAULT_SEC = 180;

/** Parse a number or numeric/ISO-8601 timestamp string; return null otherwise. */
export function parseTimestamp(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === "boolean") {
    return null;
  }
  if (typeof value === "number") {
    return value;
  }
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const trimmed = value.trim();
  if (FLOAT_RE.test(trimmed)) {
    return Number.parseFloat(trimmed);
  }
  return parseIsoTimestamp(trimmed);
}

/** Quote a value for POSIX shell use. */
export function shellQuote(value: string): string {
  if (value === "") {
    return "''";
  }
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function isoNow(epochSeconds: number): string {
  return new Date(Math.floor(epochSeconds * 1000)).toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGTERM: 15,
};

export function signalNumber(signal: string | null | undefined): number | null {
  if (!signal) {
    return null;
  }
  return SIGNAL_NUMBERS[signal] ?? null;
}

export function toReturnCode(code: number | null | undefined, signal: string | null | undefined): number {
  if (code !== null && code !== undefined) {
    return code;
  }
  const number = signalNumber(signal);
  return number === null ? -1 : -number;
}

/** Create the state dir and stamp its package id when it is writable. */
export function ensureStateDir(stateDir: string): string {
  try {
    migrateLegacyStateDirIfNeeded(stateDir);
  } catch {
    // Migration is best-effort and must never abort startup.
  }
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    applyPrivateDirMode(stateDir);
    const marker = path.join(stateDir, ".package-id");
    let current: string | null = null;
    try {
      current = fs.readFileSync(marker, "utf8").trim();
    } catch {
      current = null;
    }
    if (current !== PACKAGE_ID) {
      fs.writeFileSync(marker, `${PACKAGE_ID}\n`, {
        encoding: "utf8",
        mode: PRIVATE_FILE_MODE,
      });
      applyPrivateFileMode(marker);
    }
  } catch {
    // Read-only state dirs (tests, shared mounts) must never abort startup.
  }
  return stateDir;
}

// ---------------------------------------------------------------------------
// State directory / granularity resolution
// ---------------------------------------------------------------------------

export function normalizeDelegationGranularity(value: unknown): string | null {
  return normalizeGranularitySetting(value);
}

/** Resolve task-splitting granularity from env, plugin config, or state config. */
export function getDelegationGranularity(
  stateDir: string,
  options: { pluginRoot?: string; env?: Record<string, string | undefined> } = {},
): string {
  return resolveGranularity(stateDir, {
    env: options.env ?? process.env,
  });
}

/** Never-throwing variant for read-only dashboard/probe surfaces. */
export function resolveDefaultExecutorSafe(
  pluginRoot: string = PLUGIN_ROOT,
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): (typeof VALID_EXECUTORS)[number] {
  return resolveDefaultExecutorSafeSetting(pluginRoot, stateDir, env);
}

/** Resolve the default executor from env, then config, then `dsh`. */
export function resolveDefaultExecutor(
  pluginRoot: string = PLUGIN_ROOT,
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): (typeof VALID_EXECUTORS)[number] {
  return resolveDefaultExecutorSetting(pluginRoot, stateDir, env);
}

/** Persist the user's default executor choice into `<stateDir>/config.json`. */
export function setDefaultExecutor(
  stateDir: string,
  executor: string,
  options: { pluginRoot?: string; env?: Record<string, string | undefined> } = {},
): (typeof VALID_EXECUTORS)[number] {
  return setDefaultExecutorSetting(stateDir, executor, {
    env: options.env ?? {},
  });
}

// ---------------------------------------------------------------------------
// cwd / project identity
// ---------------------------------------------------------------------------

/** Ensure the requested working directory exists and is not a sensitive root. */
export function validateCwd(cwdStr: unknown): string {
  if (!cwdStr || typeof cwdStr !== "string") {
    throw new Error("cwd must be a non-empty directory path.");
  }
  const resolved = safeRealpath(expandUser(cwdStr));
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`cwd does not exist or is not a directory: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`cwd does not exist or is not a directory: ${resolved}`);
  }
  const blocked = new Set(BLOCKED_ROOTS.map((root) => safeRealpath(root)));
  const home = safeRealpath(os.homedir());
  if (blocked.has(resolved) || resolved === home) {
    throw new Error(`Refusing to run executor directly in protected root directory: ${resolved}`);
  }
  return resolved;
}

/**
 * Locate the Git repository root for `cwd` purely via filesystem `.git` markers
 * (no subprocess spawn). For linked worktrees (`.git` file with `gitdir:` +
 * `commondir`), resolves to the main repository root so every worktree shares
 * the same project identity.
 */
function findGitProjectRootSync(cwd: string): string | null {
  let current = safeRealpath(cwd);
  try {
    if (!fs.statSync(current).isDirectory()) {
      current = path.dirname(current);
    }
  } catch {
    return null;
  }
  for (;;) {
    const dotGit = path.join(current, ".git");
    try {
      const stat = fs.lstatSync(dotGit);
      if (stat.isDirectory()) {
        return current;
      }
      if (stat.isFile()) {
        const content = fs.readFileSync(dotGit, "utf8");
        const match = /^\s*gitdir:\s*(.+)\s*$/m.exec(content);
        if (match) {
          const gitDir = safeRealpath(path.resolve(current, match[1].trim()));
          // Linked worktrees write a `commondir` file pointing back to the main `.git` dir.
          try {
            const commonRel = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
            if (commonRel) {
              const commonDir = safeRealpath(path.resolve(gitDir, commonRel));
              if (path.basename(commonDir) === ".git" && fs.statSync(commonDir).isDirectory()) {
                return path.dirname(commonDir);
              }
            }
          } catch {
            // Submodule or standalone gitfile without commondir: fall back to worktree/submodule root.
          }
        }
        return current;
      }
    } catch {
      // No .git entry at this directory; walk up.
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/** Resolve the stable project root/name used to isolate Brawn project views. */
export function resolveProjectIdentity(
  cwdPath: string | null | undefined,
  worktreeInput?: Dict | null,
): [string, string] {
  const worktree = isDict(worktreeInput) ? worktreeInput : {};

  for (const key of ["repo_root", "repository_root"]) {
    const candidate = worktree[key];
    if (typeof candidate === "string" && candidate.trim()) {
      const root = safeRealpath(expandUser(candidate));
      return [root, path.basename(root) || root];
    }
  }

  const cwdText = cwdPath === null || cwdPath === undefined ? "" : String(cwdPath).trim();
  const raw = cwdText ? expandUser(cwdText) : process.cwd();
  if (cwdText && fs.existsSync(raw)) {
    const gitRoot = findGitProjectRootSync(raw);
    if (gitRoot !== null) {
      const root = safeRealpath(expandUser(gitRoot));
      return [root, path.basename(root) || root];
    }
  }

  for (const key of ["repo_root", "repository_root", "original_cwd"]) {
    const candidate = worktree[key];
    if (typeof candidate === "string" && candidate.trim()) {
      const root = safeRealpath(expandUser(candidate));
      return [root, path.basename(root) || root];
    }
  }

  const root = safeRealpath(raw);
  return [root, path.basename(root) || root];
}

export function inferMode(role: string, mode?: string | null): string {
  if (mode) {
    if (!MODE_SET.has(mode)) {
      throw new Error(`Invalid mode '${mode}'. Expected one of ${JSON.stringify(VALID_MODES)}.`);
    }
    return mode;
  }
  return role === "explorer" || role === "reviewer" ? "read_only" : "workspace_write";
}

// ---------------------------------------------------------------------------
// Pure text / limit helpers
// ---------------------------------------------------------------------------

export function fileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

export function normalizeTimeout(value?: number | null): number {
  if (value === null || value === undefined) {
    return WALL_TIMEOUT_DEFAULT_SEC;
  }
  const seconds = coerceInt(value, "timeout_sec must be an integer number of seconds.");
  return Math.max(WALL_TIMEOUT_MIN_SEC, Math.min(seconds, WALL_TIMEOUT_MAX_SEC));
}

/** Reviewer wall-clock default, clamped to the regular timeout bounds. */
export function resolveReviewerTimeoutSec(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.BRAWN_REVIEWER_TIMEOUT_SEC;
  if (typeof raw !== "string" || !raw.trim()) {
    return REVIEWER_TIMEOUT_DEFAULT_SEC;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) {
    return REVIEWER_TIMEOUT_DEFAULT_SEC;
  }
  return Math.max(
    WALL_TIMEOUT_MIN_SEC,
    Math.min(Math.trunc(parsed), WALL_TIMEOUT_MAX_SEC),
  );
}

/** Reviewer idle-output default, clamped to the regular idle-timeout bounds (0 disables). */
export function resolveReviewerIdleTimeoutSec(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.BRAWN_REVIEWER_IDLE_TIMEOUT_SEC;
  if (typeof raw !== "string" || !raw.trim()) {
    return REVIEWER_IDLE_TIMEOUT_DEFAULT_SEC;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) {
    return REVIEWER_IDLE_TIMEOUT_DEFAULT_SEC;
  }
  const truncated = Math.trunc(parsed);
  if (truncated < 0) {
    return REVIEWER_IDLE_TIMEOUT_DEFAULT_SEC;
  }
  if (truncated === 0) {
    return 0;
  }
  return Math.max(IDLE_TIMEOUT_MIN_SEC, Math.min(truncated, IDLE_TIMEOUT_MAX_SEC));
}

/** Default idle-output timeout, overridable via `BRAWN_DEFAULT_IDLE_TIMEOUT_SEC` (0 disables). */
export function resolveDefaultIdleTimeoutSec(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.BRAWN_DEFAULT_IDLE_TIMEOUT_SEC;
  if (typeof raw !== "string" || !raw.trim()) {
    return IDLE_TIMEOUT_DEFAULT_SEC;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) {
    return IDLE_TIMEOUT_DEFAULT_SEC;
  }
  const truncated = Math.trunc(parsed);
  if (truncated < 0) {
    return IDLE_TIMEOUT_DEFAULT_SEC;
  }
  if (truncated === 0) {
    return 0;
  }
  return Math.max(IDLE_TIMEOUT_MIN_SEC, Math.min(truncated, IDLE_TIMEOUT_MAX_SEC));
}

export function normalizeIdleTimeout(
  value?: number | null,
  env: Record<string, string | undefined> = process.env,
): number {
  if (value === null || value === undefined) {
    return resolveDefaultIdleTimeoutSec(env);
  }
  const seconds = coerceInt(value, "idle_timeout_sec must be an integer number of seconds.");
  if (seconds < 0) {
    throw new Error("idle_timeout_sec must be 0 or a positive number of seconds.");
  }
  if (seconds === 0) {
    return 0;
  }
  return Math.max(IDLE_TIMEOUT_MIN_SEC, Math.min(seconds, IDLE_TIMEOUT_MAX_SEC));
}

export function idleState(status: string, idleSec: number): string | null {
  if (status !== "running") {
    return null;
  }
  if (idleSec >= IDLE_STATE_STALL_SEC) {
    return "stalled";
  }
  if (idleSec >= IDLE_STATE_WARN_SEC) {
    return "warn";
  }
  return "active";
}

export function vendor(executor?: string | null): string {
  return parserVendor(executor);
}

export function modelProvider(resolvedModel?: string | null): string {
  return parserModelProvider(resolvedModel);
}

/** Snake_case positional wrapper around `orbState`. */
export function _orb_state(
  status: string | null | undefined,
  idle_state?: string | null,
  stage?: string | null,
  phase?: string | null,
  role?: string | null,
  loop_health?: string | null,
): string {
  return orbState(status, {
    idleState: idle_state ?? null,
    stage: stage ?? null,
    phase: phase ?? null,
    role: role ?? null,
    loopHealth: loop_health ?? null,
  });
}

/** Snake_case positional wrapper around `orbStatusText`. */
export function _orb_status_text(
  orb_state: string,
  status?: string | null,
  idle_sec?: number | null,
  stage?: string | null,
  phase?: string | null,
  loop_health?: string | null,
): string {
  return orbStatusText(orb_state, {
    status: status ?? null,
    idleSec: idle_sec ?? null,
    stage: stage ?? null,
    phase: phase ?? null,
    loopHealth: loop_health ?? null,
  });
}
