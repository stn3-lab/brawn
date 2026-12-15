// HTTP routes for the local Daemon: REST, WebSocket upgrades, static UI, and Sidecar API.

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import { buildCockpitState } from "../cockpit/cockpit_bridge";
import type { ContextMonitor } from "../cockpit/context_monitor";
import type { JobManager } from "../jobs/jobs";
import { probeEnvironmentCapabilitiesAsync } from "../jobs/capabilities";
import { ALL_PROJECTS_ROOT } from "../jobs/types";
import { isTerminalFailureStatus } from "../jobs/resolution";
import { normalizeConversationId } from "../shared/conversation_id";
import {
  EXECUTOR_NAMES,
  resetUnifiedSettings,
  type ExecutorName,
} from "../shared/settings";
import { readPanelPillState } from "../shared/panel_pill";
import {
  dismissLegacyGeminironNotice,
  markOnboardingCompleted,
} from "../shared/onboarding";
import {
  pauseAllActiveOrchestrationSessions,
  readSessionOrchestrationState,
  setSessionOrchestrationMode,
} from "../shared/session_orchestration";
import { PLUGIN_ROOT, SERVER_VERSION } from "../shared/constants";
import {
  checkForUpdate,
  dismissUpdateVersion,
  getUpdateSnapshot,
  performSelfUpgrade,
  prepareMarketplaceMigration,
  readUpdateCache,
  type FetchLike,
} from "../shared/updater";
import { dismissAttention } from "../wake/attention";
import {
  confirmPendingCompletions,
  holdPendingCompletions,
  listPendingCompletions,
  patchPendingCompletions,
  pendingCompletionSummary,
} from "../wake/pending_completions";
import { statusText } from "../jobs/status";
import { reportPendingCompletions } from "../wake/notifier";
import type { HostAdapter, HostHookEvent } from "../adapters/types";
import {
  NativeOpenError,
  openTaskNative,
  type NativeLauncher,
  type NativeOpenMode,
} from "./native_open";
import { syncConversationTitles } from "./sidebar_titles";
import {
  cookieMutationViolation,
  handleBrowserSessionBootstrap,
  isAuthorizedRequest,
  isLoopbackAddress,
  presentedDaemonToken,
  presentedSidecarToken,
  sessionCookie,
  constantTimeTokenEqual,
} from "./auth";

import type { DaemonEventBus } from "./websocket";
import type {
  DaemonEventType,
  DaemonMetadata,
  DaemonMode,
} from "./types";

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

function daemonOrigin(req: IncomingMessage): string {
  const socketPort = Number(req.socket?.localPort);
  if (Number.isInteger(socketPort) && socketPort > 0) {
    return `http://127.0.0.1:${socketPort}`;
  }
  const host = String(req.headers.host ?? "");
  const match = host.match(/:(\d+)$/);
  return match ? `http://127.0.0.1:${match[1]}` : "";
}

interface RouteContext {
  deps: DaemonServerDeps;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
}

const ACTIVE_STATUSES = new Set([
  "running",
  "queued",
  "pending",
  "starting",
  "in_progress",
]);

