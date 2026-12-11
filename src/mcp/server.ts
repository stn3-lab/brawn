// Zero-dependency stdio MCP server exposing DeepSeek Harness, Claude Code, and Codex.
//
// Newline-delimited JSON-RPC 2.0 over stdio, compact single-line responses,
// and snake_case wire payloads.
//
// This module is the public facade. The implementation lives in sibling
// modules so each concern stays small and testable:
//   tools.ts       tool catalog + call routing
//   resources.ts   MCP App resources and HTML loading
//   payloads.ts    response payload builders + panel binding helpers
//   transport.ts   JSON-RPC dispatch, frames, MCPServer
//   bootstrap.ts   process wiring, lifecycle, safety net

import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { logStartupFailure, main } from "./bootstrap";

export { main };

export { SERVER_NAME, SERVER_VERSION } from "../shared/constants";
export { JobManager } from "../jobs/jobs";

export { DEFAULT_PROTOCOL_VERSION } from "./transport";
export { MCPServer } from "./transport";
export {
  DASHBOARD_FALLBACK_HTML,
  DASHBOARD_MIME_TYPE,
  SIDE_PANEL_META,
  SIDE_PANEL_URI,
  loadDashboardHtml,
} from "./resources";
export { TOOL_DEFINITIONS } from "./tools";
export { metaConversationId } from "./payloads";
export {
  ensureServerStateDir,
  handleRuntimeFailure,
  installLifecycleListeners,
  installRuntimeGuards,
  logStartupFailure,
  resolveStateDir,
  runtimeGuardsInstalled,
  startManagedSidebarTitleReconciler,
} from "./bootstrap";
export type {
  RuntimeFailureKind,
  RuntimeGuardHandle,
  RuntimeGuardHandlers,
} from "./bootstrap";

function isEntrypoint(): boolean {
  // Bundled entrypoints are always `dist/server.mjs`; tests import this module
  // directly from `src/`, so never start the stdio loop for an importing harness.
  const base = path.basename(process.argv[1] ?? "");
  return base === "server.mjs" && fileURLToPath(import.meta.url).endsWith("server.mjs");
}

if (isEntrypoint()) {
  // Startup failures must be loud: log the cause and exit non-zero instead of
  // letting a rejected `main()` become an unhandled rejection that a runtime
  // guard (or an absent one) could swallow.
  main().catch((error: unknown) => {
    logStartupFailure(error);
    process.exitCode = 1;
  });
}
