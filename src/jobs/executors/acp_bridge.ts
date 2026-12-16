// Pure-Node ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) stdio bridge.
//
// Reads one JSON config object from stdin, spawns the target ACP server
// executable, drives a single JSON-RPC 2.0 turn (`initialize` -> `session/new`
// or `session/load` -> `session/prompt`, responding to
// `session/request_permission`), and forwards the server's NDJSON stream
// verbatim to stdout so Brawn's runner and `parseAcpTranscript` observe the
// exact protocol transcript.

import { spawn } from "node:child_process";

interface AcpBridgeConfig {
  cli: string;
  args?: string[];
  windowsVerbatimArguments?: boolean;
  cwd?: string;
  mode?: string;
  prompt?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  resumeSessionId?: string | null;
}

interface JsonRpcRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is JsonRpcRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return String(err);
}

function runBridge(cfg: AcpBridgeConfig): void {
  const child = spawn(cfg.cli, Array.isArray(cfg.args) ? cfg.args : [], {
    cwd: cfg.cwd || process.cwd(),
    env: process.env,
    stdio: ["pipe", "pipe", "inherit"],
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: cfg.windowsVerbatimArguments === true,
  });

  let done = false;
  let sessionId: string | null =
    typeof cfg.resumeSessionId === "string" && cfg.resumeSessionId
      ? cfg.resumeSessionId
      : null;

  const meta: Record<string, string> = {};
  if (typeof cfg.model === "string" && cfg.model.trim()) {
    meta.model = cfg.model.trim();
  }
  if (
    typeof cfg.reasoningEffort === "string" &&
    cfg.reasoningEffort.trim() &&
    cfg.reasoningEffort.trim() !== "inherit"
  ) {
    meta.reasoningEffort = cfg.reasoningEffort.trim();
  }
  const hasMeta = Object.keys(meta).length > 0;

  const send = (msg: JsonRpcRecord): void => {
    if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify(msg)}\n`, "utf8");
    }
  };

  const finish = (code: number): void => {
    if (done) return;
    done = true;
    process.exitCode = code;
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // Ignore stdin close errors during shutdown.
    }
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
      } catch {
        // Ignore kill errors if process already exited.
      }
    }, 200);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  };

  const forwardSignal = (sig: NodeJS.Signals): void => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(sig);
      }
    } catch {
      // Ignore signal forwarding errors.
    }
  };

  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.on("SIGINT", () => forwardSignal("SIGINT"));

  child.stdin.on("error", () => {});
  child.on("error", (err: NodeJS.ErrnoException) => {
    process.stderr.write(`ACP spawn error: ${formatError(err)}\n`);
    done = true;
    process.exitCode = err.code === "ENOENT" ? 127 : 1;
  });

  let buf = "";
  const handleLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim()) return;
    process.stdout.write(`${line}\n`);

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    if (
      parsed.id !== undefined &&
      parsed.id !== null &&
      typeof parsed.method === "string"
    ) {
      if (parsed.method === "session/request_permission") {
        const params = isRecord(parsed.params) ? parsed.params : null;
        const opts = params && Array.isArray(params.options) ? params.options : [];
        let chosen: unknown = null;
        if (cfg.mode === "read_only") {
          chosen =
            opts.find(
              (o) =>
                isRecord(o) &&
                (o.kind === "reject_once" || o.kind === "reject_always"),
            ) ?? null;
        } else {
          chosen =
            opts.find(
              (o) =>
                isRecord(o) &&
                (o.kind === "allow_once" || o.kind === "allow_always"),
            ) ??
            opts[0] ??
            null;
        }
        const outcome =
          isRecord(chosen) &&
          typeof chosen.optionId === "string" &&
          chosen.optionId
            ? { outcome: "selected", optionId: chosen.optionId }
            : { outcome: "cancelled" };
        send({ jsonrpc: "2.0", id: parsed.id, result: { outcome } });
      } else {
        send({
          jsonrpc: "2.0",
          id: parsed.id,
          error: {
            code: -32601,
            message: `Unsupported client method: ${parsed.method}`,
          },
        });
      }
      return;
    }

    if (parsed.id === 1) {
      if (parsed.error) {
        finish(1);
        return;
      }
      if (cfg.resumeSessionId) {
        const params: JsonRpcRecord = {
          sessionId: cfg.resumeSessionId,
          cwd: cfg.cwd || process.cwd(),
          mcpServers: [],
        };
        if (hasMeta) params._meta = meta;
        send({ jsonrpc: "2.0", id: 2, method: "session/load", params });
      } else {
        const params: JsonRpcRecord = {
          cwd: cfg.cwd || process.cwd(),
          mcpServers: [],
        };
        if (hasMeta) params._meta = meta;
        send({ jsonrpc: "2.0", id: 2, method: "session/new", params });
      }
      return;
    }

    if (parsed.id === 2) {
      if (parsed.error) {
        finish(1);
        return;
      }
      const res = isRecord(parsed.result) ? parsed.result : {};
      const returnedId =
        typeof res.sessionId === "string" && res.sessionId.trim()
          ? res.sessionId.trim()
          : typeof res.session_id === "string" && res.session_id.trim()
            ? res.session_id.trim()
            : null;
      if (returnedId) {
        sessionId = returnedId;
      }
      if (!sessionId) {
        process.stderr.write("ACP session response missing sessionId\n");
        finish(1);
        return;
      }
      const params: JsonRpcRecord = {
        sessionId,
        prompt: [{ type: "text", text: String(cfg.prompt || "") }],
      };
      if (hasMeta) params._meta = meta;
      send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params });
      return;
    }

    if (parsed.id === 3) {
      finish(parsed.error ? 1 : 0);
    }
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      handleLine(line);
      nl = buf.indexOf("\n");
    }
  });
  child.stdout.on("end", () => {
    if (buf.trim()) {
      handleLine(buf);
      buf = "";
    }
  });
  child.on("close", (code) => {
    if (!done) {
      done = true;
      process.exitCode = typeof code === "number" && code !== 0 ? code : 1;
    }
  });

  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "brawn", version: "1.0.0" },
    },
  });
}

let rawCfg = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  rawCfg += chunk;
});
process.stdin.on("end", () => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawCfg);
  } catch (err) {
    process.stderr.write(`Invalid ACP bridge config: ${formatError(err)}\n`);
    process.exit(1);
    return;
  }
  if (!isRecord(parsed) || typeof parsed.cli !== "string" || !parsed.cli.trim()) {
    process.stderr.write("Invalid ACP bridge config: missing cli\n");
    process.exit(1);
    return;
  }
  runBridge(parsed as unknown as AcpBridgeConfig);
});
