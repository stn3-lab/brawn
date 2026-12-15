// Loopback HTTP proxy for handoff-deferred Daemon instances.

import * as http from "node:http";

import type { DaemonMetadata } from "../types";
import { DEFAULT_PROXY_TIMEOUT_MS, sendJson, type RouteContext } from "./shared";

export function proxyToHandoff(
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

