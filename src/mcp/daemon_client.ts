// Loopback HTTP client for the single-instance Brawn Daemon.

import {
  ensureDaemonRunning,
  type EnsureDaemonOptions,
  type LifecycleFetch,
} from "../daemon/lifecycle";
import type { DaemonMetadata } from "../daemon/types";
import { resolveStateDir } from "../shared/constants";

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown> }>;

export interface DaemonClientOptions {
  dataDir?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  ensureDaemon?: (options: EnsureDaemonOptions) => Promise<DaemonMetadata>;
  requestTimeoutMs?: number;
  startupTimeoutMs?: number;
}

export class DaemonUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonUnavailableError";
  }
}

export class DaemonHttpError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(`Daemon request failed (HTTP ${status}): ${detail}`);
    this.name = "DaemonHttpError";
    this.status = status;
    this.detail = detail;
  }
}

function connectionCode(error: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

function isConnectionFailure(error: unknown): boolean {
  const code = connectionCode(error);
  if (["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"].includes(code ?? "")) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /fetch failed|ECONNREFUSED|socket hang up|connection refused/i.test(message);
}

/**
 * A retry is safe when the request either never reached a listener
 * (`ECONNREFUSED`) or is idempotent (`GET`). A reset/close after connect on a
 * POST may already have been accepted, so retrying would duplicate work.
 */
function shouldRetry(method: "GET" | "POST", error: unknown): boolean {
  if (connectionCode(error) === "ECONNREFUSED") return true;
  return method === "GET" && isConnectionFailure(error);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const message = typeof reason === "string" && reason ? reason : "Operation aborted";
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signals: ReadonlyArray<AbortSignal | undefined>,
): Promise<T> {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (active.length === 0) return promise;
  const alreadyAborted = active.find((signal) => signal.aborted);
  if (alreadyAborted) {
    promise.catch(() => {});
    return Promise.reject(abortError(alreadyAborted.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      for (const signal of active) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const onAbort = (): void => {
      cleanup();
      promise.catch(() => {});
      const source = active.find((signal) => signal.aborted);
      reject(abortError(source?.reason));
    };
    for (const signal of active) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function queryString(params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  return search.size > 0 ? `?${search.toString()}` : "";
}

/** Typed loopback client with one transparent re-discovery after a restart. */
export const DISPATCH_REQUEST_TIMEOUT_MS = 120_000;

export class DaemonClient {
  private readonly dataDir: string;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: FetchLike;
  private readonly ensureDaemon: (options: EnsureDaemonOptions) => Promise<DaemonMetadata>;
  private readonly usesDefaultEnsureDaemon: boolean;
  private readonly requestTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly shutdownController = new AbortController();
  private metadata: DaemonMetadata | null = null;

  constructor(options: DaemonClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.dataDir = options.dataDir ?? resolveStateDir(this.env);
    this.fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
    this.usesDefaultEnsureDaemon = options.ensureDaemon === undefined;
    this.ensureDaemon = options.ensureDaemon ?? ensureDaemonRunning;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 8_000;
  }

  get closed(): boolean {
    return this.shutdownController.signal.aborted;
  }

  /** Abort all in-flight daemon requests and reject subsequent calls. */
  close(reason?: unknown): void {
    if (!this.shutdownController.signal.aborted) {
      this.shutdownController.abort(reason ?? new Error("Brawn Daemon client closed"));
    }
  }

  private isAborted(externalSignal?: AbortSignal): boolean {
    return this.shutdownController.signal.aborted || externalSignal?.aborted === true;
  }

  private createLinkedAbort(
    timeoutMs: number | undefined,
    externalSignals: ReadonlyArray<AbortSignal | undefined>,
  ): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController();
    const sources = [this.shutdownController.signal, ...externalSignals].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );

    const abortedSource = sources.find((signal) => signal.aborted);
    if (abortedSource) {
      controller.abort(abortedSource.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      for (const signal of sources) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const onAbort = (): void => {
      const source = sources.find((signal) => signal.aborted);
      cleanup();
      controller.abort(source?.reason);
    };

    for (const signal of sources) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs !== undefined) {
      const ms = Math.max(1, timeoutMs);
      timer = setTimeout(() => {
        cleanup();
        controller.abort(new Error(`Daemon request timed out after ${ms}ms`));
      }, ms);
      timer.unref?.();
    }

    return { signal: controller.signal, cleanup };
  }

  private createLifecycleFetch(externalSignal?: AbortSignal): LifecycleFetch {
    const baseFetch = fetch as unknown as LifecycleFetch;
    return async (input, init) => {
      const { signal, cleanup } = this.createLinkedAbort(undefined, [externalSignal, init?.signal]);
      try {
        return await raceWithAbort(baseFetch(input, { ...init, signal }), [signal]);
      } finally {
        cleanup();
      }
    };
  }

  /** Discover the Daemon once and reuse its port/token. */
  async ensure(signal?: AbortSignal): Promise<DaemonMetadata> {
    if (this.isAborted(signal)) {
      throw new DaemonUnavailableError("Brawn Daemon request aborted");
    }
    if (this.metadata !== null) return this.metadata;
    try {
      const discovered = await raceWithAbort(
        this.ensureDaemon({
          dataDir: this.dataDir,
          mode: "standalone",
          env: this.env,
          startupTimeoutMs: this.startupTimeoutMs,
          ...(this.usesDefaultEnsureDaemon
            ? { fetchImpl: this.createLifecycleFetch(signal) }
            : {}),
        }),
        [this.shutdownController.signal, signal],
      );
      if (this.isAborted(signal)) {
        throw new DaemonUnavailableError("Brawn Daemon request aborted");
      }
      this.metadata = discovered;
      return discovered;
    } catch (error) {
      if (error instanceof DaemonUnavailableError) throw error;
      throw new DaemonUnavailableError(`Brawn Daemon is unavailable: ${errorText(error)}`);
    }
  }

  async request<T>(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
    externalSignal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<T> {
    let lastFailure: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.isAborted(externalSignal)) {
        throw new DaemonUnavailableError("Brawn Daemon request aborted");
      }
      const metadata = await this.ensure(externalSignal);
      if (this.isAborted(externalSignal)) {
        throw new DaemonUnavailableError("Brawn Daemon request aborted");
      }
      const { signal, cleanup } = this.createLinkedAbort(
        timeoutMs ?? this.requestTimeoutMs,
        [externalSignal],
      );
      let response: Awaited<ReturnType<FetchLike>>;
      let text: string;
      try {
        try {
          response = await raceWithAbort(
            this.fetchImpl(`http://127.0.0.1:${metadata.port}${path}`, {
              method,
              headers: {
                Authorization: `Bearer ${metadata.token}`,
                ...(body === undefined ? {} : { "Content-Type": "application/json" }),
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              signal,
            }),
            [signal],
          );
        } catch (error) {
          lastFailure = error;
          if (this.isAborted(externalSignal)) {
            throw new DaemonUnavailableError("Brawn Daemon request aborted");
          }
          if (attempt === 0 && shouldRetry(method, error)) {
            this.metadata = null;
            continue;
          }
          throw new DaemonUnavailableError(`Brawn Daemon request failed: ${errorText(error)}`);
        }
        try {
          text = await raceWithAbort(response.text(), [signal]);
        } catch (error) {
          lastFailure = error;
          if (this.isAborted(externalSignal)) {
            throw new DaemonUnavailableError("Brawn Daemon request aborted");
          }
          if (attempt === 0 && method === "GET") {
            this.metadata = null;
            continue;
          }
          throw new DaemonUnavailableError(
            `Brawn Daemon response was interrupted: ${errorText(error)}`,
          );
        }
      } finally {
        cleanup();
      }
      if (!response.ok) throw new DaemonHttpError(response.status, text.trim() || "no response body");
      try {
        return (text.trim() ? JSON.parse(text) : {}) as T;
      } catch {
        throw new DaemonUnavailableError("Brawn Daemon returned a non-JSON response");
      }
    }
    throw new DaemonUnavailableError(`Brawn Daemon became unreachable: ${errorText(lastFailure)}`);
  }

  get(
    path: string,
    query: Record<string, unknown> = {},
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    return this.request("GET", `${path}${queryString(query)}`, undefined, signal, timeoutMs);
  }

  post(
    path: string,
    body: Record<string, unknown> = {},
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    return this.request("POST", path, body, signal, timeoutMs);
  }
}
