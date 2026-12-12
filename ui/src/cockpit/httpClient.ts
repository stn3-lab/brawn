/**
 * Browser transport for the Daemon HTTP + SSE API.
 *
 * Two hosting modes share one contract:
 *
 * - `sidecar`: Antigravity injects `/preload.js`, which defines
 *   `window.sidecar`. REST calls go through `window.sidecar.fetch` (the SDK
 *   attaches `X-Sidecar-Token`) and host-only actions use the sidecar API.
 * - `standalone`: a normal browser tab authenticates with the HttpOnly
 *   `geminiron_session` cookie, so plain same-origin `fetch` is enough.
 *
 * `EventSource` always authenticates through that cookie. The session
 * bootstrap is posted before the stream opens, so no token ever appears in a
 * URL.
 */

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
  id: number;
  type: string;
  timestamp: string;
  conversation_id?: string;
  project_root?: string;
  data: unknown;
}

export interface EventStreamHandlers {
  onEvent: (event: DaemonEvent) => void;
  onOpen?: () => void;
  onError?: () => void;
}

export interface EventStream {
  close: () => void;
  key: string;
}

export type EventSourceFactory = (url: string) => EventSource;

export interface EventFilter {
  conversationId?: string | null;
  projectRoot?: string | null;
}

export interface TelemetryRequest {
  action: string;
  conversation_id?: string | null;
  project_root?: string | null;
  limit?: number;
  before_step?: number;
  step_index?: number;
  job_id?: string;
}

/**
 * Data channel consumed by the Trajectory and Statistics tabs. The views stay
 * transport-agnostic; this contract is the only seam they need.
 */
export interface TelemetrySource {
  readonly available: boolean;
  trajectory(request: TelemetryRequest): Promise<unknown>;
  trajectoryStep(request: TelemetryRequest): Promise<unknown>;
  trajectoryExecutor(request: TelemetryRequest): Promise<unknown>;
  stats(request: TelemetryRequest): Promise<unknown>;
}

export interface SendInstructionResult {
  delivered: boolean;
  copied: boolean;
}

export interface HttpDaemonClientOptions {
  fetchImpl?: typeof fetch;
  sidecar?: SidecarApi | null;
  eventSourceFactory?: EventSourceFactory;
  /** Base delay for bounded SSE reconnect backoff (tests use a small value). */
  reconnectBaseMs?: number;
  /** Hard ceiling for one REST request so the UI can never spin forever. */
  requestTimeoutMs?: number;
  /** Tiny ceiling for the optional host workspace probe at boot. */
  workspaceProbeTimeoutMs?: number;
}

type Json = Record<string, unknown>;

const STATE_PATH = "/api/state/cockpit";
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_WORKSPACE_PROBE_TIMEOUT_MS = 150;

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

export class HttpDaemonClient implements TelemetrySource {
  readonly mode: UiMode;
  readonly capabilities: UiCapabilities;
  private readonly sidecar: SidecarApi | null;
  private readonly fetchImpl: typeof fetch;
  private readonly eventSourceFactory: EventSourceFactory | null;
  private readonly reconnectBaseMs: number;
  private readonly requestTimeoutMs: number;
  private readonly workspaceProbeTimeoutMs: number;
  /** Captured once because the URL bar is scrubbed right after construction. */
  private readonly sidecarUiToken: string;
  /** Advances on every live `workspace-change` push. */
  private workspacePushGeneration = 0;
  private workspaceUnsubscribe: (() => void) | null = null;
  private workspaceHandlers = new Set<(projectRoot: string) => void>();
  private readonly activeStreams = new Set<EventStream>();
  private conversation = "";
  private workspaceRoot = "";
  private ready = false;

