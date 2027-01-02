/**
 * Browser transport for the Daemon HTTP + WebSocket API.
 *
 * Two hosting modes share one contract:
 *
 * - `sidecar`: Antigravity injects `/preload.js`, which defines
 *   `window.sidecar`. REST calls go through `window.sidecar.fetch` (the SDK
 *   attaches `X-Sidecar-Token`) and host-only actions use the sidecar API.
 * - `standalone`: a normal browser tab authenticates with the HttpOnly
 *   `brawn_session` cookie, so plain same-origin `fetch` is enough.
 *
 * The session bootstrap is posted before the socket opens. Standalone tabs
 * authenticate the socket with that cookie; a sidecar frame also appends its
 * in-memory UI token so cookie partitioning cannot break real-time updates.
 */

import { normalizeHostCapabilities } from "./contract/settings";
import type { CockpitHostCapabilities } from "./contract/types";

export type UiMode = "sidecar" | "standalone";

export interface UiCapabilities {
  message: boolean;
  serverTools: boolean;
  updateModelContext: boolean;
}

export interface SidecarApi {
  fetch: typeof fetch;
  conversationId?: string | null;
  getWorkspaceUris?: () => Promise<string[]>;
  onWorkspaceChange?: (handler: (uris: string[]) => void) => (() => void) | void;
  agent?: {
    sendMessage?: (message: string, conversationId?: string | null) => unknown;
  };
  ui?: {
    toggleAuxPane?: (request: Record<string, unknown>) => unknown;
    setTabTitle?: (title: string) => unknown;
  };
}

declare global {
  interface Window {
    sidecar?: SidecarApi;
    /** Host-injected search string for SafeContentFrame/blob documents. */
    __ANTIGRAVITY_SIDECAR_SEARCH__?: string;
    /** Host-injected bootstrap config with the sidecar UI token. */
    __ANTIGRAVITY_SIDECAR_CONFIG__?: { token?: string } | null;
  }
}

export interface DaemonEvent {
  id?: number;
  type: string;
  timestamp?: string;
  conversation_id?: string;
  project_root?: string;
  data: unknown;
}

export type EventStreamStatus =
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "polling";

export interface EventStreamHandlers {
  onEvent: (event: DaemonEvent) => void;
  onOpen?: () => void;
  onError?: () => void;
  onStatusChange?: (status: EventStreamStatus) => void;
}

export interface EventStream {
  close: () => void;
  key: string;
  /** Verify socket liveness (e.g. after visibilitychange/online/OS sleep) and reconnect if stale. */
  checkHealth?: (options?: { force?: boolean }) => void;
}

