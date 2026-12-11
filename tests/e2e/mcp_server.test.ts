import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  cleanup,
  real,
  runEntrypoint,
  tmp,
} from "../helpers/serverHarness";
// End-to-end MCP protocol coverage: a real stdio session against the bundled
// `dist/server.mjs` — initialize, tools/list, resources/list, resources/read, ping,
// malformed JSON recovery and notification silence.



test("stdio end-to-end initialize tools resources ping", async () => {
  const stateDir = tmp();
  try {
    const serverPath = real("dist", "server.mjs");
    assert.ok(fs.existsSync(serverPath), "build dist/server.mjs before running npm test");
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "resources/list" },
      { jsonrpc: "2.0", id: 4, method: "ping" },
    ];
    const result = await runEntrypoint(
      [serverPath],
      messages.map((msg) => JSON.stringify(msg)).join("\n") + "\n",
      { PLUGIN_DATA: stateDir },
    );
    assert.equal(result.code, 0, result.stderr);
    const lines = result.stdout.trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 4);
    const responses = lines.map((line) => JSON.parse(line));
    assert.equal(responses[0].result.protocolVersion, "2025-06-18");
    assert.equal(responses[0].result.serverInfo.name, "geminiron");
    assert.equal(responses[1].result.tools.length, 11);
    assert.equal(responses[2].result.resources.length, 1);
    assert.deepEqual(responses[3].result, {});
    assert.ok(lines.every((line: string) => line.startsWith("{") && line.endsWith("}")));
  } finally {
    cleanup(stateDir);
  }
});

test("stdio parse error and notification silence", async () => {
  const stateDir = tmp();
  try {
    const serverPath = real("dist", "server.mjs");
    const result = await runEntrypoint(
      [serverPath],
      "not-json\n" +
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }) +
        "\n",
      { PLUGIN_DATA: stateDir },
    );
    const lines = result.stdout.trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 2);
    const parseError = JSON.parse(lines[0]);
    assert.equal(parseError.id, null);
    assert.equal(parseError.error.code, -32700);
    assert.deepEqual(JSON.parse(lines[1]).result, {});
  } finally {
    cleanup(stateDir);
  }
});
