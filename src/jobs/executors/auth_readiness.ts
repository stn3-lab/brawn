// Anti-false-positive authentication readiness checks for non-dsh executors
// (`codex`, `claude`, `agy`).
//
// Invariants:
// - Never touch `dsh` readiness (owned exclusively by `inspectDshReadiness`).
// - Zero false positives: custom providers/gateways (e.g. Codex `magpie`),
//   explicit API-key/base-URL env vars, `apiKeyHelper`, timeouts, and transient
//   TLS/network errors ALWAYS fail open as `ready`.
// - Mark `auth_expired` ONLY on explicit logged-out output or passive runtime
//   `auth_required` job failures.
// - Never spawn real CLI auth probes under Vitest / `BRAWN_TEST_FAKE_CLI`
//   unless a test injects `probe` or passes `forceProbe: true`.

import { execFile, type ExecFileException } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

import { executableEnvValue } from "../../shared/executable";
import type { ExecutorName } from "../../shared/settings";
import { expandHomePath, isRecord, readBoundedFile, resolveSpawnCommand } from "../../shared/utils";
import type { ExecutorReadiness, ExecutorReadinessReason } from "../capability_types";
import { isNetworkFailureText } from "../text";
import { AGY_LOGGED_OUT_RE, invalidateAgyAuthCache } from "./agy_preflight";
import { inspectCodexConfigAuth } from "./codex_config";

export type AuthProbedExecutor = Exclude<ExecutorName, "dsh">;

export interface AuthReadinessResult {
  status: ExecutorReadiness;
  reason: ExecutorReadinessReason | null;
}

export interface AuthProbeOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  errorCode?: string | null;
}

export type AuthProbeRunner = (
  binPath: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
) => Promise<AuthProbeOutput>;

export interface InspectAuthReadinessOptions {
  binPath: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  forceRefresh?: boolean;
  forceProbe?: boolean;
  now?: () => number;
  ttlMs?: number;
  probe?: AuthProbeRunner;
}

export const DEFAULT_AUTH_READINESS_TTL_MS = 5 * 60_000;
const CODEX_AUTH_TIMEOUT_MS = 3_000;
const CLAUDE_AUTH_TIMEOUT_MS = 3_000;
const AGY_AUTH_TIMEOUT_MS = 5_000;
const CLAUDE_SETTINGS_MAX_BYTES = 128 * 1024;

