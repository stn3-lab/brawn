#!/usr/bin/env node
/**
 * Standalone UI Workbench server for GeminIron (`npm run dev:ui` / `npm --prefix ui run dev`).
 *
 * Serves `ui/dev/workbench.html` + `dist/ui/side-panel.html` strictly on 127.0.0.1
 * so frontend layout, interactions, and fixtures can be debugged directly in a
 * browser with zero AI session or token cost. Auto-rebuilds `ui/build.mjs`
 * whenever `ui/src` changes.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptsDir, "..");
const uiDir = path.join(rootDir, "ui");
const distHtmlPath = path.join(rootDir, "dist", "ui", "side-panel.html");
const MAX_BODY_BYTES = 256 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function latestMtimeMs(dir) {
  let latest = 0;
  const walk = (target) => {
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > latest) latest = mtime;
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return latest;
}

function ensureFreshUiBundle(force = false) {
  const srcMtime = latestMtimeMs(path.join(uiDir, "src"));
  const distMtime = fs.existsSync(distHtmlPath) ? fs.statSync(distHtmlPath).mtimeMs : 0;
  if (!force && distMtime >= srcMtime && distMtime > 0) return;
  const res = spawnSync(process.execPath, [path.join(uiDir, "build.mjs")], {
    cwd: uiDir,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    throw new Error(`ui/build.mjs failed with exit code ${res.status}`);
  }
}

function injectSurfaceMeta(html, surface) {
  const safeSurface = surface === "inline" ? "inline" : "side_panel";
  const tag = `<meta name="agent-flow-surface" content="${safeSurface}">`;
  const existing = /<meta\s+name=["']agent-flow-surface["'][^>]*>/i.exec(html);
  if (existing) {
    return html.slice(0, existing.index) + tag + html.slice(existing.index + existing[0].length);
  }
  const head = /<head[^>]*>/i.exec(html);
  if (head) {
    return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  }
  return tag + html;
}

let liveServerPromise = null;
let liveServerBuiltMtime = 0;
async function getLiveServer() {
  const srcMtime = latestMtimeMs(path.join(rootDir, "src"));
  const serverBundle = path.join(rootDir, "dist", "daemon.mjs");
  const bundleMtime = fs.existsSync(serverBundle) ? fs.statSync(serverBundle).mtimeMs : 0;
  if (liveServerPromise && bundleMtime >= srcMtime && liveServerBuiltMtime >= srcMtime) {
    return liveServerPromise;
  }
  const promise = (async () => {
    if (!fs.existsSync(serverBundle) || bundleMtime < srcMtime) {
      const res = spawnSync(process.execPath, [path.join(rootDir, "scripts", "build.mjs")], {
        cwd: rootDir,
        stdio: "inherit",
      });
      if (res.status !== 0) throw new Error("scripts/build.mjs failed");
    }
    const cacheBust = `?t=${Date.now()}`;
    const mod = await import(`${pathToFileURL(serverBundle).href}${cacheBust}`);
    liveServerBuiltMtime = Math.max(srcMtime, fs.statSync(serverBundle).mtimeMs);
    const manager = new mod.JobManager(mod.resolveStateDir(), { readOnly: true });
    return new mod.CockpitService(manager);
  })().catch((err) => {
    if (liveServerPromise === promise) {
      liveServerPromise = null;
    }
    throw err;
  });
  liveServerPromise = promise;
  return promise;
}

export function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buf.length;
      if (received > maxBytes) {
        settled = true;
        reject(new HttpError(413, `Request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        reject(new HttpError(400, "Invalid JSON request body"));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        reject(new HttpError(400, "Request body must be a JSON object"));
        return;
      }
      resolve(parsed);
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

export function isSameLoopbackOrigin(req, expectedPort) {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !origin) return false;
  try {
    const parsed = new URL(origin);
    const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
    if (!isLoopback || parsed.protocol !== "http:") return false;
    if (expectedPort && Number(parsed.port || 80) !== Number(expectedPort)) return false;
    return true;
  } catch {
    return false;
  }
}

export function isAllowedReadOnlyTool(toolName, args = {}) {
  const action = String(args?.action || "");
  if (toolName === "app_get_dashboard_state") return true;
  if (
    toolName === "app_trajectory_action" &&
    ["refresh", "step_detail", "executor_detail"].includes(action)
  ) {
    return true;
  }
  if (toolName === "app_context_monitor_action" && action === "refresh") return true;
  if (toolName === "app_job_action" && ["get_cockpit_state", "get_details", "refresh"].includes(action)) {
    return true;
  }
  return false;
}

export async function dispatchPureReadLiveTool(mcp, toolName, args = {}) {
  const action = String(args?.action || "");
  // Route `app_job_action(action: "refresh")` to pure-read `getDashboardState`
  // so live workbench browsing can never call `saveActiveContext()`.
  if (toolName === "app_job_action" && action === "refresh") {
    const state = mcp.manager.getDashboardState({
      limit: Number(args.limit ?? 40),
      selectedJobId: args.selected_job_id ?? args.job_id ?? null,
      batchId: args.batch_id ?? null,
      projectRoot: args.project_root ?? null,
    });
    state.surface = args.surface === "side_panel" ? "side_panel" : "inline";
    const summary = {
      action: "refresh",
      surface: state.surface,
      active_project: state.active_project ?? null,
      focus_batch_id: state.focus_batch_id ?? null,
      jobs: state.summary?.total ?? 0,
      running: state.summary?.running ?? 0,
    };
    return {
      content: [{ type: "text", text: JSON.stringify(summary) }],
      structuredContent: state,
      isError: false,
    };
  }
  const raw = await mcp.callTool(toolName, args);
  return raw && typeof raw === "object" && raw._structured !== undefined
    ? {
        content: [{ type: "text", text: JSON.stringify(raw._content ?? {}) }],
        structuredContent: raw._structured,
        isError: false,
      }
    : { content: [{ type: "text", text: JSON.stringify(raw ?? {}) }], isError: false };
}

function parsePort() {
  const idx = process.argv.indexOf("--port");
  if (idx !== -1 && process.argv[idx + 1]) {
    const n = Number(process.argv[idx + 1]);
    if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  }
  return Number(process.env.GEMINIRON_UI_DEV_PORT ?? 4173);
}

export function createWorkbenchServer(options = {}) {
  const getServer = options.getLiveServer ?? getLiveServer;
  const ensureBundle = options.ensureBundle ?? ensureFreshUiBundle;
  let boundPort = null;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/favicon.ico" && req.method === "GET") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === "/" && req.method === "GET") {
        const html = fs.readFileSync(path.join(uiDir, "dev", "workbench.html"));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (url.pathname === "/fixtures.mjs" && req.method === "GET") {
        const js = fs.readFileSync(path.join(uiDir, "dev", "fixtures.mjs"));
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(js);
        return;
      }
      if (url.pathname === "/panel" && req.method === "GET") {
        ensureBundle(url.searchParams.get("rebuild") === "1");
        const surface = url.searchParams.get("surface") || "side_panel";
        const html = injectSurfaceMeta(fs.readFileSync(distHtmlPath, "utf8"), surface);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (url.pathname === "/api/live-tool" && req.method === "POST") {
        const activePort = boundPort ?? (typeof server.address() === "object" ? server.address()?.port : null);
        if (!isSameLoopbackOrigin(req, activePort)) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ content: [{ type: "text", text: "Forbidden origin" }], isError: true }));
          return;
        }
        const body = await readJsonBody(req);
        const toolName = String(body.name || "");
        const args = body.arguments && typeof body.arguments === "object" ? body.arguments : {};
        if (!isAllowedReadOnlyTool(toolName, args)) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ content: [{ type: "text", text: "live_local 模式仅允许纯只读查询操作" }], isError: true }));
          return;
        }
        const mcp = await getServer();
        const payload = await dispatchPureReadLiveTool(mcp, toolName, args);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not found" }));
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : "Internal workbench server error";
      if (!(error instanceof HttpError)) {
        console.error("[ui-dev] request error:", error);
      }
      if (!res.headersSent) {
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
          ...(status === 413 ? { Connection: "close" } : {}),
        });
        res.end(JSON.stringify({ error: message, isError: true }), () => {
          if (status === 413) req.destroy();
        });
      } else {
        res.end();
      }
    }
  });

  server.on("listening", () => {
    const addr = server.address();
    boundPort = typeof addr === "object" && addr ? addr.port : null;
  });
  return server;
}

function isEntrypoint() {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isEntrypoint()) {
  const requestedPort = parsePort();
  ensureFreshUiBundle(false);
  const server = createWorkbenchServer();
  server.listen(requestedPort, "127.0.0.1", () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : requestedPort;
    console.log(`GeminIron UI Workbench ready at http://127.0.0.1:${port}/`);
  });
}