  constructor(options: HttpDaemonClientOptions = {}) {
    this.sidecar = options.sidecar === undefined ? asSidecar() : options.sidecar;
    this.mode = this.sidecar ? "sidecar" : "standalone";
    this.fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch.bind(globalThis) : fetch);
    this.eventSourceFactory =
      options.eventSourceFactory ??
      (typeof EventSource === "function"
        ? (url: string) => new EventSource(url)
        : null);
    this.reconnectBaseMs = Math.max(1, options.reconnectBaseMs ?? 1_000);
    this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.workspaceProbeTimeoutMs = Math.max(
      1,
      options.workspaceProbeTimeoutMs ?? DEFAULT_WORKSPACE_PROBE_TIMEOUT_MS,
    );
    const sidecarContext = Boolean(this.sidecar) || hasSidecarHostGlobals();
    this.sidecarUiToken = sidecarContext ? readSidecarUiToken() : "";
    if (sidecarContext) scrubSidecarTokenFromUrl();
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
    this.conversation = typeof conversationId === "string" ? conversationId.trim() : "";
  }

  get projectRoot(): string {
    return this.workspaceRoot;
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
   * Establish the HttpOnly session cookie before opening the SSE stream.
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

  disconnect(): void {
    for (const stream of [...this.activeStreams]) stream.close();
    this.activeStreams.clear();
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

  state(args: Record<string, unknown> = {}): Promise<Json> {
    return this.json<Json>(`${STATE_PATH}${queryString(args)}`);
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

  async taskActionList(action: string, body: Json = {}): Promise<Json> {
    return this.post<Json>(`/api/actions/${action}`, body);
  }

  settings(patch: Json): Promise<Json> {
    return this.post<Json>("/api/settings", { settings: patch });
  }

  resetSettings(): Promise<Json> {
    return this.post<Json>("/api/settings", { reset: true });
  }

  /** Subscribe to the scoped Daemon stream; cookies authenticate the stream. */
  subscribeEvents(filter: EventFilter, handlers: EventStreamHandlers): EventStream {
    const key = `${filter.conversationId ?? ""}|${filter.projectRoot ?? ""}`;
    const factory = this.eventSourceFactory;
    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const scheduleReconnect = (): void => {
      if (closed || reconnectTimer !== undefined) return;
      const delay = Math.min(30_000, this.reconnectBaseMs * 2 ** attempt);
      attempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void connect();
      }, delay);
    };

    const connect = async (): Promise<void> => {
      if (closed || !factory) return;
      if (attempt > 0) {
        // The session cookie may have expired while the tab was hidden.
        try {
          await this.connect();
        } catch {
          scheduleReconnect();
          return;
        }
      }
      if (closed) return;
      const next = factory(
        `/api/events${queryString({
          conversation_id: filter.conversationId,
          project_root: filter.projectRoot,
          // EventSource cannot attach X-Sidecar-Token. If the sidecar iframe
          // partitions/blocks cookies (SafeContentFrame/blob:), the query token
          // is the last auth path that still works.
          token: this.mode === "sidecar" ? this.sidecarQueryToken() : "",
        })}`,
      );
      source = next;
      const dispatch = (event: MessageEvent): void => {
        try {
          handlers.onEvent(JSON.parse(String(event.data)) as DaemonEvent);
        } catch {
          // A malformed frame must not tear the stream down.
        }
      };
      for (const type of ["task", "pending", "brain", "settings", "snapshot"]) {
        next.addEventListener(type, dispatch as EventListener);
      }
      next.onopen = () => {
        if (closed) return;
        attempt = 0;
        handlers.onOpen?.();
      };
      next.onerror = () => {
        next.close();
        if (closed) return;
        handlers.onError?.();
        scheduleReconnect();
      };
    };

    void connect();
    const stream: EventStream = {
      key,
      close: () => {
        closed = true;
        if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
        source?.close();
        source = null;
        this.activeStreams.delete(stream);
      },
    };
    this.activeStreams.add(stream);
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

  async trajectory(request: TelemetryRequest): Promise<unknown> {
    return this.json(
      `/api/trajectory${queryString({
        conversation_id: request.conversation_id,
        project_root: request.project_root,
        limit: request.limit,
        before_step: request.before_step,
      })}`,
    );
  }

  trajectoryStep(request: TelemetryRequest): Promise<unknown> {
    return this.json(
      `/api/trajectory/step${queryString({
        conversation_id: request.conversation_id,
        step_index: request.step_index,
      })}`,
    );
  }

  trajectoryExecutor(request: TelemetryRequest): Promise<unknown> {
    return this.json(
      `/api/trajectory/executor${queryString({ job_id: request.job_id })}`,
    );
  }

  async stats(request: TelemetryRequest): Promise<unknown> {
    const stats = await this.json<Json>(
      `/api/stats${queryString({
        conversation_id: request.conversation_id,
        project_root: request.project_root,
      })}`,
    );
    return { stats };
  }
}

export function describeTransportError(error: unknown): string {
  return errorMessage(error);
}