export interface CockpitWebSocket {
  readonly readyState?: number;
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  send?(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => CockpitWebSocket;

export interface EventFilter {
  conversationId?: string | null;
  projectRoot?: string | null;
}

export interface SendInstructionResult {
  delivered: boolean;
  copied: boolean;
}

export interface HttpDaemonClientOptions {
  fetchImpl?: typeof fetch;
  sidecar?: SidecarApi | null;
  webSocketFactory?: WebSocketFactory;
  /** Explicit Daemon origin for opaque/sandboxed documents. */
  daemonBaseUrl?: string;
  /** Base delay for bounded WebSocket reconnect backoff (tests use a small value). */
  reconnectBaseMs?: number;
  /** Hard ceiling for one REST request so the UI can never spin forever. */
  requestTimeoutMs?: number;
  /** Tiny ceiling for the optional host workspace probe at boot. */
  workspaceProbeTimeoutMs?: number;
  /** Max idle time before a wake/visibility health check treats a WS as stale. */
  wsStaleMs?: number;
  /** Max time to wait for a pong reply to a wake liveness probe before reconnecting. */
  wsPingTimeoutMs?: number;
}

type Json = Record<string, unknown>;

const STATE_PATH = "/api/state/cockpit";
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_WORKSPACE_PROBE_TIMEOUT_MS = 150;
export const DEFAULT_WS_STALE_MS = 30_000;
export const DEFAULT_WS_PING_TIMEOUT_MS = 2_500;

export const SIDECAR_BRIDGE_UNAVAILABLE = "Sidecar host bridge unavailable";

/** Antigravity injects these only inside a sidecar frame. */
function hasSidecarHostGlobals(): boolean {
  if (typeof window === "undefined") return false;
  if (
    window.__ANTIGRAVITY_SIDECAR_CONFIG__ &&
    typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === "object"
  ) {
    return true;
  }
  const injectedSearch = window.__ANTIGRAVITY_SIDECAR_SEARCH__;
  return typeof injectedSearch === "string" && injectedSearch.trim() !== "";
}

/** Read the Sidecar UI token once, before any URL scrub. */
function readSidecarUiToken(): string {
  if (typeof window === "undefined") return "";
  const injected = window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token;
  if (typeof injected === "string" && injected.trim()) return injected.trim();
  return sidecarTokenFromSearch(
    window.__ANTIGRAVITY_SIDECAR_SEARCH__ ?? window.location?.search ?? "",
  );
}

/** Keep every other query parameter while removing `token` from the URL bar. */
function scrubSidecarTokenFromUrl(): void {
  if (typeof window === "undefined") return;
  const location = window.location;
  if (!location?.search) return;
  const params = new URLSearchParams(location.search);
  if (!params.has("token")) return;
  params.delete("token");
  const query = params.toString();
  const next = `${location.pathname || "/"}${query ? `?${query}` : ""}${location.hash || ""}`;
  try {
    window.history?.replaceState(window.history.state ?? null, "", next);
  } catch {
    // `blob:`, sandboxed, and opaque origins can reject history mutations.
  }
}

/** Read `token` from a URL search string without requiring a real `window`. */
export function sidecarTokenFromSearch(
  search: string | null | undefined,
): string {
  const raw = typeof search === "string" ? search.trim() : "";
  if (!raw) return "";
  const normalized = raw.startsWith("?") ? raw : `?${raw}`;
  try {
    return new URLSearchParams(normalized).get("token") ?? "";
  } catch {
    return "";
  }
}

function readStandaloneUrlContext(): { conversationId: string; hostHint: string } {
  if (typeof window === "undefined") return { conversationId: "", hostHint: "" };
  const raw = typeof window.location?.search === "string" ? window.location.search.trim() : "";
  if (!raw) return { conversationId: "", hostHint: "" };
  try {
    const params = new URLSearchParams(raw.startsWith("?") ? raw : `?${raw}`);
    const conversationId = (
      params.get("conversation_id") ??
      params.get("conversationId") ??
      ""
    ).trim();
    const hostHint = (
      params.get("host") ??
      params.get("host_id") ??
      ""
    ).trim().toLowerCase();
    return { conversationId, hostHint };
  } catch {
    return { conversationId: "", hostHint: "" };
  }
}

function asSidecar(): SidecarApi | null {
  if (typeof window === "undefined") return null;
  const candidate = window.sidecar;
  return candidate && typeof candidate.fetch === "function" ? candidate : null;
}

/** Convert a `file://` workspace URI into the local path the Daemon scopes by. */
export function fileUriToPath(uri: string): string | null {
  if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
  try {
    const parsed = new URL(uri);
    let pathname = decodeURIComponent(parsed.pathname);
    // Windows file URIs arrive as /C:/work/repo.
    if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
    const trimmed = pathname.replace(/\/+$/, "");
    return trimmed || null;
  } catch {
    return null;
  }
}

function queryString(params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

function originFrom(value: string | null | undefined): string | null {
  if (!value) return null;
  const unwrapped = value.startsWith("blob:") ? value.slice(5) : value;
  try {
    const parsed = new URL(unwrapped);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.host ? `${parsed.protocol}//${parsed.host}` : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the WebSocket URL from an explicit Daemon base, the page origin, the
 * blob URL's inner origin, or `document.baseURI`. Returns null instead of
 * fabricating a port-less fallback that would hammer port 80 forever.
 */
function webSocketUrl(path: string, daemonBaseUrl: string): string | null {
  const candidates: Array<string | null | undefined> = [daemonBaseUrl];
  if (typeof window !== "undefined") {
    candidates.push(window.location?.origin, window.location?.href);
  }
  if (typeof document !== "undefined") {
    candidates.push(document.baseURI);
  }
  let origin: string | null = null;
  for (const candidate of candidates) {
    origin = originFrom(candidate);
    if (origin) break;
  }
  if (!origin) return null;
  try {
    const url = new URL(path, origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Copy text without a host bridge; resolves false when the browser refuses. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the textarea selection path.
  }
  if (typeof document === "undefined") return false;
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  } catch {
    return false;
  }
}

export class HttpDaemonClient {
  readonly mode: UiMode;
  readonly capabilities: UiCapabilities;
  private readonly sidecar: SidecarApi | null;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: WebSocketFactory | null;
  private daemonBaseUrl: string;
  private readonly reconnectBaseMs: number;
  private readonly requestTimeoutMs: number;
  private readonly workspaceProbeTimeoutMs: number;
  private readonly wsStaleMs: number;
  private readonly wsPingTimeoutMs: number;
  /** Captured once because the URL bar is scrubbed right after construction. */
  private readonly sidecarUiToken: string;
  /** Advances on every live `workspace-change` push. */
  private workspacePushGeneration = 0;
  private workspaceUnsubscribe: (() => void) | null = null;
  private workspaceHandlers = new Set<(projectRoot: string) => void>();
  private readonly activeStreams = new Set<EventStream>();
  private readonly inFlightControllers = new Set<AbortController>();
  private stateAbortController: AbortController | null = null;
  private unloadListenersAttached = false;
  private readonly onUnloadAbort = (): void => {
    this.abortInFlight();
  };
  private conversation = "";
  private hostHint = "";
  private workspaceRoot = "";
  private ready = false;
  private serverHostCapabilities: CockpitHostCapabilities | undefined = undefined;

  constructor(options: HttpDaemonClientOptions = {}) {
    this.sidecar = options.sidecar === undefined ? asSidecar() : options.sidecar;
    this.mode = this.sidecar ? "sidecar" : "standalone";
    this.fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch.bind(globalThis) : fetch);
    this.webSocketFactory =
      options.webSocketFactory ??
      (typeof WebSocket === "function"
        ? (url: string) => new WebSocket(url)
        : null);
    this.daemonBaseUrl = typeof options.daemonBaseUrl === "string"
      ? options.daemonBaseUrl.trim()
      : "";
    this.reconnectBaseMs = Math.max(1, options.reconnectBaseMs ?? 1_000);
    this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.workspaceProbeTimeoutMs = Math.max(
      1,
      options.workspaceProbeTimeoutMs ?? DEFAULT_WORKSPACE_PROBE_TIMEOUT_MS,
    );
    this.wsStaleMs = Math.max(1, options.wsStaleMs ?? DEFAULT_WS_STALE_MS);
    this.wsPingTimeoutMs = Math.max(1, options.wsPingTimeoutMs ?? DEFAULT_WS_PING_TIMEOUT_MS);
    const sidecarContext = Boolean(this.sidecar) || hasSidecarHostGlobals();
    this.sidecarUiToken = sidecarContext ? readSidecarUiToken() : "";
    if (sidecarContext) {
      scrubSidecarTokenFromUrl();
    } else {
      const urlContext = readStandaloneUrlContext();
      if (urlContext.conversationId) {
        this.conversation = urlContext.conversationId;
      }
      if (urlContext.hostHint) {
        this.hostHint = urlContext.hostHint;
      }
    }
    this.capabilities = {
      serverTools: true,
      // The instruction action always has a fallback: copy the prompt.
      message: true,
      updateModelContext: this.mode === "sidecar",
    };
  }

  get available(): boolean {
    return this.ready;
  }

  get conversationId(): string {
    const live = this.sidecar?.conversationId;
    if (typeof live === "string" && live.trim()) this.conversation = live.trim();
    return this.conversation;
  }

  setConversation(conversationId: string | null | undefined): void {
    const next = typeof conversationId === "string" ? conversationId.trim() : "";
    if (next !== this.conversation && (this.conversation !== "" || next !== "")) {
      // Once the user switches away from the URL-seeded session, let the Daemon
      // resolve each newly focused conversation's own host_id.
      this.hostHint = "";
    }
    this.conversation = next;
  }

  get projectRoot(): string {
    return this.workspaceRoot;
  }

  /** Declarative host adapter capabilities returned by `/api/auth/session`, if present. */
  get hostCapabilities(): CockpitHostCapabilities | undefined {
    return this.serverHostCapabilities;
  }

  /**
   * Explicit host-contract diagnostic: Antigravity globals without
   * `window.sidecar` mean preload.js failed to install the bridge.
   */
  get hostBridgeError(): string {
    if (this.sidecar) return "";
    return hasSidecarHostGlobals() ? SIDECAR_BRIDGE_UNAVAILABLE : "";
  }

  /**
   * Establish the HttpOnly session cookie before opening the WebSocket stream.
   *
   * This deliberately never awaits `getWorkspaceUris()`: Antigravity's host
   * only settles that promise after a `workspace-change` push, which may never
   * arrive on a repeated aux-pane toggle. The workspace probe is bounded and
   * runs in the background so first paint is never held hostage.
   */
  async connect(): Promise<void> {
    const response = await this.request("/api/auth/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (!response.ok) {
      throw new Error(`session bootstrap failed (${response.status})`);
    }
    try {
      const payload = await response.json();
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const record = payload as Record<string, unknown>;
        if (!this.daemonBaseUrl) {
          const origin = originFrom(record.daemon_origin as string);
          if (origin) this.daemonBaseUrl = origin;
        }
        const rawHostId =
          typeof record.host_id === "string"
            ? record.host_id
            : typeof record.hostId === "string"
              ? record.hostId
              : typeof record.host_adapter === "string"
                ? record.host_adapter
                : typeof record.hostAdapter === "string"
                  ? record.hostAdapter
                  : undefined;
        const caps = normalizeHostCapabilities(
          record.host_capabilities ?? record.hostCapabilities,
          rawHostId,
        );
        if (caps) this.serverHostCapabilities = caps;
      }
    } catch {
      // Older daemons may omit origin or host_capabilities; defaults remain intact.
    }
    this.ready = true;
  }

  /**
   * Ask the host for its workspace URIs without blocking the panel.
   *
   * `getWorkspaceUris()` awaits the host's first `workspace-change` message
   * with no timeout of its own, so a missing push would hang forever. Race it
   * with a tiny ceiling and fall back to the non-blocking listener below.
   */
  async refreshWorkspaceFromHost(): Promise<void> {
    const probe = this.sidecar?.getWorkspaceUris;
    if (typeof probe !== "function") return;
    const generation = this.workspacePushGeneration;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), this.workspaceProbeTimeoutMs);
    });
    const pending = Promise.resolve()
      .then(() => probe.call(this.sidecar))
      .catch(() => [] as string[]);
    // The host promise may resolve after the boot race. Apply that late value
    // only if no live workspace push arrived in the meantime; a push is newer
    // truth and must win.
    void pending.then((uris) => {
      if (this.workspacePushGeneration !== generation) return;
      this.applyWorkspaceUris(uris);
    });
    try {
      const immediate = await Promise.race([pending, bounded]);
      if (this.workspacePushGeneration === generation) {
        this.applyWorkspaceUris(immediate);
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private applyWorkspaceUris(uris: unknown): void {
    const roots = (Array.isArray(uris) ? uris : [])
      .map((uri) => fileUriToPath(String(uri)))
      .filter((root): root is string => Boolean(root));
    const nextRoot = roots[0] ?? "";
    const changed = nextRoot !== this.workspaceRoot;
    if (nextRoot) this.workspaceRoot = nextRoot;
    // The host owns the active conversation: re-read it after a workspace
    // switch instead of interpreting URIs as conversation ids.
    const live = this.sidecar?.conversationId;
    if (typeof live === "string" && live.trim()) {
      this.conversation = live.trim();
    }
    if (!changed) return;
    for (const callback of [...this.workspaceHandlers]) {
      try {
        callback(this.workspaceRoot);
      } catch {
        // One listener must not break the others.
      }
    }
  }

  private sidecarQueryToken(): string {
    return this.sidecar ? this.sidecarUiToken : "";
  }

  onWorkspaceChange(handler: (projectRoot: string) => void): void {
    this.workspaceHandlers.add(handler);
    if (this.workspaceUnsubscribe || !this.sidecar?.onWorkspaceChange) return;
    try {
      const unsubscribe = this.sidecar.onWorkspaceChange((uris) => {
        this.workspacePushGeneration += 1;
        this.applyWorkspaceUris(uris);
      });
      if (typeof unsubscribe === "function") this.workspaceUnsubscribe = unsubscribe;
    } catch {
      // A host without workspace events still reconciles on a slow timer.
    }
  }

  offWorkspaceChange(handler: (projectRoot: string) => void): void {
    this.workspaceHandlers.delete(handler);
  }

  /** Abort every currently in-flight HTTP request (used on pagehide/beforeunload/disconnect). */
  abortInFlight(): void {
    this.abortStateRequests();
    for (const controller of [...this.inFlightControllers]) {
      try {
        controller.abort();
      } catch {
        // Already aborted.
      }
    }
    this.inFlightControllers.clear();
    this.syncUnloadListeners();
  }

  /** Abort any superseded or backgrounded `/api/state/cockpit` poll. */
  abortStateRequests(): void {
    const current = this.stateAbortController;
    this.stateAbortController = null;
    if (!current) return;
    try {
      current.abort();
    } catch {
      // Already aborted.
    }
  }

  private syncUnloadListeners(): void {
    const pageWindow = typeof window !== "undefined" ? window : null;
    if (!pageWindow) return;
    // Active WebSocket streams already listen on pagehide/beforeunload and
    // call `abortInFlight()`. Attach standalone unload listeners only while
    // requests are in flight without an active stream so we never leak or
    // overwrite listeners in minimal test shims.
    const shouldAttach =
      this.inFlightControllers.size > 0 && this.activeStreams.size === 0;
    if (shouldAttach && !this.unloadListenersAttached) {
      pageWindow.addEventListener?.("pagehide", this.onUnloadAbort as EventListener);
      pageWindow.addEventListener?.("beforeunload", this.onUnloadAbort as EventListener);
      this.unloadListenersAttached = true;
    } else if (!shouldAttach && this.unloadListenersAttached) {
      pageWindow.removeEventListener?.("pagehide", this.onUnloadAbort as EventListener);
      pageWindow.removeEventListener?.("beforeunload", this.onUnloadAbort as EventListener);
      this.unloadListenersAttached = false;
    }
  }

  disconnect(): void {
    this.abortInFlight();
    for (const stream of [...this.activeStreams]) stream.close();
    this.activeStreams.clear();
    this.syncUnloadListeners();
    this.workspaceUnsubscribe?.();
    this.workspaceUnsubscribe = null;
    this.workspaceHandlers.clear();
    this.ready = false;
  }

  private request(path: string, init: RequestInit = {}): Promise<Response> {
    const method = String(init.method ?? "GET").toUpperCase();
    let next = init;
    if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
      const headers: Record<string, string> =
        init.headers instanceof Headers
          ? Object.fromEntries(init.headers.entries())
          : { ...(init.headers as Record<string, string> | undefined) };
      const hasContentType = Object.keys(headers).some(
        (key) => key.toLowerCase() === "content-type",
      );
      if (!hasContentType) headers["Content-Type"] = "application/json";
      next = { ...init, headers };
    }

    // Bound every request. A host bridge that never settles (or a daemon that
    // stops answering) must reject and let the caller leave its loading state.
    const controller = new AbortController();
    this.inFlightControllers.add(controller);
    this.syncUnloadListeners();
    let detach: (() => void) | null = null;
    const external = init.signal;
    if (external) {
      if (external.aborted) {
        controller.abort();
      } else {
        const onAbort = (): void => controller.abort();
        external.addEventListener("abort", onAbort, { once: true });
        detach = () => external.removeEventListener("abort", onAbort);
      }
    }
    next = { ...next, signal: controller.signal };

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(`request timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);
    });
    const run = Promise.resolve().then(() =>
      this.sidecar
        ? (this.sidecar.fetch(path, next) as Promise<Response>)
        : this.fetchImpl(path, { credentials: "same-origin", ...next }),
    );

    return Promise.race([run, timeout])
      .catch((error: unknown) => {
        if (timedOut) {
          throw new Error(`request timed out after ${this.requestTimeoutMs}ms`);
        }
        throw error;
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer);
        detach?.();
        this.inFlightControllers.delete(controller);
        this.syncUnloadListeners();
      });
  }

  async json<T = Json>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.request(path, init);
    if (!response.ok) {
      let detail = "";
      try {
        detail = await response.text();
      } catch {
        detail = "";
      }
      throw new Error(detail.trim() || `request failed (${response.status})`);
    }
    return (await response.json()) as T;
  }

  post<T = Json>(path: string, body: unknown = {}): Promise<T> {
    return this.json<T>(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
  }

  state(args: Record<string, unknown> = {}, init: RequestInit = {}): Promise<Json> {
    // Single-flight `/api/state/cockpit`: abort any superseded in-flight poll
    // so concurrent polls can never pile up against HTTP/1.1's 6-socket cap.
    this.abortStateRequests();
    const controller = new AbortController();
    this.stateAbortController = controller;
    let detachExternal: (() => void) | null = null;
    const external = init.signal;
    if (external) {
      if (external.aborted) {
        controller.abort();
      } else {
        const onAbort = (): void => controller.abort();
        external.addEventListener("abort", onAbort, { once: true });
        detachExternal = () => external.removeEventListener("abort", onAbort);
      }
    }
    const effectiveArgs =
      this.hostHint && args.host === undefined && args.host_id === undefined
        ? { ...args, host: this.hostHint }
        : args;
    return this.json<Json>(`${STATE_PATH}${queryString(effectiveArgs)}`, {
      ...init,
      signal: controller.signal,
    }).finally(() => {
      detachExternal?.();
      if (this.stateAbortController === controller) {
        this.stateAbortController = null;
      }
    });
  }

  taskAction(action: string, jobId: string, body: Json = {}): Promise<Json> {
    const path =
      action === "merge_worktree"
        ? "merge"
        : action === "cleanup_worktree"
          ? "cleanup"
          : action;
    return this.post<Json>(`/api/tasks/${encodeURIComponent(jobId)}/${path}`, body);
  }

  taskDetails(jobId: string, query: Record<string, unknown> = {}): Promise<Json> {
    return this.json<Json>(
      `/api/tasks/${encodeURIComponent(jobId)}/details${queryString(query)}`,
    );
  }

  openTaskNative(
    jobId: string,
    mode: "open" | "command" = "open",
  ): Promise<Json> {
    return this.post<Json>(
      `/api/tasks/${encodeURIComponent(jobId)}/open-native`,
      { mode },
    );
  }

  retryTask(jobId: string, body: Json = {}): Promise<Json> {
    return this.post<Json>(
      `/api/tasks/${encodeURIComponent(jobId)}/retry`,
      body,
    );
  }

  openExecutorLogin(
    executor: string,
    mode: "open" | "command" = "open",
  ): Promise<Json> {
    return this.taskActionList("executor-login", { executor, mode });
  }

  async taskActionList(action: string, body: Json = {}): Promise<Json> {
    return this.post<Json>(`/api/actions/${action}`, body);
  }

  /**
   * Toggle per-session orchestration. The daemon echoes optional
   * `active_jobs_count` / `active_same_cwd_count` when pausing so the panel can
   * warn that running subagents stay alive in standby.
   */
  setSessionOrchestrationMode(
    conversationId: string,
    enabled: boolean,
  ): Promise<Json> {
    return this.post<Json>("/api/actions/session-mode", {
      conversation_id: conversationId,
      enabled,
    });
  }

  dismissOnboarding(kind: "onboarding" = "onboarding"): Promise<Json> {
    return this.post<Json>("/api/actions/onboarding-dismiss", { kind });
  }

  checkUpdate(force = true): Promise<Json> {
    return this.post<Json>("/api/actions/check-update", { force });
  }

  selfUpgrade(): Promise<Json> {
    return this.post<Json>("/api/actions/self-upgrade", {});
  }

  dismissUpdate(version: string): Promise<Json> {
    return this.post<Json>("/api/actions/dismiss-update", { version });
  }

  prepareMarketplaceMigration(marketplaceId?: string | null): Promise<Json> {
    return this.post<Json>("/api/actions/prepare-marketplace-migration", {
      ...(marketplaceId ? { marketplace_id: marketplaceId } : {}),
    });
  }

  diagnostics(): Promise<Json> {
    return this.json<Json>("/api/diagnostics");
  }

  openLogs(): Promise<Json> {
    return this.post<Json>("/api/actions/open-logs", {});
  }

  settings(patch: Json): Promise<Json> {
    return this.post<Json>("/api/settings", { settings: patch });
  }

  resetSettings(): Promise<Json> {
    return this.post<Json>("/api/settings", { reset: true });
  }

  /**
   * Subscribe to the scoped Daemon stream. The socket is same-origin and uses
   * the session cookie, plus the sidecar's in-memory token when present.
   */
  subscribeEvents(filter: EventFilter, handlers: EventStreamHandlers): EventStream {
    const key = `${filter.conversationId ?? ""}|${filter.projectRoot ?? ""}`;
    const factory = this.webSocketFactory;
    let closed = false;
    let pageSuspended = false;
    let unloading = false;
    let socket: CockpitWebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pongTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let lastEventId = 0;
    let openSeq = 0;
    let lastStatus: EventStreamStatus | null = null;
    let lastActivityAt = Date.now();

    const clearPongTimer = (): void => {
      if (pongTimer !== undefined) clearTimeout(pongTimer);
      pongTimer = undefined;
    };

    const emitStatus = (status: EventStreamStatus): void => {
      if (lastStatus === status) return;
      lastStatus = status;
      try {
        handlers.onStatusChange?.(status);
      } catch {
        // A throwing status listener must not break socket lifecycle.
      }
    };

    const clearReconnect = (): void => {
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    };

    const closeSocket = (code: number, reason: string): void => {
      clearPongTimer();
      const current = socket;
      socket = null;
      if (!current) return;
      try {
        current.close(code, reason);
      } catch {
        // The peer may already be gone.
      }
    };

    const scheduleReconnect = (): void => {
      if (closed || pageSuspended || unloading || reconnectTimer !== undefined) return;
      emitStatus("reconnecting");
      const delay = Math.min(30_000, this.reconnectBaseMs * 2 ** attempt);
      attempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void openSocket();
      }, delay);
    };

    const openSocket = async (): Promise<void> => {
      if (closed || pageSuspended || unloading) return;
      if (!factory) {
        emitStatus("polling");
        handlers.onError?.();
        return;
      }
      const seq = ++openSeq;
      if (attempt > 0) {
        // The session cookie may have expired while the tab was hidden.
        try {
          await this.connect();
        } catch {
          if (seq === openSeq) scheduleReconnect();
          return;
        }
      }
      // A hide/show flip or a second reconnect may have superseded this
      // continuation while the session bootstrap was pending.
      if (closed || pageSuspended || unloading || seq !== openSeq) return;
      const path = `/api/events${queryString({
        conversation_id: filter.conversationId,
        project_root: filter.projectRoot,
        token: this.mode === "sidecar" ? this.sidecarQueryToken() : "",
        last_event_id: lastEventId > 0 ? lastEventId : undefined,
      })}`;
      const target = webSocketUrl(path, this.daemonBaseUrl);
      if (!target) {
        // Opaque sidecar documents cannot open a WebSocket, but the REST
        // bridge still works. Poll instead of showing a scary offline alarm.
        emitStatus("polling");
        handlers.onError?.();
        return;
      }
      // Never leave a previous open/connecting socket behind.
      closeSocket(1000, "superseded");
      let next: CockpitWebSocket;
      try {
        next = factory(target);
      } catch {
        // A sandboxed WebView can reject the WebSocket constructor before it
        // ever opens. The session remains usable through HTTP polling.
        if (seq === openSeq && this.mode === "sidecar") emitStatus("polling");
        else if (seq === openSeq) scheduleReconnect();
        return;
      }
      socket = next;
      let errorSeen = false;

      next.onopen = () => {
        if (closed || next !== socket) return;
        attempt = 0;
        lastActivityAt = Date.now();
        clearPongTimer();
        emitStatus("connected");
        handlers.onOpen?.();
      };
      next.onmessage = (event: MessageEvent) => {
        if (closed || next !== socket) return;
        lastActivityAt = Date.now();
        clearPongTimer();
        let parsed: DaemonEvent | null = null;
        try {
          parsed = JSON.parse(String(event.data)) as DaemonEvent | null;
        } catch {
          // A malformed frame must not tear the socket down.
        }
        if (!parsed || typeof parsed.type !== "string") return;
        if (parsed.type === "pong") return;
        if (typeof parsed.id === "number" && parsed.id > lastEventId) {
          lastEventId = parsed.id;
        }
        try {
          handlers.onEvent(parsed);
        } catch {
          // A throwing listener must not break message dispatch.
        }
      };
      next.onerror = () => {
        if (closed || next !== socket) return;
        errorSeen = true;
        clearPongTimer();
        handlers.onError?.();
        try {
          next.close();
        } catch {
          // Closing an already-failed socket is harmless.
        }
        scheduleReconnect();
      };
      next.onclose = () => {
        if (next !== socket) return;
        socket = null;
        clearPongTimer();
        if (closed || pageSuspended || unloading) return;
        if (!errorSeen) handlers.onError?.();
        scheduleReconnect();
      };
    };

    const forceReconnect = (reason: string): void => {
      if (closed || pageSuspended || unloading) return;
      clearReconnect();
      attempt = 0;
      closeSocket(1000, reason);
      void openSocket();
    };

    const checkHealth = (options: { force?: boolean } = {}): void => {
      if (closed || pageSuspended || unloading) return;
      const current = socket;
      const readyState = current && typeof current.readyState === "number" ? current.readyState : null;
      const socketClosed =
        current === null ||
        (readyState !== null && readyState !== 1) ||
        lastStatus === "reconnecting" ||
        lastStatus === "disconnected";
      if (socketClosed) {
        forceReconnect("stale-reconnect");
        return;
      }
      const idleMs = Date.now() - lastActivityAt;
      const isStale = idleMs >= this.wsStaleMs;
      if (!options.force && !isStale) return;
      if (typeof current.send === "function") {
        if (pongTimer !== undefined) return;
        try {
          current.send(JSON.stringify({ type: "ping" }));
        } catch {
          forceReconnect("stale-reconnect");
          return;
        }
        pongTimer = setTimeout(() => {
          pongTimer = undefined;
          if (closed || pageSuspended || unloading || socket !== current) return;
          forceReconnect("ping-timeout");
        }, this.wsPingTimeoutMs);
        return;
      }
      if (isStale || options.force) {
        forceReconnect("stale-reconnect");
      }
    };

    const pageWindow = typeof window !== "undefined" ? window : null;
    const addPageListener = (type: string, listener: () => void): void => {
      pageWindow?.addEventListener?.(type, listener as EventListener);
    };
    const removePageListener = (type: string, listener: () => void): void => {
      pageWindow?.removeEventListener?.(type, listener as EventListener);
    };
    const suspendForPage = (reason: "pagehide" | "beforeunload"): void => {
      if (closed) return;
      if (reason === "beforeunload") unloading = true;
      else if (pageSuspended || unloading) return;
      if (!unloading) pageSuspended = true;
      openSeq += 1;
      clearReconnect();
      this.abortInFlight();
      closeSocket(1000, reason);
      emitStatus("disconnected");
    };
    const resumeAfterPage = (): void => {
      if (closed || unloading || !pageSuspended) return;
      pageSuspended = false;
      void openSocket();
    };
    const onPageHide = (): void => suspendForPage("pagehide");
    const onBeforeUnload = (): void => suspendForPage("beforeunload");
    const onPageShow = (): void => resumeAfterPage();
    addPageListener("pagehide", onPageHide);
    addPageListener("beforeunload", onBeforeUnload);
    addPageListener("pageshow", onPageShow);

    void openSocket();
    const stream: EventStream = {
      key,
      checkHealth,
      close: () => {
        closed = true;
        openSeq += 1;
        clearReconnect();
        clearPongTimer();
        removePageListener("pagehide", onPageHide);
        removePageListener("beforeunload", onBeforeUnload);
        removePageListener("pageshow", onPageShow);
        closeSocket(1000, "client closed");
        emitStatus("disconnected");
        this.activeStreams.delete(stream);
        this.syncUnloadListeners();
      },
    };
    this.activeStreams.add(stream);
    this.syncUnloadListeners();
    return stream;
  }

  /** Host-only instruction: send in the sidecar, copy in a browser. */
  async sendInstruction(text: string): Promise<SendInstructionResult> {
    const agent = this.sidecar?.agent;
    if (agent?.sendMessage) {
      try {
        await Promise.resolve(agent.sendMessage(text, this.conversationId || null));
        return { delivered: true, copied: false };
      } catch {
        // Fall through to the copy fallback.
      }
    }
    const copied = await copyText(text);
    return { delivered: false, copied };
  }

  async toggleAuxPane(request: Record<string, unknown>): Promise<boolean> {
    const toggle = this.sidecar?.ui?.toggleAuxPane;
    if (!toggle) return false;
    try {
      await Promise.resolve(toggle(request));
      return true;
    } catch {
      return false;
    }
  }

  async setTabTitle(title: string): Promise<void> {
    const setter = this.sidecar?.ui?.setTabTitle;
    if (!setter) return;
    try {
      await Promise.resolve(setter(title));
    } catch {
      // Tab decoration is cosmetic.
    }
  }
}

export function describeTransportError(error: unknown): string {
  return errorMessage(error);
}
