// Shared HTTP helpers, auth guards, error mapping, and event publishing for Daemon routes.

import * as path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as z from "zod/mini";

import type { ContextMonitor } from "../../cockpit/context/monitor";
import { ActiveDependsOnError } from "../../jobs/dispatch";
import type { JobManager } from "../../jobs/manager";
import { ACTIVE_TASK_STATUSES, statusText } from "../../jobs/status";
import { SERVER_VERSION } from "../../shared/constants";
import { normalizeConversationId } from "../../shared/conversation_id";
import { asString, isRecord } from "../../shared/utils";
import type { FetchLike } from "../../shared/updater";
import { getHostCapabilities, type HostAdapter } from "../../adapters/types";
import type { HostAdapterRegistry } from "../../adapters/registry";
import type { NativeLauncher } from "../native_open";
import type { DiagnosticsLogger, LogsDirOpener } from "../diagnostics_log";
import { syncConversationTitles } from "../sidebar_titles";
import { cookieMutationViolation, isAuthorizedRequest } from "../auth";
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

export interface McpReadyInfo {
  pid?: number;
  source?: string;
  clientName?: string;
  clientVersion?: string;
}

export interface McpReadyResult {
  ready_at: number | null;
  settle_sec: number;
  startup_grace_sec: number;
}

export interface DaemonServerDeps {
  manager: JobManager;
  monitor: ContextMonitor;
  adapter: HostAdapter;
  registry?: HostAdapterRegistry;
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
  requestIdleDrain?: () => void;
  isDraining?: () => boolean;
  onMcpReady?: (info: McpReadyInfo) => McpReadyResult | void;
  startedAt?: number;
  proxyTimeoutMs?: number;
  openBrowser?: (url: string) => void;
  openPanelOnce?: (conversationId: string) => void;
  nativeOpenLauncher?: NativeLauncher;
  updater?: DaemonUpdaterHooks;
  diagnosticsLog?: DiagnosticsLogger;
  openLogsDir?: LogsDirOpener;
}

export interface RouteContext {
  deps: DaemonServerDeps;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
}

export const ACTIVE_STATUSES = ACTIVE_TASK_STATUSES;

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
  /^Cannot start\b.*?(?:executor|local agents?|CLI|was not found)/i,
  /^Executor '[^']+'(?:\s+\([^)]+\))?\s+is disabled in Brawn Settings\b/i,
  /^Cannot resume job\b.*?\bis disabled in Brawn Settings\b/i,
  /^(?:Invalid|Unsupported) (?:default )?executor\b/i,
  /^Unknown agent profile\b/i,
  /^Invalid (?:role|phase|mode)\b/i,
  /^cwd (?:must be|does not exist)\b/i,
  /^Refusing to run executor directly in protected root directory:/i,
  /^(?:timeout_sec|idle_timeout_sec|max_consecutive_errors|max_turns|allowed_paths) must be\b/i,
  /^(?:Cannot create (?:a Git )?worktree|git worktree add failed:)/i,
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
  if (error instanceof ActiveDependsOnError) {
    throw new HttpError(409, error.message);
  }
  if (error instanceof Error && !isSystemOrProgrammingError(error)) {
    const message = error.message.trim();
    if (message && /^Cannot dispatch task while upstream depends_on\b/i.test(message)) {
      throw new HttpError(409, message);
    }
    if (message && TASK_DOMAIN_ERROR_PATTERNS.some((pattern) => pattern.test(message))) {
      throw new HttpError(400, message);
    }
  }
  throw error;
}

export { asString, isRecord };

export function daemonOrigin(req: IncomingMessage): string {
  const port = daemonPort(req);
  return port > 0 ? `http://127.0.0.1:${port}` : "";
}

