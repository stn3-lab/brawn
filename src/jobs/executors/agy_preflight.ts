// Single-flight authentication pre-flight and spawn stagger for Antigravity CLI (`agy`).
//
// `agy -p` triggers an interactive browser OAuth popup and hangs 60s whenever an
// hourly OAuth token refresh hits a transient TLS handshake timeout against
// `oauth2.googleapis.com/token` or when concurrent `agy` spawns race on refresh.
// Running non-interactive `agy login --status` once per short TTL window—combined
// with a short spawn stagger—absorbs transient hiccups and fails fast without
// ever launching a browser dialog.

import { execFile, type ExecFileException } from "node:child_process";
import * as path from "node:path";

import { resolveSpawnCommand } from "../../shared/utils";

const DEFAULT_PREFLIGHT_TIMEOUT_MS = 15_000;
const DEFAULT_PREFLIGHT_RETRY_DELAY_MS = 1_500;
const DEFAULT_PREFLIGHT_MAX_RETRIES = 1;
export const DEFAULT_PREFLIGHT_CACHE_TTL_MS = 300_000;
export const DEFAULT_SPAWN_STAGGER_MS = 450;
const DETAIL_MAX_CHARS = 80;

const AGY_BIN_NAMES = new Set(["agy", "agy.exe", "agy.cmd"]);

const TRANSIENT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ESOCKETTIMEDOUT",
]);

const TRANSIENT_OUTPUT_RE =
  /eligibility\s+check\s+failed[^\n]*\beof\b|loadcodeassist[^\n]*\beof\b|tls\s+handshake\s+timeout|i\/o\s+timeout|context\s+deadline\s+exceeded|\btimed?\s*out\b|\btimeout\b|connection\s+(?:reset|refused|closed)|no\s+such\s+host|temporary\s+failure\s+in\s+name\s+resolution|network\s+is\s+unreachable|dial\s+tcp|unexpected\s+eof|\beconnreset\b|\betimedout\b|\beai_again\b|\benotfound\b|\b(?:502|503|504)\b|bad\s+gateway|service\s+unavailable|gateway\s+timeout/i;

export const AGY_LOGGED_OUT_RE =
  /\bnot\s+(?:signed|logged)\s+in\b|\bsign\s*in\s+required\b|\blogin\s+required\b|\bunauthenticated\b|\binvalid_grant\b|\brefresh\s+token\s+(?:revoked|expired|invalid)\b|\bno\s+(?:stored|saved|cached|active)?\s*(?:credentials?|tokens?|account|session)\b|\bmissing\s+(?:auth|oauth|refresh)\s+token\b|\brun\s+[`'"]?agy\s+login(?!\s+--status\b)\b/i;

const UNSUPPORTED_STATUS_FLAG_RE =
  /unknown\s+(?:flag|command|option)|unrecognized\s+(?:flag|command|option)/i;

export interface AgyAuthProbeResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export type AgyAuthProbeFn = (
  executable: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
) => Promise<AgyAuthProbeResult>;

export interface AgyPreflightOptions {
  /** Probe timeout per `agy login --status` invocation in ms (default 15_000). */
  timeoutMs?: number;
  /** Retries on transient network/TLS timeout (default 1). */
  maxRetries?: number;
  /** Backoff before retrying a transient error in ms (default 1_500). */
  retryDelayMs?: number;
  /** Positive pre-flight cache TTL in ms (default 300_000 / 5 min). */
  cacheTtlMs?: number;
  /** Minimum gap between consecutive `agy` starts per profile key in ms (default 450). */
  staggerMs?: number;
  /** Bypass test-environment skip guards (intended for unit tests). */
  force?: boolean;
  /** Custom probe implementation (intended for deterministic unit tests). */
  probe?: AgyAuthProbeFn;
  /** Custom clock returning epoch ms (intended for deterministic unit tests). */
  now?: () => number;
  /** Custom async sleep implementation (intended for deterministic unit tests). */
  sleep?: (ms: number) => Promise<void>;
}

export interface AgyPreflightContext {
  cmd: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
}

type AuthProbeVerdict =
  | { kind: "ok" }
  | { kind: "missing_binary" }
  | { kind: "unsupported" }
  | { kind: "logged_out" }
  | { kind: "transient"; detail: string }
  | { kind: "error"; detail: string };

const authCacheValidUntil = new Map<string, number>();
const inFlightProbes = new Map<string, Promise<void>>();
const spawnGates = new Map<string, Promise<void>>();
const lastSpawnAtByKey = new Map<string, number>();
let nextAuthInvalidationSeq = 0;
let globalInvalidationSeq = 0;
const keyInvalidationSeq = new Map<string, number>();

function currentAuthInvalidationSeq(key: string): number {
  return Math.max(globalInvalidationSeq, keyInvalidationSeq.get(key) ?? 0);
}

/** Clear cached auth pre-flight TTLs, in-flight probes, and stagger timestamps. */
export function resetAgyPreflightState(): void {
  globalInvalidationSeq = ++nextAuthInvalidationSeq;
  keyInvalidationSeq.clear();
  authCacheValidUntil.clear();
  inFlightProbes.clear();
  spawnGates.clear();
  lastSpawnAtByKey.clear();
}

/**
 * Invalidate cached `agy login --status` readiness so the next dispatch
 * re-probes immediately (e.g. after a runtime auth timeout or sign-out).
 */
export function invalidateAgyAuthCache(
  executable?: string,
  env?: Record<string, string | undefined>,
): void {
  if (executable && env) {
    const key = preflightCacheKey(executable, env);
    keyInvalidationSeq.set(key, ++nextAuthInvalidationSeq);
    authCacheValidUntil.delete(key);
    inFlightProbes.delete(key);
    return;
  }
  globalInvalidationSeq = ++nextAuthInvalidationSeq;
  authCacheValidUntil.clear();
  inFlightProbes.clear();
}

function parseNonNegMs(raw: string | undefined): number | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

function isAgyBinaryName(executable: string): boolean {
  const baseName = path.basename(executable.replace(/\\/g, "/")).toLowerCase();
  return AGY_BIN_NAMES.has(baseName);
}

function shouldSkipPreflight(
  cmd: string[],
  env: Record<string, string | undefined>,
  options: AgyPreflightOptions,
): boolean {
  if (isTruthyFlag(env.BRAWN_AGY_SKIP_PREFLIGHT)) {
    return true;
  }
  const executable = (cmd[0] ?? "").trim();
  if (!executable || !isAgyBinaryName(executable)) {
    return true;
  }
  if (options.force) {
    return false;
  }
  if (isTruthyFlag(env.BRAWN_TEST_FAKE_CLI) || isTruthyFlag(env.VITEST)) {
    return true;
  }
  if (!options.probe && isTruthyFlag(process.env.VITEST)) {
    return true;
  }
  return false;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function preflightCacheKey(
  executable: string,
  env: Record<string, string | undefined>,
): string {
  const home = env.HOME ?? env.USERPROFILE ?? "";
  const xdg = env.XDG_CONFIG_HOME ?? "";
  return `${executable}\0${home}\0${xdg}`;
}

function conciseDetail(text: string): string {
  const firstLine = text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return "";
  }
  const collapsed = firstLine.replace(/\s+/g, " ");
  if (collapsed.length <= DETAIL_MAX_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, DETAIL_MAX_CHARS - 3)}...`;
}

