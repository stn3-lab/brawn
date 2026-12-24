// Cross-platform process identity tokens to guard against OS PID reuse.
//
// `kill(pid, 0)` only proves *some* process holds `pid`, not that it is still
// the detached Brawn worker. Capturing a stable start-time token at spawn lets
// supervision and orphan reconciliation distinguish a live worker from a reused
// PID without ever signaling an unrelated process tree.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";

import { isPidAlive } from "./utils";

export type ProcessIdentityStatus = "match" | "mismatch" | "dead" | "unknown";

export interface ProcessIdentityHooks {
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  readProcStat?: (pid: number) => string | null;
  execToken?: (command: string, args: string[], timeoutMs: number) => string | null;
  bypassCache?: boolean;
}

const POSIX_PS_TIMEOUT_MS = 1_500;
const WIN32_PS_TIMEOUT_MS = 2_500;
const PROCESS_IDENTITY_CACHE_MAX = 256;

interface ProcessIdentityCacheEntry {
  token: string;
  expiresAt: number;
}

const processIdentityCache = new Map<string, ProcessIdentityCacheEntry>();

function processIdentityCacheTtlMs(platform: NodeJS.Platform): number {
  if (platform === "linux") return 0;
  if (platform === "win32") return 10_000;
  return 1_500;
}

function hasCustomCaptureHooks(hooks: ProcessIdentityHooks): boolean {
  return (
    hooks.platform !== undefined ||
    hooks.isAlive !== undefined ||
    hooks.readProcStat !== undefined ||
    hooks.execToken !== undefined
  );
}

/** Clear the in-process process start-token cache. */
export function clearProcessIdentityCache(): void {
  processIdentityCache.clear();
}

function defaultReadProcStat(pid: number): string | null {
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
}

function defaultExecToken(
  command: string,
  args: string[],
  timeoutMs: number,
): string | null {
  try {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: timeoutMs,
      windowsHide: true,
      ...(command === "ps"
        ? { env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }
        : {}),
    });
    if (result.error || result.status !== 0) {
      return null;
    }
    const text = String(result.stdout ?? "").trim();
    return text ? text.replace(/\s+/g, " ") : null;
  } catch {
    return null;
  }
}

/**
 * Extract field 22 (`starttime` in clock ticks since boot) from `/proc/<pid>/stat`.
 * Anchors on the last `)` so comm names containing spaces or parentheses parse safely.
 */
export function parseLinuxProcStatStartTime(statText: string): string | null {
  const closeIdx = statText.lastIndexOf(")");
  if (closeIdx < 0) return null;
  const rest = statText.slice(closeIdx + 1).trim();
  if (!rest) return null;
  const fields = rest.split(/\s+/);
  // Field 3 (`state`) is index 0 after `)`; field 22 (`starttime`) is index 19.
  const startTime = fields[19];
  return startTime && /^\d+$/.test(startTime) ? startTime : null;
}

/** Capture a stable start-time identity token for a currently running PID. */
export function captureProcessStartToken(
  pid: number,
  hooks: ProcessIdentityHooks = {},
): string | null {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  const platform = hooks.platform ?? process.platform;
  const execToken = hooks.execToken ?? defaultExecToken;
  const useCache = hooks.bypassCache !== true && !hasCustomCaptureHooks(hooks);
  const cacheKey = `${platform}:${pid}`;
  const cacheTtlMs = useCache ? processIdentityCacheTtlMs(platform) : 0;
  if (useCache && cacheTtlMs > 0) {
    const cached = processIdentityCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > Date.now()) return cached.token;
      processIdentityCache.delete(cacheKey);
    }
  }

  let token: string | null = null;

  if (platform === "linux") {
    const statText = (hooks.readProcStat ?? defaultReadProcStat)(pid);
    if (statText) {
      const startTicks = parseLinuxProcStatStartTime(statText);
      if (startTicks) token = `linux:${startTicks}`;
    }
    if (token === null) {
      const psOut = execToken("ps", ["-p", String(pid), "-o", "lstart="], POSIX_PS_TIMEOUT_MS);
      token = psOut ? `posix:${psOut}` : null;
    }
  } else if (platform === "win32") {
    const script =
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; ` +
      `if ($p) { try { $p.StartTime.ToUniversalTime().ToString('o') } catch {} }`;
    const out = execToken(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      WIN32_PS_TIMEOUT_MS,
    );
    token = out ? `win32:${out}` : null;
  } else {
    const psOut = execToken("ps", ["-p", String(pid), "-o", "lstart="], POSIX_PS_TIMEOUT_MS);
    token = psOut ? `posix:${psOut}` : null;
  }

  if (useCache && cacheTtlMs > 0 && token !== null) {
    if (processIdentityCache.size >= PROCESS_IDENTITY_CACHE_MAX) {
      const oldestKey = processIdentityCache.keys().next().value;
      if (oldestKey !== undefined) processIdentityCache.delete(oldestKey);
    }
    processIdentityCache.set(cacheKey, { token, expiresAt: Date.now() + cacheTtlMs });
  }
  return token;
}

/**
 * Verify whether `pid` is still the same process captured by `expectedToken`.
 *
 * Returns:
 * - `"dead"` if the OS reports no process with `pid`
 * - `"match"` if `pid` is alive and its start token equals `expectedToken`
 * - `"mismatch"` if `pid` is alive with a different start token (PID reused)
 * - `"unknown"` if `pid` is alive but no token was recorded or inspection failed
 */
export function verifyProcessIdentity(
  pid: number,
  expectedToken: string | null | undefined,
  hooks: ProcessIdentityHooks = {},
): ProcessIdentityStatus {
  const isAlive = hooks.isAlive ?? isPidAlive;
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) {
    return "dead";
  }
  const expected = typeof expectedToken === "string" ? expectedToken.trim() : "";
  if (!expected) {
    return "unknown";
  }
  const current = captureProcessStartToken(pid, hooks);
  if (!current) {
    return isAlive(pid) ? "unknown" : "dead";
  }
  return current === expected ? "match" : "mismatch";
}
