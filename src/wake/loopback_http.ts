// Direct loopback HTTP used by cockpit and wake probes.
//
// Node's core http/https clients never consult proxy environment variables, so
// routing loopback traffic through them avoids corporate proxy interception
// even when a host or runtime enables environment-proxy support for `fetch`.

import * as http from "node:http";
import * as https from "node:https";

import {
  isLoopbackHost,
  normalizeLoopbackUrl,
} from "../adapters/agy/platform_discovery";

const DEFAULT_LOOPBACK_TIMEOUT_MS = 15_000;

export interface LoopbackRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface LoopbackResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

function absoluteUrl(value: string): string {
  const normalized = normalizeLoopbackUrl(value);
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(normalized)
    ? normalized
    : `http://${normalized}`;
}

/**
 * Loopback HTTPS often uses a self-signed certificate. Disable verification
 * only for verified loopback hosts; remote hosts keep the default validation.
 */
export function loopbackTlsOptions(target: URL): { rejectUnauthorized?: boolean } {
  if (target.protocol !== "https:") return {};
  return isLoopbackHost(target.hostname) ? { rejectUnauthorized: false } : {};
}

/** Node's socket APIs take IPv6 literals without URL-style brackets. */
function requestHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "");
}

/** Perform one loopback request without any proxy layer. */
export function loopbackRequest(
  url: string | URL,
  init: LoopbackRequestInit = {},
): Promise<LoopbackResponse> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(absoluteUrl(url instanceof URL ? url.toString() : url));
    } catch (error) {
      reject(error);
      return;
    }
    const transport = target.protocol === "https:" ? https : http;
    const body =
      typeof init.body === "string" || Buffer.isBuffer(init.body)
        ? init.body
        : undefined;
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (body !== undefined && headers["Content-Length"] === undefined) {
      headers["Content-Length"] = String(Buffer.byteLength(body));
    }
    let settled = false;
    const finish = (error: Error | null, response?: LoopbackResponse): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else if (response) resolve(response);
    };
    const request = transport.request(
      {
        protocol: target.protocol,
        hostname: requestHostname(target.hostname),
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method: init.method ?? "GET",
        headers,
        ...loopbackTlsOptions(target),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = response.statusCode ?? 0;
          finish(null, {
            ok: status >= 200 && status < 300,
            status,
            statusText: response.statusMessage ?? "",
            headers: response.headers,
            text: async () => text,
            json: async () => JSON.parse(text),
          });
        });
        response.on("error", (error) => finish(error));
      },
    );

    const timeoutMs =
      typeof init.timeoutMs === "number" && init.timeoutMs > 0
        ? init.timeoutMs
        : DEFAULT_LOOPBACK_TIMEOUT_MS;
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`loopback request timed out after ${timeoutMs}ms`));
    });
    request.on("error", (error) => finish(error));

    if (init.signal) {
      if (init.signal.aborted) {
        request.destroy(new Error("loopback request aborted"));
      } else {
        init.signal.addEventListener(
          "abort",
          () => request.destroy(new Error("loopback request aborted")),
          { once: true },
        );
      }
    }

    if (body !== undefined) request.write(body);
    request.end();
  });
}
