// Static UI serving, /preload.js shim, health payload, and auto-open panel helpers.

import * as fs from "node:fs";
import * as path from "node:path";

import { getHostCapabilities } from "../../adapters/types";
import { getBackendBuildInfo } from "../../shared/build_info";
import { PLUGIN_ROOT } from "../../shared/constants";
import {
  hasActiveJobForConversation,
  isConversationPanelOpen,
} from "../../shared/panel_pill";
import { resolveAutoOpenPanel } from "../../shared/settings";
import {
  DAEMON_VERSION_FALLBACK,
  HttpError,
  MIME_TYPES,
  activeJobCount,
  sendText,
  type DaemonServerDeps,
  type Dict,
  type RouteContext,
} from "./shared";

function uiDirectory(deps: DaemonServerDeps): string {
  return deps.uiDir ?? path.join(PLUGIN_ROOT, "dist", "ui");
}

export function serveStaticUi(ctx: RouteContext, pathname: string): boolean {
  if (ctx.req.method !== "GET" && ctx.req.method !== "HEAD") return false;
  const root = path.resolve(uiDirectory(ctx.deps));
  const relative = pathname === "/" ? "side-panel.html" : pathname.replace(/^\/+/, "");
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    throw new HttpError(400, "malformed asset path");
  }
  const target = path.resolve(root, decoded);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new HttpError(403, "asset path escapes the UI directory");
  }
  let contents: Buffer;
  try {
    contents = fs.readFileSync(target);
  } catch {
    if (pathname === "/") {
      ctx.res.setHeader("X-Content-Type-Options", "nosniff");
      sendText(
        ctx.res,
        503,
        "Brawn UI bundle is not built yet. Run `npm run build:ui` and restart the Daemon.\n",
        "text/plain; charset=utf-8",
      );
      return true;
    }
    throw new HttpError(404, "not found");
  }
  ctx.res.statusCode = 200;
  ctx.res.setHeader(
    "Content-Type",
    MIME_TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream",
  );
  ctx.res.setHeader("X-Content-Type-Options", "nosniff");
  ctx.res.setHeader("Cache-Control", pathname === "/" ? "no-store" : "public, max-age=60");
  ctx.res.end(ctx.req.method === "HEAD" ? undefined : contents);
  return true;
}

function preloadFile(deps: DaemonServerDeps): string | null {
  const env = deps.manager.environment?.() ?? process.env;
  const configured =
    deps.preloadPath ??
    process.env.BRAWN_PRELOAD_PATH ??
    deps.adapter.resolveSidecarConfig?.(env).preloadPath ??
    null;
  return configured && configured.trim() ? configured.trim() : null;
}

export function servePreload(ctx: RouteContext): void {
  if (ctx.req.method !== "GET" && ctx.req.method !== "HEAD") {
    throw new HttpError(405, "method not allowed");
  }
  ctx.res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  ctx.res.setHeader("X-Content-Type-Options", "nosniff");
  ctx.res.setHeader("Cache-Control", "no-store");
  if (ctx.deps.mode === "sidecar") {
    const target = preloadFile(ctx.deps);
    if (!target) {
      throw new HttpError(404, "Host sidecar preload.js is unavailable");
    }
    try {
      const body = fs.readFileSync(target);
      ctx.res.statusCode = 200;
      ctx.res.end(ctx.req.method === "HEAD" ? undefined : body);
      return;
    } catch {
      throw new HttpError(404, "Host sidecar preload.js is unavailable");
    }
  }
  ctx.res.statusCode = 200;
  const shim =
    'window.__BRAWN_DAEMON__ = { mode: "standalone" };\n';
  ctx.res.end(ctx.req.method === "HEAD" ? undefined : shim);
}

/** Effective auto-panel toggle; a settings read failure keeps the default on. */
export function autoOpenPanelEnabled(deps: DaemonServerDeps): boolean {
  try {
    const env = deps.manager.environment?.() ?? process.env;
    return resolveAutoOpenPanel(deps.manager.stateDir, { env });
  } catch {
    return true;
  }
}

/** Sidecar pill state echoed on a dispatch response; null for other modes. */
export function panelPillMetadata(deps: DaemonServerDeps, conversationId: string): Dict | null {
  if (deps.mode !== "sidecar") return null;
  try {
    const panelOpen =
      (Boolean(conversationId) &&
        (deps.eventBus?.isConversationConnected(conversationId) ?? false)) ||
      isConversationPanelOpen(conversationId, deps.manager.stateDir);
    const activeJobs = hasActiveJobForConversation(
      conversationId,
      deps.manager.stateDir,
    );
    return {
      mode: "sidecar",
      panel_open: panelOpen,
      active_jobs: activeJobs,
      should_inject: autoOpenPanelEnabled(deps) && activeJobs && !panelOpen,
    };
  } catch {
    return { mode: "sidecar", panel_open: false, active_jobs: false, should_inject: false };
  }
}

export function healthPayload(deps: DaemonServerDeps): Dict {
  const buildInfo = getBackendBuildInfo();
  return {
    ok: true,
    pid: process.pid,
    version: deps.version ?? DAEMON_VERSION_FALLBACK,
    ...(buildInfo.build_id ? { build_id: buildInfo.build_id } : {}),
    mode: deps.mode,
    host_adapter: deps.adapter.name,
    host_capabilities: getHostCapabilities(deps.adapter),
    uptime_ms: Math.max(0, Date.now() - (deps.startedAt ?? Date.now())),
    active_jobs: activeJobCount(deps.manager),
    ...(deps.isDraining?.() ? { draining: true } : {}),
  };
}

