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
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

import { createFixtureResponder } from "../ui/dev/fixtures.mjs";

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
  const tag = `<meta name="geminiron-surface" content="${safeSurface}">`;
  const existing = /<meta\s+name=["']geminiron-surface["'][^>]*>/i.exec(html);
  if (existing) {
    return html.slice(0, existing.index) + tag + html.slice(existing.index + existing[0].length);
  }
  const head = /<head[^>]*>/i.exec(html);
  if (head) {
    return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  }
  return tag + html;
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

const fixtureResponder = createFixtureResponder();

function workbenchPreload() {
  return `(() => {
  if (window.sidecar) return;
  const meta = document.querySelector('meta[name="geminiron-workbench-scenario"]');
  const scenario = meta ? meta.getAttribute("content") || "" : "";
  if (!scenario) return;
  const call = async (url, init = {}) => {
    const response = await fetch("/api/workbench", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scenario,
        url: String(url),
        method: init.method || "GET",
        body: init.body ? JSON.parse(init.body) : null,
      }),
    });
    return response;
  };
  window.sidecar = {
    fetch: call,
    conversationId: "",
    onWorkspaceChange() {
      return () => {};
    },
    agent: {
      async sendMessage() {
        return { ok: true };
      },
    },
    ui: {
      async toggleAuxPane() {
        return { ok: true };
      },
      async setTabTitle() {
        return { ok: true };
      },
    },
  };
})();\n`;
}

function fixtureTool(scenario, url, method, body) {
  const parsed = new URL(url, "http://127.0.0.1");
  const pathname = parsed.pathname;
  if (pathname === "/api/auth/session") return { structuredContent: { ok: true } };
  const args = Object.fromEntries(parsed.searchParams.entries());
  if (body && typeof body === "object") Object.assign(args, body);
  if (pathname === "/api/state/cockpit") {
    return fixtureResponder(scenario, "side_panel", "job_action", {
      ...args,
      action: "get_cockpit_state",
    });
  }
  if (pathname === "/api/trajectory") {
    return fixtureResponder(scenario, "side_panel", "trajectory_action", {
      ...args,
      action: "refresh",
    });
  }
  if (pathname === "/api/trajectory/step") {
    return fixtureResponder(scenario, "side_panel", "trajectory_action", {
      ...args,
      action: "step_detail",
    });
  }
  if (pathname === "/api/trajectory/executor") {
    return fixtureResponder(scenario, "side_panel", "trajectory_action", {
      ...args,
      action: "executor_detail",
    });
  }
  if (pathname === "/api/stats") {
    return fixtureResponder(scenario, "side_panel", "trajectory_action", {
      ...args,
      action: "refresh",
      limit: 1,
    });
  }
  if (pathname === "/api/settings") {
    const cockpit = fixtureResponder(scenario, "side_panel", "job_action", {
      ...args,
      action: "get_cockpit_state",
    });
    const settings = cockpit?.structuredContent?.settings ?? {};
    return { structuredContent: { ok: true, settings } };
  }
  const taskMatch = /^\/api\/tasks\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
  if (taskMatch) {
    const action =
      taskMatch[2] === "merge"
        ? "merge_worktree"
        : taskMatch[2] === "cleanup"
          ? "cleanup_worktree"
          : taskMatch[2] ?? "get_details";
    return fixtureResponder(scenario, "side_panel", "job_action", {
      ...args,
      action,
      job_id: decodeURIComponent(taskMatch[1]),
    });
  }
  const actionMatch = /^\/api\/actions\/([a-z-]+)$/.exec(pathname);
  if (actionMatch) {
    const action = actionMatch[1].replaceAll("-", "_");
    return fixtureResponder(scenario, "side_panel", "job_action", {
      ...args,
      ...(body ?? {}),
      action,
    });
  }
  return { isError: true, content: [{ type: "text", text: "unknown workbench route" }] };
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
        const scenario = url.searchParams.get("scenario") || "v5_showcase";
        const scenarioTag = `<meta name="geminiron-workbench-scenario" content="${scenario.replace(/[^a-z0-9_-]/gi, "")}">`;
        let html = injectSurfaceMeta(fs.readFileSync(distHtmlPath, "utf8"), surface);
        html = html.replace(/<head([^>]*)>/i, `<head$1>${scenarioTag}`);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (url.pathname === "/preload.js" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(workbenchPreload());
        return;
      }
      if (url.pathname === "/api/auth/session" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, mode: "standalone" }));
        return;
      }
      if (url.pathname === "/api/events" && req.method === "GET") {
        res.writeHead(426, {
          "Content-Type": "application/json; charset=utf-8",
          Connection: "Upgrade",
          Upgrade: "websocket",
        });
        res.end(JSON.stringify({ ok: false, error: "WebSocket upgrade required" }));
        return;
      }
      if (url.pathname === "/api/workbench" && req.method === "POST") {
        const body = await readJsonBody(req);
        const scenario = String(body.scenario || "v5_showcase");
        if (String(body.url || "").startsWith("/api/auth/session")) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, mode: "standalone" }));
          return;
        }
        const result = fixtureTool(scenario, String(body.url || "/"), String(body.method || "GET"), body.body);

        const payload = result?.structuredContent ?? result?.content?.[0]?.text ?? result;
        res.writeHead(result?.isError ? 500 : 200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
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

  const events = new WebSocketServer({ noServer: true, clientTracking: false });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname !== "/api/events") {
      socket.destroy();
      return;
    }
    events.handleUpgrade(req, socket, head, (client) => {
      client.on("error", () => undefined);
      client.send(JSON.stringify({ type: "connected", data: { ok: true } }));
    });
  });
  server.on("close", () => events.close());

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
