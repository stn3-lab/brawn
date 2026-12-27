// Declarative zero-dependency HTTP route table for the local Brawn Daemon.
//
// Each domain owns its own handler file (`tasks.ts`, `cockpit.ts`,
// `settings.ts`, `actions.ts`, `sidecar.ts`, `static.ts`, `handoff.ts`).

import type { IncomingMessage, ServerResponse } from "node:http";

import { getHostCapabilities } from "../../adapters/types";
import {
  constantTimeTokenEqual,
  handleBrowserSessionBootstrap,
  isLoopbackAddress,
  presentedDaemonToken,
  presentedSidecarToken,
  sessionCookie,
} from "../auth";
import { handleActions, handleHookEvent, handleMcpReady, handleShutdown } from "./actions";
import {
  handleBenchmark,
  handleCockpitState,
  handleDiagnostics,
  handleOpenCockpit,
} from "./cockpit";
import { proxyToHandoff } from "./handoff";
import { handleSettings } from "./settings";
import {
  HttpError,
  daemonOrigin,
  requireAuthorized,
  sendJson,
  type DaemonServerDeps,
  type RouteContext,
} from "./shared";
import { handleSidecarRoute } from "./sidecar";
import { healthPayload, servePreload, serveStaticUi } from "./static";
import {
  handleMergeBatch,
  handleTasks,
  handleTasksCollection,
  handleWaitTasks,
} from "./tasks";

type RouteParams = Record<string, string>;
type RouteHandler = (ctx: RouteContext, params: RouteParams) => void | Promise<void>;

interface RouteEntry {
  methods: readonly string[] | "*";
  pattern: string;
  handler: RouteHandler;
}

