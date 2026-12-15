// Hono-backed HTTP route table for the local Brawn Daemon.
//
// Each domain owns its own handler file (`tasks.ts`, `cockpit.ts`,
// `settings.ts`, `actions.ts`, `sidecar.ts`, `static.ts`, `handoff.ts`).
// Hono provides declarative path matching and error propagation while keeping
// zero native dependencies and full streaming/cookie parity with Node's HTTP server.

import type { IncomingMessage, ServerResponse } from "node:http";
import { Hono } from "hono";

import { getHostCapabilities } from "../../adapters/types";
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
  handleBenchmark,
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
  sendJson,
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
  const app = new Hono<DaemonHonoEnv>({ strict: false });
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

  app.use("/_sidecar/*", async (c, next) => {
    requireAuthorized(c.env.ctx);
    await next();
  });

  app.use("/api/*", async (c, next) => {
    const pathname = c.env.ctx.url.pathname.replace(/\/+$/, "") || "/";
    if (pathname !== "/api/health") {
      requireAuthorized(c.env.ctx);
    }
    await next();
  });

  app.get("/api/health", (c) => {
    sendJson(c.env.ctx.res, 200, healthPayload(c.env.ctx.deps));
    return ok();
  });

  app.post("/_sidecar/*", async (c) => {
    const ctx = c.env.ctx;
    const handled = await handleSidecarRoute(ctx, ctx.url.pathname);
    if (!handled) {
      sendJson(ctx.res, 404, { ok: false, error: "not found" });
    }
    return ok();
  });

  app.post("/api/auth/session", (c) => {
    const ctx = c.env.ctx;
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
    return ok();
  });

  app.get("/api/events", (c) => {
    const ctx = c.env.ctx;
    ctx.res.setHeader("Connection", "Upgrade");
    ctx.res.setHeader("Upgrade", "websocket");
    sendJson(ctx.res, 426, {
      ok: false,
      error: "WebSocket upgrade required",
    });
    return ok();
  });

  app.post("/api/daemon/shutdown", async (c) => {
    await handleShutdown(c.env.ctx);
    return ok();
  });

  app.get("/api/state/cockpit", async (c) => {
    await handleCockpitState(c.env.ctx);
    return ok();
  });

  app.get("/api/tasks", async (c) => {
    await handleTasksCollection(c.env.ctx);
    return ok();
  });

  app.post("/api/tasks", async (c) => {
    await handleTasksCollection(c.env.ctx);
    return ok();
  });

  app.get("/api/tasks/:id", async (c) => {
    await handleTasks(c.env.ctx, { jobId: c.req.param("id"), action: null });
    return ok();
  });

  app.get("/api/tasks/:id/details", async (c) => {
    await handleTasks(c.env.ctx, { jobId: c.req.param("id"), action: "details" });
    return ok();
  });

  app.post("/api/tasks/:id/:action", async (c) => {
    await handleTasks(c.env.ctx, {
      jobId: c.req.param("id"),
      action: c.req.param("action"),
    });
    return ok();
  });

  app.get("/api/trajectory", (c) => {
    handleTrajectory(c.env.ctx);
    return ok();
  });

  app.get("/api/trajectory/step", (c) => {
    handleTrajectoryStep(c.env.ctx);
    return ok();
  });

  app.get("/api/trajectory/executor", (c) => {
    handleTrajectoryExecutor(c.env.ctx);
    return ok();
  });

  app.get("/api/stats", (c) => {
    handleStats(c.env.ctx);
    return ok();
  });

  app.get("/api/benchmark", (c) => {
    handleBenchmark(c.env.ctx);
    return ok();
  });

  app.get("/api/settings", async (c) => {
    await handleSettings(c.env.ctx);
    return ok();
  });

  app.on(["POST", "PATCH"], "/api/settings", async (c) => {
    await handleSettings(c.env.ctx);
    return ok();
  });

  app.post("/api/actions/:action", async (c) => {
    await handleActions(c.env.ctx, c.req.param("action"));
    return ok();
  });

  app.post("/api/host/hook-event", async (c) => {
    await handleHookEvent(c.env.ctx);
    return ok();
  });

  // Existing paths answer unsupported methods with 405 instead of 404.
  for (const path of [
    "/_sidecar/*",
    "/api/health",
    "/api/auth/session",
    "/api/events",
    "/api/daemon/shutdown",
    "/api/state/cockpit",
    "/api/tasks",
    "/api/tasks/:id",
    "/api/tasks/:id/:action",
    "/api/trajectory",
    "/api/trajectory/step",
    "/api/trajectory/executor",
    "/api/stats",
    "/api/benchmark",
    "/api/settings",
    "/api/actions/:action",
    "/api/host/hook-event",
  ]) {
    app.all(path, () => {
      throw new HttpError(405, "method not allowed");
    });
  }

  app.notFound((c) => {
    sendJson(c.env.ctx.res, 404, { ok: false, error: "not found" });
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