const CODEX_LOGGED_OUT_RE =
  /\bnot\s+(?:logged|signed)\s+in\b|\blogin\s+required\b|\bunauthenticated\b|\bno\s+(?:stored|saved|cached|active)?\s*(?:credentials?|login|tokens?|session)\b|\brun\s+[`'"]?codex\s+login\b/i;

const AUTH_PROBED_EXECUTORS = new Set<string>(["codex", "claude", "agy"]);

interface AuthCacheEntry {
  at: number;
  value: AuthReadinessResult;
  executor: AuthProbedExecutor;
}

const authReadinessCache = new Map<string, AuthCacheEntry>();
const inFlightAuthProbes = new Map<string, Promise<AuthReadinessResult>>();
const passiveAuthExpired = new Set<AuthProbedExecutor>();
let nextInvalidationSeq = 0;
let globalInvalidationSeq = 0;
const executorInvalidationSeq = new Map<AuthProbedExecutor, number>();

function currentInvalidationSeq(executor: AuthProbedExecutor): number {
  return Math.max(globalInvalidationSeq, executorInvalidationSeq.get(executor) ?? 0);
}

function isAuthProbedExecutor(name: string | null | undefined): name is AuthProbedExecutor {
  return typeof name === "string" && AUTH_PROBED_EXECUTORS.has(name.trim().toLowerCase());
}

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

function shouldSkipRealAuthProbe(
  env: Record<string, string | undefined>,
  options: InspectAuthReadinessOptions,
): boolean {
  if (options.probe || options.forceProbe) return false;
  if (isTruthyFlag(env.BRAWN_TEST_FAKE_CLI) || isTruthyFlag(env.VITEST)) return true;
  if (isTruthyFlag(process.env.VITEST)) return true;
  return false;
}

function defaultAuthProbe(
  binPath: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<AuthProbeOutput> {
  return new Promise((resolve) => {
    let invocation: ReturnType<typeof resolveSpawnCommand>;
    try {
      invocation = resolveSpawnCommand(binPath, args, process.platform, env);
    } catch {
      resolve({ exitCode: null, stdout: "", stderr: "", errorCode: "SPAWN_ERROR" });
      return;
    }

    execFile(
      invocation.command,
      invocation.args,
      {
        env: env as NodeJS.ProcessEnv,
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        windowsHide: true,
        encoding: "utf8",
      },
      (error: ExecFileException | null, stdout: string, stderr: string) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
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
        });
      },
    );
  });
}

function nonEmptyEnv(env: Record<string, string | undefined>, key: string): boolean {
  return executableEnvValue(env, key).trim().length > 0;
}

function claudeSettingsPath(
  env: Record<string, string | undefined>,
  homeDir: string,
): string {
  const configured = executableEnvValue(env, "CLAUDE_CONFIG_DIR").trim();
  const baseDir = configured ? expandHomePath(configured, homeDir) : path.join(homeDir, ".claude");
  return path.join(baseDir, "settings.json");
}

function hasClaudeSettingsApiAuth(
  env: Record<string, string | undefined>,
  homeDir: string,
): boolean {
  const raw = readBoundedFile(claudeSettingsPath(env, homeDir), CLAUDE_SETTINGS_MAX_BYTES);
  if (!raw) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  if (typeof parsed.apiKeyHelper === "string" && parsed.apiKeyHelper.trim().length > 0) {
    return true;
  }
  if (isRecord(parsed.env)) {
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
      const value = parsed.env[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return true;
      }
    }
  }
  return false;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    // Some CLI builds print a warning line before the JSON payload.
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
        return isRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function cacheKeyFor(
  executor: AuthProbedExecutor,
  binPath: string,
  env: Record<string, string | undefined>,
  homeDir: string,
): string {
  const extra =
    executor === "codex"
      ? [
          executableEnvValue(env, "CODEX_HOME"),
          nonEmptyEnv(env, "OPENAI_API_KEY") ? "1" : "0",
          nonEmptyEnv(env, "OPENAI_BASE_URL") ? "1" : "0",
        ].join("\0")
      : executor === "claude"
        ? [
            executableEnvValue(env, "CLAUDE_CONFIG_DIR"),
            nonEmptyEnv(env, "ANTHROPIC_API_KEY") ? "1" : "0",
            nonEmptyEnv(env, "ANTHROPIC_AUTH_TOKEN") ? "1" : "0",
            nonEmptyEnv(env, "ANTHROPIC_BASE_URL") ? "1" : "0",
          ].join("\0")
        : executableEnvValue(env, "XDG_CONFIG_HOME");
  return `${executor}\0${binPath}\0${homeDir}\0${extra}`;
}

/** Passively mark an executor as `auth_expired` after a runtime `auth_required` failure. */
export function markExecutorAuthExpired(executor: string | null | undefined): void {
  if (!isAuthProbedExecutor(executor)) return;
  const normalized = executor.trim().toLowerCase() as AuthProbedExecutor;
  passiveAuthExpired.add(normalized);
  executorInvalidationSeq.set(normalized, ++nextInvalidationSeq);
  for (const [key, entry] of authReadinessCache.entries()) {
    if (entry.executor === normalized) authReadinessCache.delete(key);
  }
  for (const key of [...inFlightAuthProbes.keys()]) {
    if (key.startsWith(`${normalized}\0`)) inFlightAuthProbes.delete(key);
  }
  if (normalized === "agy") {
    invalidateAgyAuthCache();
  }
}

/** True when runtime `auth_required` failures currently flag this executor as expired. */
export function isExecutorAuthMarkedExpired(executor: string | null | undefined): boolean {
  if (!isAuthProbedExecutor(executor)) return false;
  return passiveAuthExpired.has(executor.trim().toLowerCase() as AuthProbedExecutor);
}

/**
 * Clear passive `auth_expired` marking and cached auth readiness probes for one
 * executor (or all non-dsh executors when omitted).
 */
export function invalidateExecutorAuthReadiness(executor?: string | null): void {
  if (executor !== undefined && executor !== null && String(executor).trim() !== "") {
    const normalized = String(executor).trim().toLowerCase();
    if (!isAuthProbedExecutor(normalized)) return;
    passiveAuthExpired.delete(normalized);
    executorInvalidationSeq.set(normalized, ++nextInvalidationSeq);
    for (const [key, entry] of authReadinessCache.entries()) {
      if (entry.executor === normalized) authReadinessCache.delete(key);
    }
    for (const key of [...inFlightAuthProbes.keys()]) {
      if (key.startsWith(`${normalized}\0`)) inFlightAuthProbes.delete(key);
    }
    if (normalized === "agy") {
      invalidateAgyAuthCache();
    }
    return;
  }
  passiveAuthExpired.clear();
  globalInvalidationSeq = ++nextInvalidationSeq;
  executorInvalidationSeq.clear();
  authReadinessCache.clear();
  inFlightAuthProbes.clear();
  invalidateAgyAuthCache();
}

async function runExecutorAuthProbe(
  executor: AuthProbedExecutor,
  options: InspectAuthReadinessOptions,
  env: Record<string, string | undefined>,
  homeDir: string,
): Promise<AuthReadinessResult> {
  const probe = options.probe ?? defaultAuthProbe;

  if (executor === "codex") {
    if (nonEmptyEnv(env, "OPENAI_API_KEY") || nonEmptyEnv(env, "OPENAI_BASE_URL")) {
      return { status: "ready", reason: null };
    }
    const codexEnv = env.HOME ? env : { ...env, HOME: homeDir };
    const configAuth = inspectCodexConfigAuth(codexEnv);
    if (configAuth?.usesCustomProvider) {
      return { status: "ready", reason: null };
    }
    if (shouldSkipRealAuthProbe(env, options)) {
      return { status: "ready", reason: null };
    }
    const result = await probe(options.binPath, ["login", "status"], env, CODEX_AUTH_TIMEOUT_MS);
    if (result.timedOut || result.errorCode) {
      return { status: "ready", reason: null };
    }
    const combined = `${result.stdout}\n${result.stderr}`.trim();
    if (!combined || isNetworkFailureText(combined)) {
      return { status: "ready", reason: null };
    }
    if (CODEX_LOGGED_OUT_RE.test(combined)) {
      return { status: "needs_setup", reason: "auth_expired" };
    }
    return { status: "ready", reason: null };
  }

  if (executor === "claude") {
    if (
      nonEmptyEnv(env, "ANTHROPIC_API_KEY") ||
      nonEmptyEnv(env, "ANTHROPIC_AUTH_TOKEN") ||
      nonEmptyEnv(env, "ANTHROPIC_BASE_URL") ||
      hasClaudeSettingsApiAuth(env, homeDir)
    ) {
      return { status: "ready", reason: null };
    }
    if (shouldSkipRealAuthProbe(env, options)) {
      return { status: "ready", reason: null };
    }
    const result = await probe(options.binPath, ["auth", "status"], env, CLAUDE_AUTH_TIMEOUT_MS);
    if (result.timedOut || result.errorCode) {
      return { status: "ready", reason: null };
    }
    const parsed = parseJsonObject(result.stdout);
    if (!parsed) {
      return { status: "ready", reason: null };
    }
    const apiKeySource =
      typeof parsed.apiKeySource === "string" ? parsed.apiKeySource.trim().toLowerCase() : "";
    const hasApiKeySource = apiKeySource.length > 0 && apiKeySource !== "none";
    if (parsed.loggedIn === false && !hasApiKeySource) {
      return { status: "needs_setup", reason: "auth_expired" };
    }
    return { status: "ready", reason: null };
  }

  // `agy`
  if (shouldSkipRealAuthProbe(env, options)) {
    return { status: "ready", reason: null };
  }
  const result = await probe(options.binPath, ["login", "--status"], env, AGY_AUTH_TIMEOUT_MS);
  if (result.timedOut || result.errorCode) {
    return { status: "ready", reason: null };
  }
  const combined = `${result.stderr}\n${result.stdout}`.trim();
  if (!combined || isNetworkFailureText(combined)) {
    return { status: "ready", reason: null };
  }
  if (AGY_LOGGED_OUT_RE.test(combined)) {
    return { status: "needs_setup", reason: "auth_expired" };
  }
  return { status: "ready", reason: null };
}

/**
 * Inspect authentication readiness for `codex`, `claude`, or `agy` with
 * anti-false-positive short-circuits, 5m TTL cache, and single-flight dedup.
 */
export async function inspectExecutorAuthReadiness(
  executor: AuthProbedExecutor,
  options: InspectAuthReadinessOptions,
): Promise<AuthReadinessResult> {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const homeDir = options.homeDir ?? (executableEnvValue(env, "HOME", "USERPROFILE") || os.homedir());
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_AUTH_READINESS_TTL_MS;
  const forceRefresh = options.forceRefresh === true;

  if (!forceRefresh && passiveAuthExpired.has(executor)) {
    return { status: "needs_setup", reason: "auth_expired" };
  }

  const key = cacheKeyFor(executor, options.binPath, env, homeDir);
  if (!forceRefresh && ttlMs > 0) {
    const cached = authReadinessCache.get(key);
    if (cached) {
      const age = now() - cached.at;
      if (age >= 0 && age < ttlMs) {
        return { ...cached.value };
      }
    }
  }

  if (!forceRefresh) {
    const pending = inFlightAuthProbes.get(key);
    if (pending) {
      return { ...(await pending) };
    }
  }

  const startSeq = currentInvalidationSeq(executor);
  const task = (async (): Promise<AuthReadinessResult> => {
    const verdict = await runExecutorAuthProbe(executor, options, env, homeDir);
    if (currentInvalidationSeq(executor) === startSeq) {
      if (verdict.status === "ready") {
        passiveAuthExpired.delete(executor);
      }
      if (ttlMs > 0) {
        authReadinessCache.set(key, { at: now(), value: verdict, executor });
      }
    }
    return verdict;
  })();

  inFlightAuthProbes.set(key, task);
  try {
    return { ...(await task) };
  } finally {
    if (inFlightAuthProbes.get(key) === task) {
      inFlightAuthProbes.delete(key);
    }
  }
}