export function daemonPort(req: IncomingMessage): number {
  const socketPort = Number(req.socket?.localPort);
  if (Number.isInteger(socketPort) && socketPort > 0) return socketPort;
  const match = String(req.headers.host ?? "").match(/:(\d+)$/);
  const parsed = match ? Number(match[1]) : 0;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/** Extract normalized origin host id from body or `X-Brawn-Host` header. */
export function hostIdFromRequest(req: IncomingMessage, body?: Dict | null): string | null {
  const fromBody = body
    ? pickString(body, "origin_host", "originHost", "host_id", "hostId", "host")
    : null;
  if (fromBody) return fromBody.toLowerCase();
  const rawHeader = req.headers["x-brawn-host"];
  const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const trimmed = asString(headerVal).toLowerCase();
  return trimmed || null;
}

/** Resolve the adapter for a specific host id from `deps.registry`, falling back to `deps.adapter`. */
export function resolveRequestAdapter(
  deps: DaemonServerDeps,
  hostId?: string | null,
): HostAdapter {
  const id = asString(hostId).toLowerCase();
  if (id) {
    const found = deps.registry?.get(id);
    if (found) return found;
  }
  return deps.adapter;
}

/** Shared options builder for update-check, self-upgrade, dismiss, and migration. */
export function buildUpdaterOptions(
  stateDir: string,
  pluginRoot: string | undefined,
  version: string | undefined,
  hooks: DaemonUpdaterHooks | undefined,
  env: Record<string, string | undefined>,
) {
  return {
    stateDir,
    pluginRoot: hooks?.pluginRoot ?? pluginRoot,
    currentVersion: hooks?.currentVersion ?? version ?? SERVER_VERSION,
    platform: hooks?.platform,
    homeDir: hooks?.homeDir ?? env.HOME ?? env.USERPROFILE ?? undefined,
    configPath: hooks?.configPath,
    now: hooks?.now,
    fetchImpl: hooks?.fetchImpl,
    releaseApiUrl: hooks?.releaseApiUrl,
    env,
  };
}

/** Validate an incoming conversation id before it reaches job/wake state. */
export function conversationIdFrom(value: unknown): string | null {
  return normalizeConversationId(asString(value));
}

export function pickBody(body: Dict, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = body[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

export function pickString(body: Dict, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = asString(body[key]);
    if (value) return value;
  }
  return null;
}

/** Parse a request payload with a Zod schema, mapping validation failures to HTTP 400. */
export function parseBody<T>(schema: z.ZodMiniType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new HttpError(400, result.error.issues[0]?.message ?? "invalid request body");
  return result.data;
}

/** Pre-normalize body aliases in declared priority order, falling through nullish, empty, or invalid first aliases. */
export function aliasSchema<T extends z.ZodMiniType>(
  aliases: Record<string, readonly string[]>,
  schema: T,
): z.ZodMiniType<z.infer<T>> {
  const shape = (schema as { def?: { shape?: Record<string, z.ZodMiniType> } }).def?.shape;
  return z.pipe(
    z.transform((raw): any => {
      const body = isRecord(raw) ? raw : {};
      const out: Dict = { ...body };
      for (const [target, keys] of Object.entries(aliases)) {
        const fieldSchema = shape?.[target];
        let matched = false;
        if (fieldSchema) {
          for (const key of keys) {
            const candidate = body[key];
            if (candidate === undefined || candidate === null) continue;
            const parsed = fieldSchema.safeParse(candidate);
            if (parsed.success && parsed.data !== null && parsed.data !== undefined) {
              out[target] = candidate;
              matched = true;
              break;
            }
          }
        }
        if (!matched) {
          const fallback = pickBody(body, ...keys);
          if (fallback !== undefined) out[target] = fallback;
        }
      }
      return out;
    }),
    schema,
  );
}

export const zTrimmed = z.pipe(z.transform((v) => asString(v) || null), z.nullable(z.string()));
export const zConversationId = z.pipe(z.transform((v) => conversationIdFrom(v)), z.nullable(z.string()));
export const zFlag = z.pipe(z.transform((v) => v === true), z.boolean());
export const zStringList = z.pipe(
  z.transform((v) => (Array.isArray(v) ? v.map(String) : null)),
  z.nullable(z.array(z.string())),
);
export const zOptionalInt = z.pipe(
  z.transform((v) =>
    typeof v === "number"
      ? Number.isFinite(v) ? Math.trunc(v) : null
      : typeof v === "string" && /^[+-]?\d+$/.test(v.trim()) ? Number.parseInt(v.trim(), 10) : null,
  ),
  z.nullable(z.int()),
);
export const zBoundedReason = z.pipe(
  z.transform((v) => asString(v) || null),
  z.nullable(z.string().check(z.maxLength(500, { error: "reason must be at most 500 characters" }))),
);
export const zNumberOr = (fallback: number) => z.pipe(z.transform((v) => numberFrom(v, fallback)), z.number());

/** Clamp a user-supplied integer option to its supported range. */
export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  return Math.min(max, Math.max(min, Math.trunc(numberFrom(value, fallback))));
}

export function nowSeconds(deps: DaemonServerDeps): number {
  const value = deps.manager.now?.();
  return typeof value === "number" && Number.isFinite(value) ? value : Date.now() / 1000;
}

/** Reconcile one job record against live process/log evidence. */
export function reconciledMeta(manager: JobManager, meta: Dict): Dict {
  try {
    const reconcile = (manager as unknown as { reconcileLiveness?: (record: Dict) => Dict }).reconcileLiveness;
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
      .filter((meta) => ACTIVE_TASK_STATUSES.has(statusText(meta.status)));
  } catch {
    return [];
  }
}

export function activeJobCount(manager: JobManager): number {
  return reconciledActiveJobs(manager).length;
}

function sendBody(res: ServerResponse, status: number, contentType: string, body: string): void {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  sendBody(res, status, "application/json; charset=utf-8", `${JSON.stringify(payload)}\n`);
}

export function sendText(
  res: ServerResponse,
  status: number,
  body: string,
  contentType = "text/plain; charset=utf-8",
): void {
  sendBody(res, status, contentType, body);
}

/** Read and parse a bounded JSON request body. */
export async function readJsonBody(req: IncomingMessage, limit = DEFAULT_BODY_LIMIT_BYTES): Promise<Dict> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "request body is too large");
    chunks.push(buffer);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "request body is not valid JSON");
  }
  if (!isRecord(parsed)) throw new HttpError(400, "request body must be a JSON object");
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
export function resyncSidebarTitle(deps: DaemonServerDeps, conversationId?: string | null): void {
  if (!getHostCapabilities(deps.adapter).supportsSidebarTitle) return;
  const id = asString(conversationId);
  void syncConversationTitles(deps.manager, deps.adapter, {
    conversationIds: id ? [id] : [],
    gapMs: 0,
    flush: true,
  }).catch(() => undefined);
}