const MIME_TYPES: Record<string, string> = {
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

const TASK_DOMAIN_ERROR_PATTERNS: readonly RegExp[] = [
  // Missing / unavailable / disabled local agents or executors
  /^Cannot start\b.*?(?:executor|local agents?|CLI|was not found)/i,
  /^Executor '[^']+'(?:\s+\([^)]+\))?\s+is disabled in Brawn Settings\b/i,
  /^Cannot resume job\b.*?\bis disabled in Brawn Settings\b/i,
  /^(?:Invalid|Unsupported) (?:default )?executor\b/i,
  // Task input / cwd / limit / worktree validation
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

function rethrowTaskDomainError(error: unknown): never {
  if (error instanceof HttpError) throw error;
  if (error instanceof Error && !isSystemOrProgrammingError(error)) {
    const message = error.message.trim();
    if (message && TASK_DOMAIN_ERROR_PATTERNS.some((pattern) => pattern.test(message))) {
      throw new HttpError(400, message);
    }
  }
  throw error;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Validate an incoming conversation id before it reaches job/wake state. */
function conversationIdFrom(value: unknown): string | null {
  return normalizeConversationId(asString(value));
}

/** Clamp a user-supplied integer option to its supported range. */
function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  return Math.min(max, Math.max(min, Math.trunc(numberFrom(value, fallback))));
}

function isRecord(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nowSeconds(deps: DaemonServerDeps): number {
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

function sendText(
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

function publish(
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

function publishTask(deps: DaemonServerDeps, data: Dict): void {
  publish(
    deps,
    "task",
    data,
    asString(data.origin_conversation_id) || asString(data.conversation_id) || null,
    asString(data.project_root) || null,
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Recompute one conversation's sidebar badge immediately after a mutation. */
function resyncSidebarTitle(
  deps: DaemonServerDeps,
  conversationId?: string | null,
): void {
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
function assertMutationScope(meta: Dict, body: Dict): string | null {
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

function findTask(manager: JobManager, jobId: string): Dict | null {
  try {
    const metas = manager.loadAllMetas();
    return metas.find((meta) => meta.job_id === jobId) ?? null;
  } catch {
    return null;
  }
}

function boundedReason(value: unknown): string | null {
  const raw = asString(value);
  if (!raw) return null;
  if (raw.length > 500) {
    throw new HttpError(400, "reason must be at most 500 characters");
  }
  return raw;
}

function taskDetails(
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

function numberFrom(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Preserve an explicit 0 while treating an omitted limit as null. */
function optionalInt(value: unknown): number | null {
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

function taskRoute(pathname: string): { jobId: string; action: string | null } | null {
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

function requireMethod(ctx: RouteContext, method: string): void {
  if (ctx.req.method !== method) {
    throw new HttpError(405, `method ${ctx.req.method ?? "?"} not allowed`);
  }
}

function requireAuthorized(ctx: RouteContext): void {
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

function inputRecord(value: unknown): Dict {
  return isRecord(value) ? value : {};
}

async function handleSidecarRoute(ctx: RouteContext, pathname: string): Promise<boolean> {
  if (!pathname.startsWith("/_sidecar/")) return false;
  requireMethod(ctx, "POST");
  const body = await readJsonBody(ctx.req);
  const { adapter } = ctx.deps;

  if (pathname === "/_sidecar/send-message") {
    const conversationId = conversationIdFrom(body.conversationId ?? body.conversation_id) ?? "";
    const message = String(body.message ?? "");
    const result = await adapter.sendWakeMessage({
      conversationId,
      message,
      title: asString(body.title) || undefined,
      projectId: asString(body.projectId ?? body.project_id) || undefined,
    });
    if (!result.ok) {
      sendJson(ctx.res, 500, { error: result.error ?? "delivery failed" });
      return true;
    }
    sendJson(ctx.res, 200, { ok: true, via: result.via });
    return true;
  }

  if (pathname === "/_sidecar/new-conversation") {
    if (!adapter.startConversation) {
      throw new HttpError(501, "host adapter does not support new conversations");
    }
    const result = await adapter.startConversation({
      message: String(body.message ?? ""),
      model: asString(body.model) || undefined,
      title: asString(body.title) || undefined,
      projectId: asString(body.projectId ?? body.project_id) || undefined,
    });
    sendJson(ctx.res, 200, { ...result, ok: true });
    return true;
  }

  if (pathname === "/_sidecar/get-conversation-metadata") {
    if (!adapter.getConversationMetadata) {
      throw new HttpError(501, "host adapter does not support conversation metadata");
    }
    const metadata = await adapter.getConversationMetadata(
      conversationIdFrom(body.conversationId ?? body.conversation_id) ?? "",
    );
    sendJson(ctx.res, 200, metadata ?? {});
    return true;
  }

  throw new HttpError(404, "not found");
}

function uiDirectory(deps: DaemonServerDeps): string {
  return deps.uiDir ?? path.join(PLUGIN_ROOT, "dist", "ui");
}

function serveStaticUi(ctx: RouteContext, pathname: string): boolean {
  if (ctx.req.method !== "GET" && ctx.req.method !== "HEAD") return false;
  const root = path.resolve(uiDirectory(ctx.deps));
  const relative = pathname === "/" ? "side-panel.html" : pathname.replace(/^\/+/, "");
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    throw new HttpError(400, "malformed asset path");
  }
  const target = path.resolve(root, decoded);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new HttpError(403, "asset path escapes the UI directory");
  }
  let contents: Buffer;
  try {
    contents = fs.readFileSync(target);
  } catch {
    if (pathname === "/") {
      sendText(
        ctx.res,
        503,
        "Brawn UI bundle is not built yet. Run `npm run build:ui` and restart the Daemon.\n",
        "text/plain; charset=utf-8",
      );
      return true;
    }
    throw new HttpError(404, "not found");
  }
  ctx.res.statusCode = 200;
  ctx.res.setHeader(
    "Content-Type",
    MIME_TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream",
  );
  ctx.res.setHeader("Cache-Control", pathname === "/" ? "no-store" : "public, max-age=60");
  ctx.res.end(ctx.req.method === "HEAD" ? undefined : contents);
  return true;
}

function preloadFile(deps: DaemonServerDeps): string {
  const configured =
    deps.preloadPath ??
    process.env.BRAWN_PRELOAD_PATH ??
    process.env.ANTIGRAVITY_PRELOAD_PATH;
  if (configured) return configured;
  return path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "lib",
    "node_modules",
    "sidecar_sdk",
    "preload.js",
  );
}

function servePreload(ctx: RouteContext): void {
  if (ctx.req.method !== "GET" && ctx.req.method !== "HEAD") {
    throw new HttpError(405, "method not allowed");
  }
  ctx.res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  ctx.res.setHeader("Cache-Control", "no-store");
  if (ctx.deps.mode === "sidecar") {
    try {
      const body = fs.readFileSync(preloadFile(ctx.deps));
      ctx.res.statusCode = 200;
      ctx.res.end(ctx.req.method === "HEAD" ? undefined : body);
      return;
    } catch {
      throw new HttpError(404, "Antigravity sidecar preload.js is unavailable");
    }
  }
  ctx.res.statusCode = 200;
  const shim =
    'window.__BRAWN_DAEMON__ = { mode: "standalone" };\n';
  ctx.res.end(ctx.req.method === "HEAD" ? undefined : shim);
}

/** Effective auto-panel toggle; a settings read failure keeps the default on. */
function autoOpenPanelEnabled(deps: DaemonServerDeps): boolean {
  try {
    return deps.manager.getSettings().auto_open_panel !== false;
  } catch {
    return true;
  }
}

/** Sidecar pill state echoed on a dispatch response; null for other modes. */
function panelPillMetadata(deps: DaemonServerDeps, conversationId: string): Dict | null {
  if (deps.mode !== "sidecar") return null;
  try {
    return {
      mode: "sidecar",
      ...readPanelPillState(conversationId, deps.manager.stateDir),
    };
  } catch {
    return { mode: "sidecar", pending: false, shown: false };
  }
}

function healthPayload(deps: DaemonServerDeps): Dict {
  return {
    ok: true,
    pid: process.pid,
    version: deps.version ?? DAEMON_VERSION_FALLBACK,
    mode: deps.mode,
    host_adapter: deps.adapter.name,
    uptime_ms: Math.max(0, Date.now() - (deps.startedAt ?? Date.now())),
    active_jobs: activeJobCount(deps.manager),
  };
}

async function handleTasks(ctx: RouteContext, task: { jobId: string; action: string | null }): Promise<void> {
  const { deps, req, res, url } = ctx;
  const { manager } = deps;
  const meta = findTask(manager, task.jobId);
  if (meta === null) throw new HttpError(404, "task not found");
  if (req.method === "GET" && task.action === null) {
    sendJson(res, 200, { ok: true, task: meta });
    return;
  }
  if (req.method === "GET" && task.action === "details") {
    const details = taskDetails(manager, task.jobId, {
      include_diff: url.searchParams.get("include_diff") === "true",
      include_logs: url.searchParams.get("include_logs") === "true",
      diff_max_lines: url.searchParams.get("diff_max_lines") ?? undefined,
      log_tail_lines: url.searchParams.get("log_tail_lines") ?? undefined,
    });
    sendJson(res, 200, { ok: true, details });
    return;
  }
  if (req.method !== "POST") {
    throw new HttpError(405, "method not allowed");
  }
  const body = await readJsonBody(req);

  if (task.action === "resume") {
    const prompt = String(body.prompt ?? "");
    if (!prompt.trim()) throw new HttpError(400, "prompt is required");
    const requestedConversation = assertMutationScope(meta, body);
    const parentConversation = asString(meta.origin_conversation_id) || null;
    let result: Dict;
    try {
      result = manager.resumeTask({
        jobId: task.jobId,
        prompt,
        timeoutSec: numberFrom(body.timeout_sec ?? body.timeoutSec, 14400),
        taskTitle: asString(body.task_title ?? body.taskTitle) || null,
        batchId: asString(body.batch_id ?? body.batchId) || null,
        phase: asString(body.phase) || null,
        idleTimeoutSec:
          body.idle_timeout_sec === undefined && body.idleTimeoutSec === undefined
            ? null
            : numberFrom(body.idle_timeout_sec ?? body.idleTimeoutSec, 0),
        maxConsecutiveErrors: optionalInt(
          body.max_consecutive_errors ?? body.maxConsecutiveErrors,
        ),
        maxTurns: optionalInt(body.max_turns ?? body.maxTurns),
        allowedPaths: Array.isArray(body.allowed_paths)
          ? body.allowed_paths.map(String)
          : Array.isArray(body.allowedPaths)
            ? body.allowedPaths.map(String)
            : null,
        // A parent with an authoritative origin keeps it; a body-supplied
        // conversation can only fill in a parent that has none.
        originConversationId: parentConversation ?? requestedConversation,
      });
    } catch (error) {
      rethrowTaskDomainError(error);
    }
    const parent = findTask(manager, task.jobId);
    if (parent !== null && result.parent_resolution) {
      publishTask(deps, parent);
    }
    const child = result.job_id
      ? findTask(manager, String(result.job_id))
      : null;
    publishTask(deps, child ?? result);
    resyncSidebarTitle(
      deps,
      parentConversation ||
        asString(parent?.origin_conversation_id) ||
        asString(child?.origin_conversation_id) ||
        requestedConversation ||
        null,
    );
    sendJson(res, 200, { ok: true, ...result, task: result });
    return;
  }

  if (task.action === "merge") {
    const cleanup = body.cleanup === true || body.cleanup_worktree === true;
    const result =
      typeof manager.mergeWorktreeAsync === "function"
        ? await manager.mergeWorktreeAsync(task.jobId, cleanup)
        : manager.mergeWorktree(task.jobId, cleanup);
    publishTask(deps, result);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (task.action === "cancel") {
    assertMutationScope(meta, body);
    const reason = boundedReason(body.reason);
    const wasActive = ACTIVE_STATUSES.has(asString(meta.status).toLowerCase());
    const result = manager.manageJob("cancel", task.jobId, 20, { reason });
    let cleanup: Dict | null = null;
    let cleanupError: string | null = null;
    if (body.cleanup_worktree === true || body.cleanup === true) {
      // A just-canceled process may still be releasing its worktree; give the
      // process-group termination a brief head start instead of racing it.
      if (wasActive) await delay(120);
      try {
        cleanup = manager.manageJob("cleanup_worktree", task.jobId);
      } catch (error) {
        cleanupError =
          error instanceof Error ? error.message : String(error);
      }
    }
    const updated = findTask(manager, task.jobId);
    publishTask(deps, updated ?? result);
    resyncSidebarTitle(
      deps,
      asString(updated?.origin_conversation_id) ||
        asString(meta.origin_conversation_id) ||
        null,
    );
    sendJson(res, 200, {
      ok: true,
      ...result,
      cleanup,
      cleanup_error: cleanupError,
    });
    return;
  }

  if (task.action === "resolve") {
    assertMutationScope(meta, body);
    const reason = boundedReason(body.reason);
    const result =
      body.dismiss === true && isTerminalFailureStatus(meta.status)
        ? manager.manageJob("cancel", task.jobId, 20, { reason })
        : manager.manageJob("resolve", task.jobId, 20, { reason });
    const updated = findTask(manager, task.jobId);
    publishTask(deps, updated ?? result);
    const resolvedConversation =
      asString(updated?.origin_conversation_id) ||
      asString(meta.origin_conversation_id) ||
      conversationIdFrom(body.conversation_id) ||
      null;
    publish(
      deps,
      "brain",
      await deps.adapter.getBrainState(resolvedConversation ?? ""),
      resolvedConversation,
    );
    resyncSidebarTitle(deps, resolvedConversation);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (task.action === "cleanup") {
    const result = manager.manageJob("cleanup_worktree", task.jobId);
    publishTask(deps, result);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (task.action === "open-native") {
    const rawMode = asString(body.mode);
    if (rawMode && rawMode !== "open" && rawMode !== "command") {
      throw new HttpError(400, 'mode must be "open" or "command"');
    }
    const mode: NativeOpenMode = rawMode === "command" ? "command" : "open";
    const latestMeta = reconciledMeta(manager, meta);
    try {
      const result = await openTaskNative(latestMeta, {
        mode,
        env: manager.environment?.() ?? process.env,
        launcher: deps.nativeOpenLauncher,
      });
      sendJson(res, 200, result);
    } catch (error) {
      if (error instanceof NativeOpenError) {
        throw new HttpError(error.status, error.message);
      }
      throw error;
    }
    return;
  }

  throw new HttpError(404, "not found");
}

async function usableExecutorsForManager(
  manager: JobManager,
  settings = manager.getSettings(),
): Promise<ExecutorName[]> {
  const disabled = new Set<string>(settings.disabled_executors ?? []);
  const capabilities =
    typeof manager.capabilities === "function"
      ? manager.capabilities()
      : await probeEnvironmentCapabilitiesAsync({
          env: manager.environment?.() ?? process.env,
          stateDir: manager.stateDir,
          pluginRoot: manager.pluginRoot,
          defaultExecutor: manager.getDefaultExecutor?.() ?? "dsh",
        });
  const capRecord = capabilities as unknown as Record<string, unknown>;
  return EXECUTOR_NAMES.filter(
    (name) => capRecord[name] === true && !disabled.has(name),
  );
}

async function handleSettings(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  if (req.method === "GET") {
    sendJson(res, 200, deps.manager.getSettings());
    return;
  }
  if (req.method !== "POST" && req.method !== "PATCH") {
    throw new HttpError(405, "method not allowed");
  }
  const body = await readJsonBody(req);
  const options = {
    env: deps.manager.environment?.() ?? process.env,
    pluginRoot: deps.manager.pluginRoot,
  };
  const reset = body.reset === true || body.action === "reset";
  let touchesSidebarTitle = reset;
  let touchesDisabledExecutors = reset;
  if (reset) {
    resetUnifiedSettings(deps.manager.stateDir, options);
  } else {
    const patch = inputRecord(body.settings ?? body.patch ?? body);
    touchesSidebarTitle =
      "sidebar_title_status" in patch || "sidebar_title_style" in patch;
    touchesDisabledExecutors = "disabled_executors" in patch;
    try {
      deps.manager.updateSettings(patch);
    } catch (error) {
      // A rejected value is user input, not a server fault: surface the
      // validator's message as a 400 so the Settings drawer can show it.
      throw new HttpError(
        400,
        error instanceof Error ? error.message : "invalid settings",
      );
    }
  }
  const settings = deps.manager.getSettings();
  if (touchesDisabledExecutors) {
    try {
      const usable = await usableExecutorsForManager(deps.manager, settings);
      if (usable.length === 0) {
        const pausedIds = pauseAllActiveOrchestrationSessions(
          deps.manager.stateDir,
          options.env,
        );
        for (const cid of pausedIds) {
          publish(
            deps,
            "settings",
            {
              conversation_id: cid,
              orchestration_enabled: false,
              orchestration_explicit: false,
            },
            cid,
          );
        }
      }
    } catch {
      // Best-effort safety pause; settings save already succeeded.
    }
  }
  publish(deps, "settings", settings);
  if (touchesSidebarTitle) {
    void syncConversationTitles(deps.manager, deps.adapter, {
      gapMs: 0,
      flush: true,
    }).catch(() => undefined);
  }
  sendJson(res, 200, { ok: true, settings });
}

async function handleActions(ctx: RouteContext, pathname: string): Promise<void> {
  const { deps, req, res } = ctx;
  requireMethod(ctx, "POST");
  const body = await readJsonBody(req);
  const { manager } = deps;

  if (pathname === "/api/actions/probe-executors") {
    const capabilities = await probeEnvironmentCapabilitiesAsync({
      forceRefresh: body.force_refresh !== false,
      env: manager.environment(),
      stateDir: manager.stateDir,
      pluginRoot: manager.pluginRoot,
      defaultExecutor: manager.getDefaultExecutor(),
    });
    sendJson(res, 200, {
      ok: true,
      executors: capabilities.executors,
      capabilities,
    });
    return;
  }

  if (pathname === "/api/actions/onboarding-dismiss") {
    const rawKind = asString(body.kind) || "onboarding";
    if (rawKind !== "onboarding" && rawKind !== "legacy_geminiron") {
      throw new HttpError(400, 'kind must be "onboarding" or "legacy_geminiron"');
    }
    const onboarding =
      rawKind === "legacy_geminiron"
        ? dismissLegacyGeminironNotice(manager.stateDir)
        : markOnboardingCompleted(manager.stateDir);
    publish(deps, "settings", {
      onboarding_dismissed: rawKind,
      onboarding,
    });
    sendJson(res, 200, { ok: true, kind: rawKind, onboarding });
    return;
  }

  if (pathname === "/api/actions/check-update") {
    const env = manager.environment?.() ?? process.env;
    const hooks = deps.updater ?? {};
    const update = await checkForUpdate({
      stateDir: manager.stateDir,
      pluginRoot: hooks.pluginRoot ?? manager.pluginRoot,
      currentVersion: hooks.currentVersion ?? deps.version ?? SERVER_VERSION,
      platform: hooks.platform,
      homeDir: hooks.homeDir ?? env.HOME ?? env.USERPROFILE ?? undefined,
      configPath: hooks.configPath,
      now: hooks.now,
      fetchImpl: hooks.fetchImpl,
      releaseApiUrl: hooks.releaseApiUrl,
      env,
      force: body.force !== false,
    });
    publish(deps, "settings", { update });
    sendJson(res, 200, { ok: true, update });
    return;
  }

  if (pathname === "/api/actions/self-upgrade") {
    const env = manager.environment?.() ?? process.env;
    const hooks = deps.updater ?? {};
    const result = await performSelfUpgrade({
      stateDir: manager.stateDir,
      pluginRoot: hooks.pluginRoot ?? manager.pluginRoot,
      currentVersion: hooks.currentVersion ?? deps.version ?? SERVER_VERSION,
      platform: hooks.platform,
      homeDir: hooks.homeDir ?? env.HOME ?? env.USERPROFILE ?? undefined,
      configPath: hooks.configPath,
      now: hooks.now,
      fetchImpl: hooks.fetchImpl,
      releaseApiUrl: hooks.releaseApiUrl,
      env,
    });
    if (!result.ok) {
      sendJson(res, 400, result);
      return;
    }
    publish(deps, "settings", {
      upgraded_version: result.version,
      requires_reload: result.requires_reload,
    });
    sendJson(res, 200, result);
    return;
  }

  if (pathname === "/api/actions/dismiss-update") {
    const env = manager.environment?.() ?? process.env;
    const hooks = deps.updater ?? {};
    const requestedVersion =
      asString(body.version) || readUpdateCache(manager.stateDir).latest_version || "";
    if (!requestedVersion) {
      throw new HttpError(400, "version is required");
    }
    dismissUpdateVersion(manager.stateDir, requestedVersion);
    const update = getUpdateSnapshot({
      stateDir: manager.stateDir,
      pluginRoot: hooks.pluginRoot ?? manager.pluginRoot,
      currentVersion: hooks.currentVersion ?? deps.version ?? SERVER_VERSION,
      platform: hooks.platform,
      homeDir: hooks.homeDir ?? env.HOME ?? env.USERPROFILE ?? undefined,
      configPath: hooks.configPath,
      env,
    });
    publish(deps, "settings", { update });
    sendJson(res, 200, { ok: true, update });
    return;
  }

  if (pathname === "/api/actions/prepare-marketplace-migration") {
    const env = manager.environment?.() ?? process.env;
    const hooks = deps.updater ?? {};
    const cache = readUpdateCache(manager.stateDir);
    const result = prepareMarketplaceMigration({
      stateDir: manager.stateDir,
      pluginRoot: hooks.pluginRoot ?? manager.pluginRoot,
      marketplaceId: asString(body.marketplace_id) || cache.marketplace_id || undefined,
      homeDir: hooks.homeDir ?? env.HOME ?? env.USERPROFILE ?? undefined,
      configPath: hooks.configPath,
      env,
    });
    if (!result.ok) {
      sendJson(res, 400, result);
      return;
    }
    publish(deps, "settings", { marketplace_migration_prepared: true });
    sendJson(res, 200, result);
    return;
  }

  if (pathname === "/api/actions/cleanup-storage") {
    if (body.confirm_cleanup !== true && body.confirm !== true) {
      throw new HttpError(400, "cleanup-storage requires confirm_cleanup: true");
    }
    const result = manager.appJobAction({
      action: "cleanup_storage",
      confirmCleanup: true,
      limit: numberFrom(body.limit, 40),
    });
    publish(deps, "settings", { cleanup_storage: true });
    sendJson(res, 200, result);
    return;
  }

  if (pathname === "/api/actions/session-mode") {
    const conversationId = conversationIdFrom(
      body.conversation_id ?? body.conversationId,
    );
    if (!conversationId) {
      throw new HttpError(400, "conversation_id is required");
    }
    const rawEnabled = body.enabled;
    if (typeof rawEnabled !== "boolean" && rawEnabled !== null) {
      throw new HttpError(400, "enabled must be a boolean or null");
    }
    if (rawEnabled === true) {
      const usable = await usableExecutorsForManager(manager);
      if (usable.length === 0) {
        sendJson(res, 400, {
          ok: false,
          error: "no_enabled_agents",
          message:
            "No enabled local agents are available. Enable at least one local agent in Settings first.",
        });
        return;
      }
    }
    const saved = setSessionOrchestrationMode(
      conversationId,
      manager.stateDir,
      rawEnabled,
    );
    if (!saved) {
      throw new HttpError(503, "failed to persist session orchestration mode");
    }
    if (rawEnabled === true) {
      try {
        markOnboardingCompleted(manager.stateDir);
      } catch {
        // Best-effort onboarding completion stamp.
      }
    }
    const state = readSessionOrchestrationState(
      conversationId,
      manager.stateDir,
      manager.environment(),
    );
    let activeJobsCount: number | null = null;
    let activeSameCwdCount: number | null = null;
    if (rawEnabled === false) {
      // Soft drain: keep running work alive, but stop auto-returning deferred
      // completions into a session the user just put on standby.
      for (const item of listPendingCompletions(manager.stateDir, conversationId)) {
        patchPendingCompletions(
          manager.stateDir,
          { conversationId, ids: [item.id] },
          {
            hold_manual: true,
            hold_reason: item.hold_reason ?? "orchestration_paused",
            auto_return_at: null,
            auto_return_retry_after: null,
          },
        );
      }
      const activeStatuses = new Set([
        "running",
        "starting",
        "queued",
        "dispatched",
      ]);
      activeJobsCount = 0;
      activeSameCwdCount = 0;
      for (const meta of manager.loadAllMetas()) {
        if (asString(meta.origin_conversation_id) !== conversationId) continue;
        if (!activeStatuses.has(statusText(meta.status))) continue;
        activeJobsCount += 1;
        const worktree =
          meta.worktree !== null &&
          typeof meta.worktree === "object" &&
          !Array.isArray(meta.worktree)
            ? (meta.worktree as Dict)
            : null;
        const hasWorktree = worktree !== null && Object.keys(worktree).length > 0;
        const root = asString(meta.project_root);
        const effectiveCwd = asString(meta.effective_cwd) || root;
        if (
          !hasWorktree ||
          (root !== "" &&
            effectiveCwd !== "" &&
            path.resolve(effectiveCwd) === path.resolve(root))
        ) {
          activeSameCwdCount += 1;
        }
      }
    } else if (rawEnabled === true) {
      // Re-enabling resumes only the soft-drain holds; manual user holds and
      // topic switches stay untouched.
      for (const item of listPendingCompletions(manager.stateDir, conversationId)) {
        if (item.hold_reason !== "orchestration_paused") continue;
        patchPendingCompletions(
          manager.stateDir,
          { conversationId, ids: [item.id] },
          {
            hold_manual: false,
            hold_reason: null,
            auto_return_at: null,
            auto_return_retry_after: null,
          },
        );
      }
    }
    publish(
      deps,
      "settings",
      {
        conversation_id: conversationId,
        orchestration_enabled: state.active,
        orchestration_explicit: state.explicit,
      },
      conversationId,
    );
    sendJson(res, 200, {
      ok: true,
      conversation_id: conversationId,
      orchestration_enabled: state.active,
      orchestration_explicit: state.explicit,
      ...(activeJobsCount !== null
        ? {
            active_jobs_count: activeJobsCount,
            active_same_cwd_count: activeSameCwdCount ?? 0,
          }
        : {}),
    });
    return;
  }

  if (pathname === "/api/actions/dismiss-attention") {
    const jobId = asString(body.job_id ?? body.jobId);
    if (!jobId) throw new HttpError(400, "job_id is required");
    const conversationId = conversationIdFrom(
      body.conversation_id ?? body.conversationId,
    );
    const dismissed = dismissAttention(manager.stateDir, {
      jobId,
      nodeId: asString(body.node_id ?? body.nodeId) || null,
      conversationId,
      dismissedAt: nowSeconds(deps),
    });
    // Persist the same intent on the task itself so every surface (MCP
    // list/inspect, sidebar badges, scorecards) sees it as dismissed. A
    // terminal failure uses cancel's dismiss semantics; anything else falls
    // back to the explicit resolve action.
    const target = findTask(manager, jobId);
    try {
      if (target !== null && isTerminalFailureStatus(target.status)) {
        manager.manageJob("cancel", jobId, 20, {
          reason: boundedReason(body.reason) || "dismissed in cockpit",
        });
      } else {
        manager.manageJob("resolve", jobId, 20, {
          reason: boundedReason(body.reason) || "dismissed in cockpit",
        });
      }
    } catch {
      // Folded/older nodes may not be resolvable individually; the dismissal
      // store above still clears the cockpit alert.
    }
    const updated = findTask(manager, jobId);
    if (updated !== null) publishTask(deps, updated);
    resyncSidebarTitle(
      deps,
      conversationId ?? asString(updated?.origin_conversation_id) ?? null,
    );
    publish(deps, "brain", await deps.adapter.getBrainState(conversationId ?? ""), conversationId);
    sendJson(res, 200, { ok: true, dismissed });
    return;
  }

  const conversationId = conversationIdFrom(
    body.conversation_id ?? body.conversationId,
  );
  const pendingId = asString(body.pending_id ?? body.pendingId ?? body.job_id) || null;
  const rawPendingIds = Array.isArray(body.pending_ids)
    ? body.pending_ids
    : Array.isArray(body.pendingIds)
      ? body.pendingIds
      : [];
  const pendingIds = rawPendingIds.map(String).filter(Boolean);

  if (pathname === "/api/actions/report-pending") {
    const result = await reportPendingCompletions({
      stateDir: manager.stateDir,
      conversationId,
      id: pendingId,
      ids: pendingIds,
    });
    const reported = pendingCompletionSummary(result.reported);
    publish(deps, "pending", reported, conversationId);
    sendJson(res, 200, { ok: result.ok, reported, detail: result.detail });
    return;
  }

  if (pathname === "/api/actions/dismiss-pending") {
    if (!conversationId && !pendingId && pendingIds.length === 0) {
      throw new HttpError(400, "conversation_id or pending_id is required");
    }
    const confirmed = confirmPendingCompletions(manager.stateDir, {
      conversationId,
      id: pendingId,
      ids: pendingIds,
      confirmedBy: "dismissed",
    });
    const entries = pendingCompletionSummary(confirmed);
    publish(deps, "pending", entries, conversationId);
    sendJson(res, 200, { ok: true, confirmed: entries });
    return;
  }

  if (pathname === "/api/actions/hold-pending") {
    if (!conversationId && !pendingId && pendingIds.length === 0) {
      throw new HttpError(400, "conversation_id or pending_id is required");
    }
    const held = holdPendingCompletions(manager.stateDir, {
      conversationId,
      id: pendingId,
      ids: pendingIds,
    });
    const entries = pendingCompletionSummary(held);
    publish(deps, "pending", entries, conversationId);
    sendJson(res, 200, { ok: true, held: entries });
    return;
  }

  throw new HttpError(404, "not found");
}

async function handleHookEvent(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  requireMethod(ctx, "POST");
  const body = await readJsonBody(req);
  const eventName = asString(body.event);
  const allowed = new Set(["stop", "pre_invocation", "session_start", "tool_use"]);
  if (!allowed.has(eventName)) {
    throw new HttpError(400, "event must be stop, pre_invocation, session_start, or tool_use");
  }
  const conversationId =
    conversationIdFrom(body.conversationId ?? body.conversation_id) ?? undefined;
  const projectRoot =
    asString(body.projectRoot ?? body.project_root) || undefined;
  const event: HostHookEvent = {
    event: eventName as HostHookEvent["event"],
    conversationId,
    projectRoot,
    payload: inputRecord(body.payload),
    timestamp: normalizeHookTimestamp(body.timestamp),
  };
  if (event.timestamp === undefined) delete event.timestamp;
  await deps.adapter.handleHookEvent(event);
  const brain = conversationId
    ? await deps.adapter.getBrainState(conversationId)
    : null;
  publish(deps, "brain", brain, conversationId ?? null, projectRoot ?? null);
  const pending = conversationId
    ? pendingCompletionSummary(
        listPendingCompletions(deps.manager.stateDir, conversationId),
      )
    : [];
  publish(deps, "pending", pending, conversationId ?? null, projectRoot ?? null);
  sendJson(res, 200, { ok: true, brain, pending });
}

async function handleShutdown(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  requireMethod(ctx, "POST");
  const body = await readJsonBody(req);
  const activeJobs = reconciledActiveJobs(deps.manager);
  const force = body.force === true;
  if (activeJobs.length > 0 && !force) {
    sendJson(res, 409, {
      ok: false,
      error: "active jobs are still running",
      active_jobs: activeJobs.length,
    });
    return;
  }
  const canceled: string[] = [];
  if (force) {
    for (const meta of activeJobs) {
      const jobId = asString(meta.job_id);
      if (!jobId) continue;
      try {
        deps.manager.manageJob("cancel", jobId);
        canceled.push(jobId);
      } catch {
        // A record that vanished between the scan and cancellation is done.
      }
    }
  }
  sendJson(res, 200, {
    ok: true,
    shutting_down: true,
    canceled_jobs: canceled,
  });
  setTimeout(() => {
    deps.onShutdown?.();
  }, 10);
}

function proxyToHandoff(
  ctx: RouteContext,
  handoff: DaemonMetadata,
): Promise<void> {
  const { req, res, deps, url } = ctx;
  const timeoutMs = Math.max(1, deps.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS);
  return new Promise<void>((resolve) => {
    let settled = false;
    let upstreamEnded = false;
    let timer: NodeJS.Timeout | null = null;
    const clearTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      resolve();
    };
    const headers: http.OutgoingHttpHeaders = {
      ...req.headers,
      host: `127.0.0.1:${handoff.port}`,
      authorization: `Bearer ${handoff.token}`,
    };
    delete headers["x-brawn-token"];
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: handoff.port,
        path: req.url ?? "/",
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        clearTimer();
        res.statusCode = upstreamRes.statusCode ?? 502;
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (
            value === undefined ||
            key === "connection" ||
            key === "keep-alive" ||
            key === "transfer-encoding"
          ) {
            continue;
          }
          res.setHeader(key, value);
        }
        upstreamRes.pipe(res);
        upstreamRes.on("end", () => {
          upstreamEnded = true;
          finish();
        });
        upstreamRes.on("error", () => {
          if (!res.headersSent) {
            sendJson(res, 502, {
              ok: false,
              error: "handoff daemon stream failed",
            });
          } else {
            res.destroy();
          }
          finish();
        });
      },
    );
    const fail = (status: number, message: string): void => {
      if (settled) return;
      clearTimer();
      upstream.destroy();
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: message });
      } else {
        res.destroy();
      }
      finish();
    };
    timer = setTimeout(() => {
      fail(504, "handoff daemon timed out");
    }, timeoutMs);
    upstream.on("error", () => {
      fail(502, "handoff daemon is unreachable");
    });
    req.pipe(upstream);
    req.on("error", () => {
      upstream.destroy();
      finish();
    });
    req.on("close", () => {
      if (!req.complete) {
        upstream.destroy();
        finish();
      }
    });
    res.on("close", () => {
      if (!upstreamEnded) upstream.destroy();
      finish();
    });
  });
}

/** Route one Daemon HTTP request. */
export async function handleDaemonRequest(
  deps: DaemonServerDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${req.socket.localPort ?? 0}`);
  const pathname = url.pathname;

  if (req.socket.remoteAddress && !isLoopbackAddress(req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, error: "loopback clients only" });
    return;
  }

  const auth = { token: deps.token, sidecarToken: deps.sidecarToken };

  if (pathname === "/preload.js") {
    servePreload({ deps, req, res, url });
    return;
  }
  if (pathname === "/" || pathname.startsWith("/assets/")) {
    const bootstrap = handleBrowserSessionBootstrap(
      req,
      res,
      url,
      auth,
      deps.mode,
    );
    if (bootstrap === "redirected") return;
    if (serveStaticUi({ deps, req, res, url }, pathname)) return;
  }
  if (pathname === "/favicon.ico") {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (pathname === "/api/health") {
    sendJson(res, 200, healthPayload(deps));
    return;
  }

  if (
    deps.handoff &&
    pathname.startsWith("/api/") &&
    pathname !== "/api/health"
  ) {
    requireAuthorized({ deps, req, res, url });
    await proxyToHandoff({ deps, req, res, url }, deps.handoff);
    return;
  }

  if (pathname.startsWith("/_sidecar/")) {
    requireAuthorized({ deps, req, res, url });
    if (await handleSidecarRoute({ deps, req, res, url }, pathname)) return;
  }

  if (!pathname.startsWith("/api/")) {
    sendJson(res, 404, { ok: false, error: "not found" });
    return;
  }

  requireAuthorized({ deps, req, res, url });

  if (pathname === "/api/auth/session") {
    requireMethod({ deps, req, res, url }, "POST");
    const presented =
      presentedDaemonToken(req, url) || presentedSidecarToken(req, url);
    if (
      !constantTimeTokenEqual(presented, deps.token) &&
      !constantTimeTokenEqual(presented, deps.sidecarToken ?? "")
    ) {
      throw new HttpError(401, "unauthorized");
    }
    res.setHeader("Set-Cookie", sessionCookie(presented));
    sendJson(res, 200, {
      ok: true,
      mode: deps.mode,
      host_adapter: deps.adapter.name,
      daemon_origin: daemonOrigin(req),
    });
    return;
  }

  if (pathname === "/api/events") {
    requireMethod({ deps, req, res, url }, "GET");
    res.setHeader("Connection", "Upgrade");
    res.setHeader("Upgrade", "websocket");
    sendJson(res, 426, {
      ok: false,
      error: "WebSocket upgrade required",
    });
    return;
  }

  if (pathname === "/api/daemon/shutdown") {
    await handleShutdown({ deps, req, res, url });
    return;
  }

  if (pathname === "/api/state/cockpit") {
    requireMethod({ deps, req, res, url }, "GET");
    const requested = conversationIdFrom(
      url.searchParams.get("conversation_id") ??
        url.searchParams.get("conversationId"),
    ) ?? "";
    const project = asString(url.searchParams.get("project_root"));
    const unbound = !requested && (url.searchParams.get("unbound") === "true" || !project);
    const options: Dict = {
      projectRoot: unbound ? ALL_PROJECTS_ROOT : project || null,
      batchId: asString(url.searchParams.get("batch_id")) || null,
      window: asString(url.searchParams.get("window")) || null,
      conversationId: requested || null,
      scope:
        asString(url.searchParams.get("scope")) ||
        (unbound ? "session" : null),
      limit: numberFrom(url.searchParams.get("limit"), 40),
      selectedJobId: asString(url.searchParams.get("selected_job_id")) || null,
      unbound,
    };
    const brainConversation = requested;
    if (!unbound && brainConversation) {
      try {
        const brain = await deps.adapter.getBrainState(brainConversation);
        // Only an authoritative Language Server RPC verdict may override
        // fresher disk signals (`brain_state.json` / `transcript.jsonl`).
        options.rpcBrainActive =
          brain && brain.source === "ls_rpc" ? brain.brain_active : null;
      } catch {
        options.rpcBrainActive = null;
      }
    }
    const state = deps.cockpitStateBuilder
      ? deps.cockpitStateBuilder(options)
      : (buildCockpitState(deps.manager, deps.monitor, options) as unknown as Dict);
    sendJson(res, 200, { ...state, ok: true });
    return;
  }

  if (pathname === "/api/tasks") {
    const { manager } = deps;
    if (req.method === "GET") {
      const conversation = conversationIdFrom(
        url.searchParams.get("conversation_id") ?? url.searchParams.get("conversationId"),
      ) ?? "";
      const project = asString(url.searchParams.get("project_root"));
      const batch = asString(url.searchParams.get("batch_id"));
      const status = asString(url.searchParams.get("status")).toLowerCase();
      const limit = Math.max(
        1,
        Math.min(200, Math.trunc(numberFrom(url.searchParams.get("limit"), 50))),
      );
      let tasks = manager.loadAllMetas();
      if (conversation) {
        tasks = tasks.filter(
          (meta) =>
            meta.origin_conversation_id === conversation ||
            meta.conversation_id === conversation,
        );
      }
      if (project && project !== ALL_PROJECTS_ROOT) {
        tasks = tasks.filter((meta) => meta.project_root === project);
      }
      if (batch) {
        tasks = tasks.filter((meta) => meta.batch_id === batch);
      }
      if (status) {
        tasks = tasks.filter(
          (meta) => String(meta.status ?? "").toLowerCase() === status,
        );
      }
      tasks = tasks
        .slice()
        .sort(
          (left, right) =>
            numberFrom(right.created_at, 0) - numberFrom(left.created_at, 0),
        )
        .slice(0, limit);
      sendJson(res, 200, {
        ok: true,
        tasks,
        jobs: tasks,
        total: tasks.length,
      });
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const prompt = String(body.prompt ?? "");
      if (!prompt.trim()) throw new HttpError(400, "prompt is required");
      const cwd =
        asString(body.cwd) ||
        asString(body.project_root) ||
        asString(body.projectRoot);
      if (!cwd) {
        throw new HttpError(400, "cwd is required and must be an absolute path");
      }
      if (!path.isAbsolute(cwd)) {
        throw new HttpError(400, "cwd must be an absolute path");
      }
      const supersedesRaw = body.supersedes;
      let supersedes: string[] | null = null;
      if (supersedesRaw !== undefined && supersedesRaw !== null) {
        if (!Array.isArray(supersedesRaw)) {
          throw new HttpError(400, "supersedes must be an array of task ids");
        }
        if (supersedesRaw.length > 20) {
          throw new HttpError(400, "supersedes accepts at most 20 task ids");
        }
        supersedes = supersedesRaw.map(String);
      }
      let result: Dict;
      try {
        result = manager.dispatchTask({
          executor: asString(body.executor) || undefined,
          prompt,
          cwd: path.resolve(cwd),
          role: asString(body.role) || "implementer",
          mode: asString(body.mode) || null,
          useWorktree: body.use_worktree === true || body.useWorktree === true,
          timeoutSec: numberFrom(body.timeout_sec ?? body.timeoutSec, 14400),
          model: asString(body.model) || null,
          reasoningEffort: asString(body.reasoning_effort ?? body.reasoningEffort) || null,
          taskTitle: asString(body.task_title ?? body.taskTitle) || null,
          batchId: asString(body.batch_id ?? body.batchId) || null,
          phase: asString(body.phase) || null,
          dependsOn: Array.isArray(body.depends_on)
            ? body.depends_on.map(String)
            : Array.isArray(body.dependsOn)
              ? body.dependsOn.map(String)
              : null,
          supersedes,
          assignmentReason:
            asString(body.assignment_reason ?? body.assignmentReason) || null,
          idleTimeoutSec:
            body.idle_timeout_sec === undefined && body.idleTimeoutSec === undefined
              ? null
              : numberFrom(body.idle_timeout_sec ?? body.idleTimeoutSec, 0),
          maxConsecutiveErrors: optionalInt(
            body.max_consecutive_errors ?? body.maxConsecutiveErrors,
          ),
          maxTurns: optionalInt(body.max_turns ?? body.maxTurns),
          allowedPaths: Array.isArray(body.allowed_paths)
            ? body.allowed_paths.map(String)
            : null,
          originConversationId: conversationIdFrom(
            body.conversation_id ?? body.origin_conversation_id,
          ),
        });
      } catch (error) {
        rethrowTaskDomainError(error);
      }
      const saved = findTask(manager, String(result.job_id ?? ""));
      publishTask(deps, saved ?? result);
      const superseded = Array.isArray((result as Dict).superseded)
        ? ((result as Dict).superseded as Dict)
        : null;
      const resolvedIds = Array.isArray(superseded?.resolved)
        ? (superseded?.resolved as Dict[]).map((entry) => asString(entry.task_id))
        : [];
      for (const id of resolvedIds) {
        const resolvedMeta = id ? findTask(manager, id) : null;
        if (resolvedMeta !== null) publishTask(deps, resolvedMeta);
      }
      resyncSidebarTitle(
        deps,
        asString(saved?.origin_conversation_id) ||
          asString((result as Dict).origin_conversation_id) ||
          null,
      );
      const autoOpenPanel = autoOpenPanelEnabled(deps);
      const dispatchedConversation =
        conversationIdFrom(body.conversation_id ?? body.origin_conversation_id) ??
        (asString(saved?.origin_conversation_id) || "");
      // Standalone hosts open the authenticated local cockpit once per
      // conversation; sidecar hosts get a PreInvocation pill instead.
      if (
        autoOpenPanel &&
        deps.mode === "standalone" &&
        deps.openPanelOnce !== undefined
      ) {
        deps.openPanelOnce(dispatchedConversation);
      }
      sendJson(res, 201, {
        ok: true,
        ...result,
        task: result,
        auto_open_panel: autoOpenPanel,
        panel_pill: panelPillMetadata(deps, dispatchedConversation),
      });
      return;
    }
    throw new HttpError(405, "method not allowed");
  }

  const task = taskRoute(pathname);
  if (task !== null) {
    await handleTasks({ deps, req, res, url }, task);
    return;
  }

  if (pathname === "/api/trajectory") {
    requireMethod({ deps, req, res, url }, "GET");
    const payload = deps.monitor.trajectorySnapshot({
      conversationId:
        conversationIdFrom(
          url.searchParams.get("conversation_id") ??
            url.searchParams.get("conversationId"),
        ),
      projectRoot: asString(url.searchParams.get("project_root")) || null,
      limit: numberFrom(url.searchParams.get("limit"), 160),
      beforeStep:
        url.searchParams.get("before_step") === null
          ? null
          : numberFrom(url.searchParams.get("before_step"), 0),
    });
    sendJson(res, 200, payload);
    return;
  }

  if (pathname === "/api/trajectory/step") {
    requireMethod({ deps, req, res, url }, "GET");
    const conversationId = conversationIdFrom(
      url.searchParams.get("conversation_id") ?? url.searchParams.get("conversationId"),
    );
    if (!conversationId) throw new HttpError(400, "conversation_id is required");
    const stepIndex = Math.trunc(numberFrom(url.searchParams.get("step_index"), Number.NaN));
    if (!Number.isFinite(stepIndex)) {
      throw new HttpError(400, "step_index is required");
    }
    if (!deps.monitor.trajectoryStepDetail) {
      throw new HttpError(501, "trajectory step detail is unavailable");
    }
    const detail = deps.monitor.trajectoryStepDetail(conversationId, stepIndex);
    if (!detail) throw new HttpError(404, "trajectory step not found");
    sendJson(res, 200, detail);
    return;
  }

  if (pathname === "/api/trajectory/executor") {
    requireMethod({ deps, req, res, url }, "GET");
    const jobId = asString(url.searchParams.get("job_id"));
    if (!jobId) throw new HttpError(400, "job_id is required");
    if (!deps.monitor.trajectoryExecutorDetail) {
      throw new HttpError(501, "trajectory executor detail is unavailable");
    }
    const detail = deps.monitor.trajectoryExecutorDetail(jobId);
    if (!detail) throw new HttpError(404, "executor job not found");
    sendJson(res, 200, detail);
    return;
  }

  if (pathname === "/api/stats") {
    requireMethod({ deps, req, res, url }, "GET");
    const snapshot = deps.monitor.trajectorySnapshot({
      conversationId:
        conversationIdFrom(
          url.searchParams.get("conversation_id") ??
            url.searchParams.get("conversationId"),
        ),
      projectRoot: asString(url.searchParams.get("project_root")) || null,
    });
    const rawSnapshot = snapshot as unknown as Dict;
    const rawStats = isRecord(snapshot.stats) ? snapshot.stats : {};
    const rawSteps = Array.isArray(rawSnapshot.steps) ? rawSnapshot.steps : [];
    sendJson(res, 200, {
      ...rawStats,
      ok: true,
      surface: "trajectory",
      generated_at: snapshot.generated_at,
      conversation_id: snapshot.conversation_id ?? null,
      title: snapshot.title ?? "",
      project_name: snapshot.project_name ?? "",
      project_root: snapshot.project_root ?? null,
      model: snapshot.model ?? "",
      total_steps: snapshot.total_steps ?? 0,
      returned_steps: snapshot.returned_steps ?? 0,
      truncated: Boolean(snapshot.truncated),
      stats: snapshot.stats,
      steps: rawSteps,
      executors: snapshot.executors ?? [],
    });
    return;
  }

  if (pathname === "/api/settings") {
    await handleSettings({ deps, req, res, url });
    return;
  }

  if (pathname.startsWith("/api/actions/")) {
    await handleActions({ deps, req, res, url }, pathname);
    return;
  }

  if (pathname === "/api/host/hook-event") {
    await handleHookEvent({ deps, req, res, url });
    return;
  }

  sendJson(res, 404, { ok: false, error: "not found" });
}

