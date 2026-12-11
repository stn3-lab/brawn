// Test harness for the host-neutral cockpit service.
//
// It provides the small request envelope the domain suites use without keeping
// a JSON-RPC transport in the production tree.

import assert from "node:assert/strict";

import { CockpitService } from "../../src/cockpit/service";
import type { ContextMonitor } from "../../src/cockpit/context_monitor";
import type { JobManager } from "../../src/jobs/jobs";
import { TOOL_DEFINITIONS } from "../../src/mcp/tools";

export type Dict = Record<string, any>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class CockpitHarness {
  readonly service: CockpitService;

  constructor(manager: JobManager, monitor?: ContextMonitor | null) {
    this.service = new CockpitService(manager, monitor);
  }

  get manager(): JobManager {
    return this.service.manager;
  }

  get monitor(): ContextMonitor {
    return this.service.monitor;
  }

  async callTool(name: string, args: Dict = {}, meta: Dict = {}): Promise<any> {
    return this.service.callTool(name, args, meta);
  }

  async handleRequest(req: Dict): Promise<Dict | null> {
    const reqId = req.id ?? null;
    if (reqId === null || reqId === undefined) return null;
    const method = typeof req.method === "string" ? req.method : "";
    const params = req.params && typeof req.params === "object" ? req.params : {};
    const ok = (result: Dict): Dict => ({ jsonrpc: "2.0", id: reqId, result });
    const err = (code: number, message: string): Dict => ({
      jsonrpc: "2.0",
      id: reqId,
      error: { code, message },
    });
    try {
      if (method === "initialize") {
        return ok({
          protocolVersion: params.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "geminiron", version: "0.2.0-beta" },
        });
      }
      if (method === "ping") return ok({});
      if (method === "tools/list") return ok({ tools: TOOL_DEFINITIONS });
      if (method === "prompts/list") return ok({ prompts: [] });
      if (method === "tools/call") {
        const name = params.name ?? "";
        const args =
          params.arguments && typeof params.arguments === "object"
            ? params.arguments
            : {};
        const meta =
          params._meta && typeof params._meta === "object" ? params._meta : {};
        const result = await this.callTool(name, args, meta);
        if (
          result &&
          typeof result === "object" &&
          result._content !== undefined &&
          result._structured !== undefined
        ) {
          return ok({
            content: [
              { type: "text", text: JSON.stringify(result._content, null, 2) },
            ],
            structuredContent: result._structured,
            isError: result._isError === true,
          });
        }
        return ok({
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: result && typeof result === "object" && result._isError === true,
        });
      }
      return err(-32601, `Method not found: ${method}`);
    } catch (error) {
      if (method === "tools/call") {
        return ok({
          content: [{ type: "text", text: `Tool error: ${errorMessage(error)}` }],
          isError: true,
        });
      }
      return err(-32000, errorMessage(error));
    }
  }
}

export function response(result: Dict | null): Dict {
  assert.ok(result !== null, "expected a JSON-RPC response");
  return result;
}

export function structured(result: Dict | null): Dict {
  const resp = response(result);
  assert.equal(resp.result.isError, false, JSON.stringify(resp.result));
  return resp.result.structuredContent;
}

export function content(result: Dict | null): Dict {
  return JSON.parse(response(result).result.content[0].text);
}
