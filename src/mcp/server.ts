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
import {
  checkNodeSqliteSupport,
  maybeReexecWithCompatibleNode,
} from "../shared/node_runtime";
import { DaemonClient } from "./daemon_client";
import { registerTools, type RegisterToolsOptions } from "./tools";

export const BACKEND_BUILD_INFO = getBackendBuildInfo();

export { DaemonClient } from "./daemon_client";
export {
  ALL_TOOL_NAMES,
  EXTRA_TOOL_NAMES,
  TOOL_DEFINITIONS,
  TOOL_NAMES,
  detectHostFromClientInfo,
} from "./tools";

export interface ShutdownServer {
  close(): Promise<void> | void;
}

export interface ShutdownClient {
  close(reason?: unknown): void;
}

export interface ShutdownStdinLike extends NodeJS.EventEmitter {
  readableEnded?: boolean;
  destroyed?: boolean;
  pause?: () => unknown;
  unref?: () => unknown;
}

export interface ShutdownProcessLike {
  on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  off(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

export interface ShutdownOptions {
  stdin?: ShutdownStdinLike;
  stdout?: NodeJS.EventEmitter;
  processEvents?: ShutdownProcessLike;
  exit?: (code: number) => void;
  hardExitMs?: number;
}

export interface ShutdownHandle {
  /** Trigger idempotent shutdown; resolves after cleanup completes. */
  shutdown(reason: string): Promise<void>;
  /** Detach all listeners and clear pending safeguard timers. */
  dispose(): void;
  readonly triggered: boolean;
}

export interface MainOptions {
  shutdown?: ShutdownOptions;
}

const DEFAULT_HARD_EXIT_MS = 50;

/**
 * Tear down the stdio bridge immediately on stdin EOF, stdout pipe break, or
 * SIGTERM/SIGINT so the host never waits for lingering sockets or timers.
 */
export function installShutdownHandlers(
  server: ShutdownServer,
  client: ShutdownClient,
  options: ShutdownOptions = {},
): ShutdownHandle {
  const stdin: ShutdownStdinLike = options.stdin ?? process.stdin;
  const stdout: NodeJS.EventEmitter = options.stdout ?? process.stdout;
  const processEvents: ShutdownProcessLike = options.processEvents ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const hardExitMs = options.hardExitMs ?? DEFAULT_HARD_EXIT_MS;

  let shutdownPromise: Promise<void> | null = null;
  let hardExitTimer: ReturnType<typeof setTimeout> | null = null;
  let exited = false;

  const clearHardExitTimer = (): void => {
    if (hardExitTimer !== null) {
      clearTimeout(hardExitTimer);
      hardExitTimer = null;
    }
  };

  const finishExit = (): void => {
    if (exited) return;
    exited = true;
    clearHardExitTimer();
    exit(0);
  };

  const onStdinEnd = (): void => {
    void shutdown("stdin-end");
  };
  const onStdinClose = (): void => {
    void shutdown("stdin-close");
  };
  const onStdoutError = (error: NodeJS.ErrnoException): void => {
    void shutdown(`stdout-${error?.code ?? "error"}`);
  };
  const onSigTerm = (): void => {
    void shutdown("SIGTERM");
  };
  const onSigInt = (): void => {
    void shutdown("SIGINT");
  };

  const detach = (): void => {
    stdin.off("end", onStdinEnd);
    stdin.off("close", onStdinClose);
    stdout.off("error", onStdoutError);
    processEvents.off("SIGTERM", onSigTerm);
    processEvents.off("SIGINT", onSigInt);
  };

  const shutdown = (reason: string): Promise<void> => {
    if (shutdownPromise !== null) return shutdownPromise;
    detach();

    shutdownPromise = (async () => {
      try {
        client.close(new Error(`MCP bridge shutting down (${reason})`));
      } catch {
        // Best-effort abort of in-flight daemon requests.
      }

      if (hardExitMs >= 0 && !exited) {
        hardExitTimer = setTimeout(finishExit, hardExitMs);
        hardExitTimer.unref?.();
      }

      try {
        await server.close();
      } catch {
        // Transport may already be closed or broken.
      }

      try {
        stdin.pause?.();
        stdin.unref?.();
      } catch {
        // Ignore stream teardown errors.
      }

      finishExit();
    })();

    return shutdownPromise;
  };

  stdin.on("end", onStdinEnd);
  stdin.on("close", onStdinClose);
  stdout.on("error", onStdoutError);
  processEvents.on("SIGTERM", onSigTerm);
  processEvents.on("SIGINT", onSigInt);

  return {
    shutdown,
    dispose: () => {
      detach();
      clearHardExitTimer();
    },
    get triggered() {
      return shutdownPromise !== null;
    },
  };
}

/** Build the MCP server without attaching a transport. */
export function createBrawnServer(
  client: DaemonClient,
  options: RegisterToolsOptions = {},
): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerTools(server, client, options);
  return server;
}

export interface McpReadyNotifier {
  /** Schedule the post-connect fallback ping in case `notifications/initialized` never arrives. */
  armFallback(): void;
  /** Cancel any pending fallback timer and detach shutdown listeners. */
  dispose(): void;
}

const DEFAULT_MCP_READY_FALLBACK_MS = 1_500;

/**
 * Signal the running Daemon once MCP has initialized (with a bounded post-connect
 * fallback) so cold-start wake delivery can unlock cleanly without delaying startup
 * or shutdown.
 */
export function attachMcpReadyNotifier(
  server: McpServer,
  client: DaemonClient,
  options: { fallbackDelayMs?: number } = {},
): McpReadyNotifier {
  let signaled = false;
  let disposed = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  const fallbackDelayMs = Math.max(0, options.fallbackDelayMs ?? DEFAULT_MCP_READY_FALLBACK_MS);

  const clearFallback = (): void => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearFallback();
    client.signal.removeEventListener("abort", dispose);
  };