function classifyAuthProbeResult(result: AgyAuthProbeResult): AuthProbeVerdict {
  if (result.errorCode === "ENOENT") {
    return { kind: "missing_binary" };
  }

  const combined = [result.stderr, result.stdout, result.errorMessage]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n");

  if (result.exitCode === 0) {
    if (AGY_LOGGED_OUT_RE.test(combined)) {
      return { kind: "logged_out" };
    }
    return { kind: "ok" };
  }

  if (
    result.timedOut ||
    (result.errorCode && TRANSIENT_ERROR_CODES.has(result.errorCode)) ||
    TRANSIENT_OUTPUT_RE.test(combined)
  ) {
    const detail = conciseDetail(combined) || (result.timedOut ? "command timed out" : "network timeout");
    return { kind: "transient", detail };
  }

  if (AGY_LOGGED_OUT_RE.test(combined)) {
    return { kind: "logged_out" };
  }

  if (UNSUPPORTED_STATUS_FLAG_RE.test(combined)) {
    return { kind: "unsupported" };
  }

  return {
    kind: "error",
    detail: conciseDetail(combined) || (result.exitCode !== null ? `exit ${result.exitCode}` : "probe error"),
  };
}

function defaultAgyAuthProbe(
  executable: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<AgyAuthProbeResult> {
  return new Promise((resolve) => {
    let invocation: ReturnType<typeof resolveSpawnCommand>;
    try {
      invocation = resolveSpawnCommand(executable, ["login", "--status"], process.platform, env);
    } catch (error) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    execFile(
      invocation.command,
      invocation.args,
      {
        env: env as NodeJS.ProcessEnv,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        encoding: "utf8",
      },
      (error: ExecFileException | null, stdout: string, stderr: string) => {
        if (!error) {
          resolve({
            exitCode: 0,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
          });
          return;
        }
        const rawCode = error.code;
        const exitCode = typeof rawCode === "number" ? rawCode : null;
        const errorCode = typeof rawCode === "string" ? rawCode : null;
        const timedOut =
          Boolean(error.killed) ||
          errorCode === "ETIMEDOUT" ||
          /timed?\s*out/i.test(error.message ?? "");
        resolve({
          exitCode,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          timedOut,
          errorCode,
          errorMessage: error.message ?? null,
        });
      },
    );
  });
}

async function acquireSpawnStagger(
  key: string,
  staggerMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (staggerMs <= 0) {
    return;
  }
  const prev = spawnGates.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  spawnGates.set(key, next);
  await prev;
  try {
    const lastSpawnAt = lastSpawnAtByKey.get(key);
    if (lastSpawnAt !== undefined) {
      const elapsed = now() - lastSpawnAt;
      if (elapsed < staggerMs) {
        await sleep(staggerMs - elapsed);
      }
    }
    lastSpawnAtByKey.set(key, now());
  } finally {
    if (spawnGates.get(key) === next) {
      spawnGates.delete(key);
    }
    release();
  }
}

/**
 * Verify Antigravity CLI auth non-interactively via `agy login --status` using
 * single-flight deduplication, transient timeout retry, and TTL caching.
 */
export async function ensureAgyAuthReady(
  executable: string,
  env: Record<string, string | undefined> = process.env,
  options: AgyPreflightOptions = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const probe = options.probe ?? defaultAgyAuthProbe;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PREFLIGHT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_PREFLIGHT_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_PREFLIGHT_RETRY_DELAY_MS;
  const cacheTtlMs =
    options.cacheTtlMs ??
    parseNonNegMs(env.BRAWN_AGY_PREFLIGHT_CACHE_TTL_MS) ??
    DEFAULT_PREFLIGHT_CACHE_TTL_MS;

  const key = preflightCacheKey(executable, env);
  const validUntil = authCacheValidUntil.get(key);
  if (cacheTtlMs > 0 && validUntil !== undefined && now() < validUntil) {
    return;
  }

  const existing = inFlightProbes.get(key);
  if (existing) {
    return existing;
  }

  const startSeq = currentAuthInvalidationSeq(key);
  const run = (async (): Promise<void> => {
    let lastTransientDetail = "";
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const result = await probe(executable, env, timeoutMs);
      const verdict = classifyAuthProbeResult(result);
      if (verdict.kind === "ok") {
        if (cacheTtlMs > 0 && currentAuthInvalidationSeq(key) === startSeq) {
          authCacheValidUntil.set(key, now() + cacheTtlMs);
        }
        return;
      }
      if (verdict.kind === "missing_binary" || verdict.kind === "unsupported") {
        return;
      }
      if (verdict.kind === "logged_out") {
        authCacheValidUntil.delete(key);
        throw new Error("Antigravity CLI is not signed in. Run `agy login` first.");
      }
      if (verdict.kind === "transient") {
        lastTransientDetail = verdict.detail;
        if (attempt < maxRetries) {
          if (retryDelayMs > 0) {
            await sleep(retryDelayMs);
          }
          continue;
        }
        authCacheValidUntil.delete(key);
        const detailSuffix = lastTransientDetail ? ` (${lastTransientDetail})` : "";
        throw new Error(
          `Antigravity CLI auth pre-flight hit a transient network/TLS timeout${detailSuffix}. ` +
            "Retry shortly or run `agy login --status` (spawn aborted to avoid an interactive OAuth popup).",
        );
      }
      authCacheValidUntil.delete(key);
      const detailSuffix = verdict.detail ? ` (${verdict.detail})` : "";
      throw new Error(
        `Antigravity CLI auth pre-flight failed${detailSuffix}. Run \`agy login --status\` or \`agy login\`.`,
      );
    }
  })();

  inFlightProbes.set(key, run);
  try {
    await run;
  } finally {
    if (inFlightProbes.get(key) === run) {
      inFlightProbes.delete(key);
    }
  }
}

/**
 * Pre-flight and stagger an upcoming `agy` spawn.
 *
 * Skips cleanly when `BRAWN_AGY_SKIP_PREFLIGHT=1`, when `cmd[0]` is a test fake
 * rather than `agy`/`agy.exe`/`agy.cmd`, or under Vitest/fake-CLI runs unless
 * explicitly enabled via `options.force`.
 */
export async function prepareAgySpawn(
  context: AgyPreflightContext,
  options: AgyPreflightOptions = {},
): Promise<void> {
  const env = context.env ?? process.env;
  if (shouldSkipPreflight(context.cmd, env, options)) {
    return;
  }
  const executable = context.cmd[0];
  await ensureAgyAuthReady(executable, env, options);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const staggerMs =
    options.staggerMs ??
    parseNonNegMs(env.BRAWN_AGY_SPAWN_STAGGER_MS) ??
    DEFAULT_SPAWN_STAGGER_MS;
  await acquireSpawnStagger(preflightCacheKey(executable, env), staggerMs, now, sleep);
}
