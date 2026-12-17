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

/** Start the stdio bridge used by MCP hosts. */
export async function main(options: MainOptions = {}): Promise<ShutdownHandle> {
  const client = new DaemonClient({ dataDir: resolveStateDir() });
  const server = createBrawnServer(client);
  const transport = new StdioServerTransport();
  const handle = installShutdownHandlers(server, client, options.shutdown);
  try {
    await server.connect(transport);
  } catch (error) {
    handle.dispose();
    client.close(error);
    throw error;
  }
  const stdin = options.shutdown?.stdin ?? process.stdin;
  if (stdin.readableEnded || stdin.destroyed) {
    void handle.shutdown("stdin-eof");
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
  main().catch((error: unknown) => {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`[brawn] MCP bridge failed: ${detail}\n`);
    process.exitCode = 1;
  });
}
