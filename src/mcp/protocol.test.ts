import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as server from "./server";
import { MCPServer } from "./server";
import {
  cleanup,
  response,
  tmp,
  waitFor,
  withEnvAsync,
} from "../../tests/helpers/serverHarness";
import * as jobs from "../jobs/jobs";
import { writeFile } from "../../tests/helpers/fakeCli";
// Unit coverage for the MCP protocol surface: JSON-RPC handshake, tools/list,
// initialize defaults/errors, resources/list, resources/read (including the
// missing-bundle fallback) and the side-panel resource injection.



type Dict = Record<string, any>;

test("mcp handshake and tools list", async () => {
  const stateDir = tmp();
  try {
    const srv = new server.MCPServer(new jobs.JobManager(stateDir));
    const initResp = response(
      await srv.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      }),
    );
    assert.equal(initResp.result.protocolVersion, "2025-03-26");
    assert.deepEqual(initResp.result.capabilities, { tools: {}, resources: {} });
    assert.deepEqual(initResp.result.serverInfo, { name: "geminiron", version: server.SERVER_VERSION });

    assert.equal(
      await srv.handleRequest({ jsonrpc: "2.0", method: "notifications/initialized" }),
      null,
    );

    const listResp = response(
      await srv.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    );
    const tools: Dict[] = listResp.result.tools;
    const toolsByName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    assert.deepEqual(Object.keys(toolsByName).sort(), [
      "app_context_monitor_action",
      "app_get_dashboard_state",
      "app_job_action",
      "app_trajectory_action",
      "dispatch_task",
      "get_task_details",
      "manage_job",
      "merge_worktree",
      "open_side_panel",
      "resume_task",
      "wait_or_poll",
    ]);
    assert.ok(!("open_context_monitor" in toolsByName));
    assert.ok(!("open_dashboard" in toolsByName));
    const sideMeta = toolsByName.open_side_panel._meta;
    assert.equal(sideMeta.ui.resourceUri, server.SIDE_PANEL_URI);
    assert.deepEqual(sideMeta["com.google.antigravity/ui"].entrypoints, [
      { type: "aux_pane", title: "GeminIron" },
    ]);
    assert.deepEqual(toolsByName.open_side_panel.inputSchema.required ?? [], []);
    assert.deepEqual(toolsByName.app_get_dashboard_state._meta, {
      ui: { visibility: ["model", "app"] },
    });
    assert.deepEqual(toolsByName.app_job_action._meta, {
      ui: { visibility: ["model", "app"] },
    });
    assert.deepEqual(toolsByName.app_context_monitor_action._meta, {
      ui: { visibility: ["model", "app"] },
    });
    assert.ok(
      !("com.google.antigravity/ui" in toolsByName.app_context_monitor_action._meta),
    );
    assert.ok(!("entrypoints" in toolsByName.app_context_monitor_action._meta.ui));
    assert.ok(!("resourceUri" in toolsByName.app_context_monitor_action._meta.ui));
    const dispatchProps = toolsByName.dispatch_task.inputSchema.properties;
    for (const key of ["task_title", "batch_id", "phase", "depends_on", "assignment_reason"]) {
      assert.ok(key in dispatchProps);
    }
    for (const toolName of ["dispatch_task", "resume_task"]) {
      const properties = toolsByName[toolName].inputSchema.properties;
      assert.equal(properties.idle_timeout_sec.type, "integer");
      assert.equal(properties.idle_timeout_sec.default, 1080);
      assert.equal(properties.idle_timeout_sec.minimum, 0);
      assert.equal(properties.idle_timeout_sec.maximum, 7200);
      assert.equal(properties.timeout_sec.default, 14400);
      assert.equal(properties.timeout_sec.minimum, 30);
      assert.equal(properties.timeout_sec.maximum, 86400);
    }
  } finally {
    cleanup(stateDir);
  }
});