/** Reject a mutation that explicitly claims another conversation's or project's task. */
export function assertMutationScope(meta: Dict, body: Dict): string | null {
  const requestedConversation = conversationIdFrom(pickBody(body, "conversation_id", "origin_conversation_id"));
  const targetConversation = asString(meta.origin_conversation_id);
  if (requestedConversation && targetConversation && requestedConversation !== targetConversation) {
    throw new HttpError(403, "task belongs to a different conversation");
  }
  const requestedProject = pickString(body, "project_root", "projectRoot");
  const targetProject = asString(meta.project_root);
  if (requestedProject && targetProject && path.resolve(requestedProject) !== path.resolve(targetProject)) {
    throw new HttpError(403, "task belongs to a different project");
  }
  return requestedConversation;
}

export function findTask(manager: JobManager, jobId: string): Dict | null {
  try {
    return manager.loadAllMetas().find((meta) => meta.job_id === jobId) ?? null;
  } catch {
    return null;
  }
}

export function numberFrom(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Hook guards emit Unix seconds; browser/host payloads may emit milliseconds. */
export function normalizeHookTimestamp(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed < 1e12 ? parsed * 1000 : parsed;
}

export function requireMethod(ctx: RouteContext, method: string): void {
  if (ctx.req.method !== method) throw new HttpError(405, `method ${ctx.req.method ?? "?"} not allowed`);
}

export function requireAuthorized(ctx: RouteContext): void {
  const auth = { token: ctx.deps.token, sidecarToken: ctx.deps.sidecarToken };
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
