import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { cleanup, real, tmp } from "../helpers/serverHarness";

const EXPECTED = [
  "cancel_task",
  "dispatch_task",
  "inspect_task",
  "list_tasks",
  "merge_task",
  "resume_task",
];

test("bundled stdio bridge speaks the official MCP SDK contract", async () => {
  const stateDir = tmp();
  const serverPath = real("dist", "server.mjs");
  assert.ok(fs.existsSync(serverPath), "build dist/server.mjs before running npm test");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, PLUGIN_DATA: stateDir } as Record<string, string>,
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-contract", version: "1.0.0" });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name).sort(),
      EXPECTED,
    );
    assert.ok(
      listed.tools.every(
        (tool) =>
          !tool.name.startsWith("app_") &&
          !["wait_or_poll", "open_side_panel", "open_dashboard"].includes(tool.name),
      ),
    );
    const pong = await client.ping();
    assert.deepEqual(pong, {});
  } finally {
    await client.close();
    cleanup(stateDir);
  }
});
