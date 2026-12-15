// Hono-backed HTTP route table for the local Brawn Daemon.
//
// Each domain owns its own handler file (`tasks.ts`, `cockpit.ts`,
// `settings.ts`, `actions.ts`, `sidecar.ts`, `static.ts`, `handoff.ts`).
// Hono provides declarative path matching and error propagation while keeping
// zero native dependencies and full streaming/cookie parity with Node's HTTP server.

import type { IncomingMessage, ServerResponse } from "node:http";
import { Hono } from "hono";

import {
  constantTimeTokenEqual,
  handleBrowserSessionBootstrap,
  isLoopbackAddress,
  presentedDaemonToken,
  presentedSidecarToken,
  sessionCookie,
} from "../auth";
import { handleActions, handleHookEvent, handleShutdown } from "./actions";
import {
  handleCockpitState,
  handleStats,
  handleTrajectory,
  handleTrajectoryExecutor,
  handleTrajectoryStep,
} from "./cockpit";
import { proxyToHandoff } from "./handoff";
import { handleSettings } from "./settings";
import {
  HttpError,
  daemonOrigin,
  requireAuthorized,
  requireMethod,
  sendJson,
  taskRoute,
  type DaemonServerDeps,
  type RouteContext,
} from "./shared";
import { handleSidecarRoute } from "./sidecar";
import { healthPayload, servePreload, serveStaticUi } from "./static";
import { handleTasks, handleTasksCollection } from "./tasks";

interface DaemonHonoEnv {
  Bindings: {
    ctx: RouteContext;
  };
}

function createDaemonApp(): Hono<DaemonHonoEnv> {
  const app = new Hono<DaemonHonoEnv>();
  const ok = () => new Response(null, { status: 204 });

  app.all("/preload.js", (c) => {
    servePreload(c.env.ctx);
    return ok();
  });

  app.all("/favicon.ico", (c) => {
    c.env.ctx.res.statusCode = 204;
    c.env.ctx.res.end();
    return ok();
  });

  app.all("/api/health", (c) => {
    sendJson(c.env.ctx.res, 200, healthPayload(c.env.ctx.deps));
    return ok();
  });

  app.all("/_sidecar/*", async (c) => {
    const ctx = c.env.ctx;
    requireAuthorized(ctx);
    const handled = await handleSidecarRoute(ctx, ctx.url.pathname);
    if (!handled) {
      sendJson(ctx.res, 404, { ok: false, error: "not found" });
    }
    return ok();
  });

  app.all("/api/auth/session", (c) => {
    const ctx = c.env.ctx;
    requireAuthorized(ctx);
    requireMethod(ctx, "POST");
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
      daemon_origin: daemonOrigin(ctx.req),
    });
    return ok();
  });

  app.all("/api/events", (c) => {
    const ctx = c.env.ctx;
    requireAuthorized(ctx);
    requireMethod(ctx, "GET");
    ctx.res.setHeader("Connection", "Upgrade");
    ctx.res.setHeader("Upgrade", "websocket");
    sendJson(ctx.res, 426, {
      ok: false,
      error: "WebSocket upgrade required",
    });
    return ok();
  });

  app.all("/api/daemon/shutdown", async (c) => {
    requireAuthorized(c.env.ctx);
    await handleShutdown(c.env.ctx);
    return ok();
  });

  app.all("/api/state/cockpit", async (c) => {
    requireAuthorized(c.env.ctx);
    await handleCockpitState(c.env.ctx);
    return ok();
  });

  app.all("/api/tasks", async (c) => {
    requireAuthorized(c.env.ctx);
    await handleTasksCollection(c.env.ctx);
    return ok();
  });

  app.all("/api/tasks/*", async (c) => {
    const ctx = c.env.ctx;
    requireAuthorized(ctx);
    const task = taskRoute(ctx.url.pathname);
    if (task === null) {
      sendJson(ctx.res, 404, { ok: false, error: "not found" });
      return ok();
    }
    await handleTasks(ctx, task);
    return ok();
  });

  app.all("/api/trajectory", (c) => {
    requireAuthorized(c.env.ctx);
    handleTrajectory(c.env.ctx);
    return ok();
  });

  app.all("/api/trajectory/step", (c) => {
    requireAuthorized(c.env.ctx);
    handleTrajectoryStep(c.env.ctx);
    return ok();
  });

  app.all("/api/trajectory/executor", (c) => {
    requireAuthorized(c.env.ctx);
    handleTrajectoryExecutor(c.env.ctx);
    return ok();
  });

  app.all("/api/stats", (c) => {
    requireAuthorized(c.env.ctx);
    handleStats(c.env.ctx);
    return ok();
  });

  app.all("/api/settings", async (c) => {
    requireAuthorized(c.env.ctx);
    await handleSettings(c.env.ctx);
    return ok();
  });

  app.all("/api/actions/*", async (c) => {
    const ctx = c.env.ctx;
    requireAuthorized(ctx);
    await handleActions(ctx, ctx.url.pathname);
    return ok();
  });

  app.all("/api/host/hook-event", async (c) => {
    requireAuthorized(c.env.ctx);
    await handleHookEvent(c.env.ctx);
    return ok();
  });

  app.notFound((c) => {
    const ctx = c.env.ctx;
    if (ctx.url.pathname.startsWith("/api/")) {
      requireAuthorized(ctx);
    }
    sendJson(ctx.res, 404, { ok: false, error: "not found" });
    return ok();
  });

  app.onError((error) => {
    throw error;
  });

  return app;
}

const daemonApp = createDaemonApp();

/** Route one Daemon HTTP request through the modular Hono router. */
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
    const bootstrap = handleBrowserSessionBootstrap(
      req,
      res,
      url,
      auth,
      deps.mode,
    );
    if (bootstrap === "redirected") return;
    if (serveStaticUi(ctx, pathname)) return;
  }

  if (
    deps.handoff &&
    pathname.startsWith("/api/") &&
    pathname !== "/api/health"
  ) {
    requireAuthorized(ctx);
    await proxyToHandoff(ctx, deps.handoff);
    return;
  }

  const method = req.method ?? "GET";
  const request = new Request(url.toString(), { method });
  await daemonApp.fetch(request, { ctx });
}