test("initialize defaults and unknown method errors", async () => {
  const stateDir = tmp();
  try {
    const srv = new server.MCPServer(new jobs.JobManager(stateDir));
    const initResp = response(await srv.handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }));
    assert.equal(initResp.result.protocolVersion, "2024-11-05");
    const ping = response(await srv.handleRequest({ jsonrpc: "2.0", id: 2, method: "ping" }));
    assert.deepEqual(ping.result, {});
    const prompts = response(await srv.handleRequest({ jsonrpc: "2.0", id: 3, method: "prompts/list" }));
    assert.deepEqual(prompts.result, { prompts: [] });
    const unknown = response(await srv.handleRequest({ jsonrpc: "2.0", id: 4, method: "nope" }));
    assert.equal(unknown.error.code, -32601);
    const toolError = response(
      await srv.handleRequest({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "missing_tool", arguments: {} },
      }),
    );
    assert.equal(toolError.result.isError, true);
    assert.match(toolError.result.content[0].text, /^Tool error: /);
  } finally {
    cleanup(stateDir);
  }
});

test("resources list and read", async () => {
  const stateDir = tmp();
  const uiDir = tmp();
  try {
    const htmlPath = path.join(uiDir, "side-panel.html");
    writeFile(htmlPath, "<html>side-panel bundle</html>");
    const srv = new server.MCPServer(new jobs.JobManager(stateDir));
    const listResp = response(await srv.handleRequest({ jsonrpc: "2.0", id: 1, method: "resources/list" }));
    const resource = listResp.result.resources[0];
    assert.equal(resource.uri, server.SIDE_PANEL_URI);
    assert.equal(resource.name, "GeminIron Side Panel");
    assert.equal(resource.mimeType, "text/html;profile=mcp-app");
    assert.deepEqual(resource._meta, { ui: { prefersBorder: false } });
    assert.deepEqual(
      listResp.result.resources.map((item: Dict) => item.uri),
      [server.SIDE_PANEL_URI],
    );

    const readResp = await withEnvAsync({ GEMINIRON_DASHBOARD_HTML: htmlPath }, () =>
      srv.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: server.SIDE_PANEL_URI },
      }),
    );
    const contents = response(readResp).result.contents[0];
    assert.equal(
      contents.text,
      '<meta name="agent-flow-surface" content="side_panel"><html>side-panel bundle</html>',
    );
    assert.equal(contents.mimeType, "text/html;profile=mcp-app");
    assert.deepEqual(contents._meta, { ui: { prefersBorder: false } });

    const inlineCard = response(
      await srv.handleRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "ui://geminiron/dashboard.html" },
      }),
    );
    assert.equal(inlineCard.error.code, -32002);

    const missing = response(
      await srv.handleRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "ui://missing" },
      }),
    );
    assert.equal(missing.error.code, -32002);
  } finally {
    cleanup(stateDir, uiDir);
  }
});

test("resources read falls back when bundle missing", async () => {
  const stateDir = tmp();
  try {
    const srv = new server.MCPServer(new jobs.JobManager(stateDir));
    const resp = await withEnvAsync(
      { GEMINIRON_DASHBOARD_HTML: path.join(stateDir, "missing.html") },
      () =>
        srv.handleRequest({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: { uri: server.SIDE_PANEL_URI },
        }),
    );
    assert.match(response(resp).result.contents[0].text, /side-panel UI bundle is not installed/);
  } finally {
    cleanup(stateDir);
  }
});

test("side panel resource injects surface meta and dashboard override", async () => {
  const stateDir = tmp();
  const uiDir = tmp();
  try {
    const htmlPath = path.join(uiDir, "side-panel.html");
    writeFile(htmlPath, "<html><head><title>x</title></head><body></body></html>");
    const srv = new server.MCPServer(new jobs.JobManager(stateDir));
    await withEnvAsync({ GEMINIRON_DASHBOARD_HTML: htmlPath }, async () => {
      const side = response(
        await srv.handleRequest({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: { uri: server.SIDE_PANEL_URI },
        }),
      );
      assert.ok(
        side.result.contents[0].text.includes('<head><meta name="agent-flow-surface" content="side_panel">'),
      );
      const removed = response(
        await srv.handleRequest({
          jsonrpc: "2.0",
          id: 3,
          method: "resources/read",
          params: { uri: "ui://geminiron/context-monitor.html" },
        }),
      );
      assert.equal(removed.error.code, -32002);
    });
  } finally {
    cleanup(stateDir, uiDir);
  }
});
