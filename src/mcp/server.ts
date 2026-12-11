// Executable entry for `dist/server.mjs`: a thin official-SDK MCP bridge.
//
// The bridge owns no jobs, worktrees, logs, or settings. It discovers the
// single-instance Daemon over loopback HTTP and exposes the six model-facing
// tools defined in `tools.ts`.

import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { getBackendBuildInfo } from "../shared/build_info";
import { resolveStateDir, SERVER_NAME, SERVER_VERSION } from "../shared/constants";
import { DaemonClient } from "./daemon_client";
import { registerTools, type RegisterToolsOptions } from "./tools";

export const BACKEND_BUILD_INFO = getBackendBuildInfo();

export { DaemonClient } from "./daemon_client";
export { TOOL_DEFINITIONS, TOOL_NAMES } from "./tools";

/** Build the MCP server without attaching a transport. */
export function createGeminIronServer(
  client: DaemonClient,
  options: RegisterToolsOptions = {},
): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerTools(server, client, options);
  return server;
}

/** Start the stdio bridge used by MCP hosts. */
export async function main(): Promise<void> {
  const client = new DaemonClient({ dataDir: resolveStateDir() });
  const server = createGeminIronServer(client);
  await server.connect(new StdioServerTransport());
}

function isEntrypoint(): boolean {
  return (
    path.basename(process.argv[1] ?? "") === "server.mjs" &&
    fileURLToPath(import.meta.url).endsWith("server.mjs")
  );
}

if (isEntrypoint()) {
  main().catch((error: unknown) => {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`[geminiron] MCP bridge failed: ${detail}\n`);
    process.exitCode = 1;
  });
}
