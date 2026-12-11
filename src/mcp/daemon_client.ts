// Loopback HTTP client for the single-instance GeminIron Daemon.

import { ensureDaemonRunning, type EnsureDaemonOptions } from "../daemon/lifecycle";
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

function queryString(params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  return search.size > 0 ? `?${search.toString()}` : "";
}

/** Typed loopback client with one transparent re-discovery after a restart. */
export class DaemonClient {
  private readonly dataDir: string;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: FetchLike;
  private readonly ensureDaemon: (options: EnsureDaemonOptions) => Promise<DaemonMetadata>;
  private readonly requestTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private metadata: DaemonMetadata | null = null;

  constructor(options: DaemonClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.dataDir = options.dataDir ?? resolveStateDir(this.env);
    this.fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
    this.ensureDaemon = options.ensureDaemon ?? ensureDaemonRunning;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 8_000;
  }

  /** Discover the Daemon once and reuse its port/token. */
  async ensure(): Promise<DaemonMetadata> {
    if (this.metadata !== null) return this.metadata;
    try {
      this.metadata = await this.ensureDaemon({
        dataDir: this.dataDir,
        mode: "standalone",
        env: this.env,
        startupTimeoutMs: this.startupTimeoutMs,
      });
      return this.metadata;
    } catch (error) {
      throw new DaemonUnavailableError(`GeminIron Daemon is unavailable: ${errorText(error)}`);
    }
  }

  async request<T>(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    let lastFailure: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const metadata = await this.ensure();
      const signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(Math.max(1, this.requestTimeoutMs))
          : undefined;
      let response: Awaited<ReturnType<FetchLike>>;
      try {
        response = await this.fetchImpl(`http://127.0.0.1:${metadata.port}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${metadata.token}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal,
        });
      } catch (error) {
        lastFailure = error;
        if (attempt === 0 && shouldRetry(method, error)) {
          this.metadata = null;
          continue;
        }
        throw new DaemonUnavailableError(`GeminIron Daemon request failed: ${errorText(error)}`);
      }
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        lastFailure = error;
        if (attempt === 0 && method === "GET") {
          this.metadata = null;
          continue;
        }
        throw new DaemonUnavailableError(
          `GeminIron Daemon response was interrupted: ${errorText(error)}`,
        );
      }
      if (!response.ok) throw new DaemonHttpError(response.status, text.trim() || "no response body");
      try {
        return (text.trim() ? JSON.parse(text) : {}) as T;
      } catch {
        throw new DaemonUnavailableError("GeminIron Daemon returned a non-JSON response");
      }
    }
    throw new DaemonUnavailableError(`GeminIron Daemon became unreachable: ${errorText(lastFailure)}`);
  }

  get(path: string, query: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.request("GET", `${path}${queryString(query)}`);
  }

  post(path: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.request("POST", path, body);
  }
}
