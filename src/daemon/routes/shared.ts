// Shared HTTP helpers, auth guards, error mapping, and event publishing for Daemon routes.

import * as fs from "node:fs";
import * as path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { ContextMonitor } from "../../cockpit/context_monitor";
import type { JobManager } from "../../jobs/jobs";
import { normalizeConversationId } from "../../shared/conversation_id";
import type { FetchLike } from "../../shared/updater";
import { getHostCapabilities, type HostAdapter } from "../../adapters/types";
import type { NativeLauncher } from "../native_open";
import { syncConversationTitles } from "../sidebar_titles";
import {
  cookieMutationViolation,
  isAuthorizedRequest,
} from "../auth";
import type { DaemonEventBus } from "../websocket";
import type { DaemonEventType, DaemonMetadata, DaemonMode } from "../types";

export const DAEMON_VERSION_FALLBACK = "0.0.0";
export const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;
export const DEFAULT_PROXY_TIMEOUT_MS = 30_000;

export type Dict = Record<string, unknown>;

export interface CockpitStateBuilder {
  (options: Dict): Dict;
}

export interface DaemonUpdaterHooks {
  fetchImpl?: FetchLike;
  pluginRoot?: string;
  currentVersion?: string;
  platform?: NodeJS.Platform;
  homeDir?: string | null;
  configPath?: string | null;
  now?: () => number;
  releaseApiUrl?: string;
}

export interface DaemonServerDeps {
  manager: JobManager;
  monitor: ContextMonitor;
  adapter: HostAdapter;
  mode: DaemonMode;
  token: string;
  sidecarToken?: string | null;
  version?: string;
  dataDir?: string;
  uiDir?: string;
  preloadPath?: string | null;
  handoff?: DaemonMetadata | null;
  eventBus?: DaemonEventBus;
  cockpitStateBuilder?: CockpitStateBuilder;
  onShutdown?: () => void;
  startedAt?: number;
  proxyTimeoutMs?: number;
  /** Open the standalone cockpit at most once per daemon session/conversation. */
  openPanelOnce?: (conversationId: string) => void;
  /** Test seam for `POST /api/tasks/:id/open-native`. */
  nativeOpenLauncher?: NativeLauncher;
  /** Test/embedding seam for update-check, self-upgrade, and Marketplace migration. */
  updater?: DaemonUpdaterHooks;
}

export function daemonOrigin(req: IncomingMessage): string {
  const socketPort = Number(req.socket?.localPort);
  if (Number.isInteger(socketPort) && socketPort > 0) {
    return `http://127.0.0.1:${socketPort}`;
  }
  const host = String(req.headers.host ?? "");
  const match = host.match(/:(\d+)$/);
  return match ? `http://127.0.0.1:${match[1]}` : "";
}

export interface RouteContext {
  deps: DaemonServerDeps;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
}

export const ACTIVE_STATUSES = new Set([
  "running",
  "queued",
  "pending",
  "starting",
  "in_progress",
]);

export const MIME_TYPES: Record<string, string> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export const TASK_DOMAIN_ERROR_PATTERNS: readonly RegExp[] = [
  // Missing / unavailable / disabled local agents or executors
  /^Cannot start\b.*?(?:executor|local agents?|CLI|was not found)/i,
  /^Executor '[^']+'(?:\s+\([^)]+\))?\s+is disabled in Brawn Settings\b/i,
  /^Cannot resume job\b.*?\bis disabled in Brawn Settings\b/i,
  /^(?:Invalid|Unsupported) (?:default )?executor\b/i,
  // Task input / cwd / limit / worktree validation
  /^Unknown agent profile\b/i,
  /^Invalid (?:role|phase|mode)\b/i,
  /^cwd (?:must be|does not exist)\b/i,
  /^Refusing to run executor directly in protected root directory:/i,
  /^(?:timeout_sec|idle_timeout_sec|max_consecutive_errors|max_turns|allowed_paths) must be\b/i,
  /^(?:Cannot create (?:a Git )?worktree|git worktree add failed:)/i,
  // Resume preconditions
  /^Job\b.*?\b(?:is still running|has no recorded session_id)\b/i,
  /^Job working directory no longer exists:/i,
];

function isSystemOrProgrammingError(error: Error): boolean {
  if (
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError ||
    error instanceof RangeError ||
    error instanceof URIError ||
    error instanceof EvalError
  ) {
    return true;
  }
  const errno = error as NodeJS.ErrnoException;
  return typeof errno.code === "string" || typeof errno.syscall === "string";
}

export function rethrowTaskDomainError(error: unknown): never {
  if (error instanceof HttpError) throw error;
  if (error instanceof Error && !isSystemOrProgrammingError(error)) {
    const message = error.message.trim();
    if (message && TASK_DOMAIN_ERROR_PATTERNS.some((pattern) => pattern.test(message))) {
      throw new HttpError(400, message);
    }
  }
  throw error;
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Validate an incoming conversation id before it reaches job/wake state. */
export function conversationIdFrom(value: unknown): string | null {
  return normalizeConversationId(asString(value));
}

/** Clamp a user-supplied integer option to its supported range. */
export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  return Math.min(max, Math.max(min, Math.trunc(numberFrom(value, fallback))));
}