  client.signal.addEventListener("abort", dispose, { once: true });

  const signalReady = (source: "mcp_initialized" | "mcp_connected"): void => {
    if (signaled || disposed || client.closed) return;
    signaled = true;
    clearFallback();
    const clientInfo = server.server.getClientVersion() as
      | { name?: string; version?: string }
      | undefined;
    void client
      .notifyMcpReady({
        pid: process.pid,
        source,
        ...(clientInfo?.name ? { client_name: clientInfo.name } : {}),
        ...(clientInfo?.version ? { client_version: clientInfo.version } : {}),
      })
      .catch(() => undefined);
  };

  const previousOnInitialized = server.server.oninitialized;
  server.server.oninitialized = () => {
    previousOnInitialized?.();
    signalReady("mcp_initialized");
  };

  return {
    armFallback: () => {
      if (signaled || disposed || client.closed || fallbackTimer !== null) return;
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null;
        signalReady("mcp_connected");
      }, fallbackDelayMs);
      fallbackTimer.unref?.();
    },
    dispose,
  };
}

/** Start the stdio bridge used by MCP hosts. */
export async function main(options: MainOptions = {}): Promise<ShutdownHandle> {
  const nodeSupport = checkNodeSqliteSupport();
  if (!nodeSupport.supported) {
    process.stderr.write(`[brawn] ${nodeSupport.message}\n`);
  }
  const client = new DaemonClient({ dataDir: resolveStateDir() });
  const server = createBrawnServer(client);
  const readyNotifier = nodeSupport.supported
    ? attachMcpReadyNotifier(server, client)
    : null;
  const transport = new StdioServerTransport();
  const handle = installShutdownHandlers(server, client, options.shutdown);
  try {
    await server.connect(transport);
  } catch (error) {
    readyNotifier?.dispose();
    handle.dispose();
    client.close(error);
    throw error;
  }
  const stdin = options.shutdown?.stdin ?? process.stdin;
  if (stdin.readableEnded || stdin.destroyed) {
    readyNotifier?.dispose();
    void handle.shutdown("stdin-eof");
  } else {
    readyNotifier?.armFallback();
  }
  return handle;
}

function isEntrypoint(): boolean {
  return (
    path.basename(process.argv[1] ?? "") === "server.mjs" &&
    fileURLToPath(import.meta.url).endsWith("server.mjs")
  );
}

if (isEntrypoint()) {
  if (!maybeReexecWithCompatibleNode({ mode: "async" }).reexeced) {
    main().catch((error: unknown) => {
      const detail = error instanceof Error ? error.stack ?? error.message : String(error);
      process.stderr.write(`[brawn] MCP bridge failed: ${detail}\n`);
      process.exitCode = 1;
    });
  }
}