function decodeParam(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function matchPattern(pattern: string, pathname: string): RouteParams | null {
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -2);
    return pathname === prefix || pathname.startsWith(`${prefix}/`) ? {} : null;
  }
  if (!pattern.includes(":")) {
    return pathname === pattern ? {} : null;
  }
  const patternParts = pattern.split("/");
  const pathParts = pathname.split("/");
  if (patternParts.length !== pathParts.length) return null;
  const params: RouteParams = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const expected = patternParts[i];
    const actual = pathParts[i];
    if (expected.startsWith(":")) {
      if (!actual) return null;
      params[expected.slice(1)] = decodeParam(actual);
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

function requiresAuth(normalizedPath: string): boolean {
  if (normalizedPath === "/_sidecar" || normalizedPath.startsWith("/_sidecar/")) {
    return true;
  }
  return (
    (normalizedPath === "/api" || normalizedPath.startsWith("/api/")) &&
    normalizedPath !== "/api/health"
  );
}

const ROUTES: readonly RouteEntry[] = [
  { methods: "*", pattern: "/preload.js", handler: (ctx) => servePreload(ctx) },
  {
    methods: "*",
    pattern: "/favicon.ico",
    handler: (ctx) => {
      ctx.res.statusCode = 204;
      ctx.res.end();
    },
  },
  {
    methods: ["GET"],
    pattern: "/api/health",
    handler: (ctx) => sendJson(ctx.res, 200, healthPayload(ctx.deps)),
  },
  {
    methods: ["POST"],
    pattern: "/_sidecar/*",
    handler: async (ctx) => {
      const handled = await handleSidecarRoute(ctx, ctx.url.pathname);
      if (!handled) sendJson(ctx.res, 404, { ok: false, error: "not found" });
    },
  },
  {
    methods: ["POST"],
    pattern: "/api/auth/session",
    handler: (ctx) => {
      const presented =
        presentedDaemonToken(ctx.req, ctx.url) ||
        presentedSidecarToken(ctx.req, ctx.url);
      if (
        !constantTimeTokenEqual(presented, ctx.deps.token) &&
        !constantTimeTokenEqual(presented, ctx.deps.sidecarToken ?? "")
      ) {
        throw new HttpError(401, "unauthorized");
      }
      ctx.res.setHeader("Set-Cookie", sessionCookie(presented));
      sendJson(ctx.res, 200, {
        ok: true,
        mode: ctx.deps.mode,
        host_adapter: ctx.deps.adapter.name,
        host_capabilities: getHostCapabilities(ctx.deps.adapter),
        daemon_origin: daemonOrigin(ctx.req),
      });
    },
  },
  {
    methods: ["GET"],
    pattern: "/api/events",
    handler: (ctx) => {
      ctx.res.setHeader("Connection", "Upgrade");
      ctx.res.setHeader("Upgrade", "websocket");
      sendJson(ctx.res, 426, { ok: false, error: "WebSocket upgrade required" });
    },
  },
  { methods: ["POST"], pattern: "/api/daemon/shutdown", handler: (ctx) => handleShutdown(ctx) },
  { methods: ["GET"], pattern: "/api/state/cockpit", handler: (ctx) => handleCockpitState(ctx) },
  { methods: ["POST"], pattern: "/api/cockpit/open", handler: (ctx) => handleOpenCockpit(ctx) },
  { methods: ["GET", "POST"], pattern: "/api/tasks", handler: (ctx) => handleTasksCollection(ctx) },
  { methods: ["POST"], pattern: "/api/tasks/wait", handler: (ctx) => handleWaitTasks(ctx) },
  { methods: ["POST"], pattern: "/api/tasks/merge-batch", handler: (ctx) => handleMergeBatch(ctx) },
  {
    methods: ["GET"],
    pattern: "/api/tasks/:id",
    handler: (ctx, p) => handleTasks(ctx, { jobId: p.id, action: null }),
  },
  {
    methods: ["GET"],
    pattern: "/api/tasks/:id/details",
    handler: (ctx, p) => handleTasks(ctx, { jobId: p.id, action: "details" }),
  },
  {
    methods: ["POST"],
    pattern: "/api/tasks/:id/:action",
    handler: (ctx, p) => handleTasks(ctx, { jobId: p.id, action: p.action }),
  },
  { methods: ["GET"], pattern: "/api/benchmark", handler: (ctx) => handleBenchmark(ctx) },
  { methods: ["GET"], pattern: "/api/diagnostics", handler: (ctx) => handleDiagnostics(ctx) },
  {
    methods: ["GET", "POST", "PATCH"],
    pattern: "/api/settings",
    handler: (ctx) => handleSettings(ctx),
  },
  {
    methods: ["POST"],
    pattern: "/api/actions/:action",
    handler: (ctx, p) => handleActions(ctx, p.action),
  },
  { methods: ["POST"], pattern: "/api/host/hook-event", handler: (ctx) => handleHookEvent(ctx) },
  { methods: ["POST"], pattern: "/api/v1/host/mcp-ready", handler: (ctx) => handleMcpReady(ctx) },
  { methods: ["POST"], pattern: "/api/host/mcp-ready", handler: (ctx) => handleMcpReady(ctx) },
];

/** Route one Daemon HTTP request through the declarative route table. */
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

  const ctx: RouteContext = { deps, req, res, url };
  const auth = { token: deps.token, sidecarToken: deps.sidecarToken };

  if (pathname === "/" || pathname.startsWith("/assets/")) {
    const bootstrap = handleBrowserSessionBootstrap(req, res, url, auth, deps.mode);
    if (bootstrap === "redirected") return;
    if (serveStaticUi(ctx, pathname)) return;
  }

  const normalizedPath = pathname.replace(/\/+$/, "") || "/";

  if (
    deps.handoff &&
    pathname.startsWith("/api/") &&
    normalizedPath !== "/api/health"
  ) {
    requireAuthorized(ctx);
    await proxyToHandoff(ctx, deps.handoff);
    return;
  }

  if (requiresAuth(normalizedPath)) {
    requireAuthorized(ctx);
  }

  const method = (req.method ?? "GET").toUpperCase();
  let pathMatched = false;
  for (const route of ROUTES) {
    const params = matchPattern(route.pattern, normalizedPath);
    if (params === null) continue;
    pathMatched = true;
    if (route.methods === "*" || route.methods.includes(method)) {
      await route.handler(ctx, params);
      return;
    }
  }

  if (pathMatched) {
    throw new HttpError(405, "method not allowed");
  }
  sendJson(ctx.res, 404, { ok: false, error: "not found" });
}