export function isRecord(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nowSeconds(deps: DaemonServerDeps): number {
  const value = deps.manager.now?.();
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : Date.now() / 1000;
}

/** Reconcile one job record against live process/log evidence. */
export function reconciledMeta(manager: JobManager, meta: Dict): Dict {
  try {
    const reconcile = (manager as unknown as {
      reconcileLiveness?: (record: Dict) => Dict;
    }).reconcileLiveness;
    const result = reconcile?.call(manager, meta);
    return isRecord(result) ? result : meta;
  } catch {
    return meta;
  }
}

/** Active jobs after stale/orphaned records are reconciled. */
export function reconciledActiveJobs(manager: JobManager): Dict[] {
  try {
    return manager
      .loadAllMetas()
      .map((meta) => reconciledMeta(manager, meta))
      .filter((meta) =>
        ACTIVE_STATUSES.has(String(meta.status ?? "").trim().toLowerCase()),
      );
  } catch {
    return [];
  }
}

export function activeJobCount(manager: JobManager): number {
  return reconciledActiveJobs(manager).length;
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  if (res.headersSent) return;
  const body = `${JSON.stringify(payload)}\n`;
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

export function sendText(
  res: ServerResponse,
  status: number,
  body: string,
  contentType = "text/plain; charset=utf-8",
): void {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

/** Read and parse a bounded JSON request body. */
export async function readJsonBody(
  req: IncomingMessage,
  limit = DEFAULT_BODY_LIMIT_BYTES,
): Promise<Dict> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > limit) {
      throw new HttpError(413, "request body is too large");
    }
    chunks.push(buffer);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "request body is not valid JSON");
  }
  if (!isRecord(parsed)) {
    throw new HttpError(400, "request body must be a JSON object");
  }
  return parsed;
}

export function publish(
  deps: DaemonServerDeps,
  type: DaemonEventType,
  data: unknown,
  conversationId?: string | null,
  projectRoot?: string | null,
): void {
  deps.eventBus?.publish({
    type,
    data,
    conversation_id: conversationId ?? undefined,
    project_root: projectRoot ?? undefined,
  });
}

export function publishTask(deps: DaemonServerDeps, data: Dict): void {
  publish(
    deps,
    "task",
    data,
    asString(data.origin_conversation_id) || asString(data.conversation_id) || null,
    asString(data.project_root) || null,
  );
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Recompute one conversation's sidebar badge immediately after a mutation. */
export function resyncSidebarTitle(
  deps: DaemonServerDeps,
  conversationId?: string | null,
): void {
  if (!getHostCapabilities(deps.adapter).supportsSidebarTitle) return;
  const id = asString(conversationId);
  void syncConversationTitles(deps.manager, deps.adapter, {
    conversationIds: id ? [id] : [],
    gapMs: 0,
    flush: true,
  }).catch(() => undefined);
}

/**
 * Reject a mutation that explicitly claims another conversation's task.
 *
 * Body conversation ids are authoritative only when supplied by the caller
 * (MCP's PreToolUse hook); omission keeps side-panel workspace actions working.
 */
export function assertMutationScope(meta: Dict, body: Dict): string | null {
  const requestedConversation = conversationIdFrom(
    body.conversation_id ?? body.origin_conversation_id,
  );
  const targetConversation = asString(meta.origin_conversation_id);
  if (
    requestedConversation &&
    targetConversation &&
    requestedConversation !== targetConversation
  ) {
    throw new HttpError(403, "task belongs to a different conversation");
  }
  const requestedProject = asString(body.project_root ?? body.projectRoot);
  const targetProject = asString(meta.project_root);
  if (
    requestedProject &&
    targetProject &&
    path.resolve(requestedProject) !== path.resolve(targetProject)
  ) {
    throw new HttpError(403, "task belongs to a different project");
  }
  return requestedConversation;
}

export function findTask(manager: JobManager, jobId: string): Dict | null {
  try {
    const metas = manager.loadAllMetas();
    return metas.find((meta) => meta.job_id === jobId) ?? null;
  } catch {
    return null;
  }
}

export function boundedReason(value: unknown): string | null {
  const raw = asString(value);
  if (!raw) return null;
  if (raw.length > 500) {
    throw new HttpError(400, "reason must be at most 500 characters");
  }
  return raw;
}

export function taskDetails(
  manager: JobManager,
  jobId: string,
  options: Dict,
): Dict {
  return manager.getTaskDetails(jobId, {
    includeDiff: options.include_diff === true || options.includeDiff === true,
    includeLogs: options.include_logs === true || options.includeLogs === true,
    diffMaxLines: clampInt(options.diff_max_lines ?? options.diffMaxLines, 1, 2000, 250),
    logTailLines: clampInt(options.log_tail_lines ?? options.logTailLines, 0, 500, 80),
  });
}

export function numberFrom(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Preserve an explicit 0 while treating an omitted limit as null. */
export function optionalInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return null;
}

/** Hook guards emit Unix seconds; browser/host payloads may emit milliseconds. */
export function normalizeHookTimestamp(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed < 1e12 ? parsed * 1000 : parsed;
}

export function taskRoute(pathname: string): { jobId: string; action: string | null } | null {
  const match = /^\/api\/tasks\/([^/]+)(?:\/([a-z-]+))?\/?$/.exec(pathname);
  if (!match) return null;
  let jobId: string;
  try {
    jobId = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  return { jobId, action: match[2] ?? null };
}

export function requireMethod(ctx: RouteContext, method: string): void {
  if (ctx.req.method !== method) {
    throw new HttpError(405, `method ${ctx.req.method ?? "?"} not allowed`);
  }
}

export function requireAuthorized(ctx: RouteContext): void {
  const auth = {
    token: ctx.deps.token,
    sidecarToken: ctx.deps.sidecarToken,
  };
  if (!isAuthorizedRequest(ctx.req, ctx.url, auth)) {
    ctx.res.setHeader("WWW-Authenticate", 'Bearer realm="brawn"');
    throw new HttpError(401, "unauthorized");
  }
  const violation = cookieMutationViolation(ctx.req, auth);
  if (violation) throw new HttpError(violation.status, violation.error);
}

export function inputRecord(value: unknown): Dict {
  return isRecord(value) ? value : {};
}

