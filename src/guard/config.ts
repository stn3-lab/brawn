// Shared constants, configuration switches, and payload/tool parsing helpers
// for the Brawn PreToolUse and lifecycle hook guard.

import {
  createHostAdapter,
  getDefaultHostAdapter,
  resolveContextualHostAdapter,
  type HostAdapter,
} from "../adapters";
import { genericHookProtocol } from "../adapters/generic_adapter";
import type { HostHookProtocol } from "../adapters/types";
import { isPidAlive, readDaemonMetadata } from "../daemon/lifecycle";
import { resolveStateDir } from "../shared/constants";
import { normalizeConversationId } from "../shared/conversation_id";
import { isDict } from "../shared/utils";
import {
  normalizeBooleanSetting,
  resolvePollGuardEnabled,
  resolveStrictDelegate,
} from "../shared/settings";

export type Dict = Record<string, any>;
export type HookEnv = Record<string, string | undefined>;

export const CODE_EXTENSIONS = new Set([
  ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".scss",
  ".html", ".vue", ".svelte", ".go", ".rs", ".java", ".kt", ".swift",
  ".c", ".cpp", ".h", ".sh", ".sql", ".json", ".yaml", ".yml", ".toml",
]);

// AGY emits snake_case names; the bare `read`/`write`/`edit`/`bash` aliases keep
// this guard usable by other hosts that reuse the same hook payload shape.
export const READ_TOOLS = new Set(["read_file", "view_file", "readfile", "viewfile", "read", "view"]);
export const EDIT_TOOLS = new Set([
  "edit_file", "write_file", "write_to_file", "editfile", "writefile",
  "writetofile", "write", "edit",
  "apply_patch", "replace_file_content", "multi_replace_file_content",
]);
export const RUN_TOOLS = new Set([
  "run_command", "runcommand", "run_shell_command", "bash", "shell",
  "execute_command",
]);
export const SCHEDULE_TOOLS = new Set(["schedule"]);
export const NATIVE_BOARD_TOOLS = new Set(["read_board", "swarm_wait", "post_board"]);
export const MCP_CALL_TOOLS = new Set([
  "call_mcp_tool", "callmcptool", "call_mcp", "mcp_call", "mcp_tool_call",
  "usemcptool",
]);

// Tools whose calls actually need an origin conversation (dispatch is the one
// that reads the binding); recording on every unrelated tool call let a second
// open conversation steal the wake-up target.
const BRAWN_TOOL_RE =
  /^(?:dispatch_task|resume_task|inspect_task|list_tasks|merge_task|cancel_task)$/;

// Orchestration tools may refresh the conversation/window binding. Passive
// `app_*` polls and pure panel opens must never move wake routing.
export const ORCHESTRATION_TOOL_RE =
  /^(?:dispatch_task|resume_task|merge_task|cancel_task)$/;

// Tools that receive the hook's authoritative `conversation_id` rewrite.
export const CONVERSATION_INJECT_TOOL_RE =
  /^(?:dispatch_task|resume_task|list_tasks)$/;

export { isDict };

/** Non-empty truthiness for hook values: empty arrays/objects/strings, 0, and nullish/false are falsy. */
function isNonEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) {
    return false;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string") {
    return value.length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

export function firstNonEmpty(...values: unknown[]): unknown {
  return values.find(isNonEmptyValue);
}

export function deny(reason: string): Dict {
  return { decision: "deny", reason };
}

/** True for UUIDs and the conservative non-UUID ids the Daemon accepts. */
export function validConversationId(conversationId: string): boolean {
  return normalizeConversationId(conversationId) !== null;
}

let guardHostAdapterOverride: HostAdapter | null = null;

/** Override the host adapter used for artifact-path containment and hook codecs (tests/hosts). */
export function setGuardHostAdapter(adapter: HostAdapter | null): void {
  guardHostAdapterOverride = adapter;
}

/** Resolve the active host adapter for guard path/protocol rules. */
export function getGuardHostAdapter(
  env: HookEnv = process.env,
  payload?: Dict | null,
): HostAdapter {
  if (guardHostAdapterOverride) return guardHostAdapterOverride;
  if (String(env.BRAWN_HOST ?? "").trim()) {
    return getDefaultHostAdapter(env);
  }
  const fromEnv = getDefaultHostAdapter(env);
  if (fromEnv.name !== "generic") return fromEnv;
  try {
    const meta = readDaemonMetadata(resolveStateDir(env));
    if (meta && isPidAlive(meta.pid) && meta.host_adapter && meta.host_adapter !== "generic") {
      return createHostAdapter({ host: meta.host_adapter, env });
    }
  } catch {
    // Fail open to contextual resolution when stateDir/metadata is unavailable.
  }
  return resolveContextualHostAdapter({ env, hookPayload: payload ?? null });
}

/** Resolve the active host hook protocol codec for guard decoding/encoding. */
export function getGuardHookProtocol(
  env: HookEnv = process.env,
  payload?: Dict | null,
): HostHookProtocol {
  const adapter = getGuardHostAdapter(env, payload);
  return adapter.getHookProtocol?.() ?? genericHookProtocol;
}

/** Conversation id carried by a hook payload, decoded through the active host protocol. */
export function hookConversationId(
  payload: Dict,
  env: HookEnv = process.env,
): string {
  return getGuardHookProtocol(env, payload).decodeEvent(payload).conversationId;
}

function* stringValues(value: unknown): Generator<string> {
  if (typeof value === "string") {
    yield value;
  } else if (isDict(value)) {
    for (const item of Object.values(value)) {
      yield* stringValues(item);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      yield* stringValues(item);
    }
  }
}

function firstStr(mapping: Dict, keys: string[]): string | null {
  for (const key of keys) {
    const value = mapping[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return null;
}

/**
 * Unwrap a value AGY double-encoded as a JSON string literal.
 *
 * MCP calls arrive as `ToolName: "\"inspect_task\""` / `ServerName:
 * "\"brawn_brawn_bridge\""`, i.e. the inner argument is a quoted JSON
 * string. Comparing the raw text against a tool name therefore never matched,
 * which silently disabled every MCP-level guard.
 */
export function plainString(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  let text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") {
        text = parsed.trim();
      }
    } catch {
      text = text.slice(1, -1).trim();
    }
  }
  return text;
}

/** Collect values for known keys, without the all-nested-strings fallback. */
export function collectKnown(args: Dict, keys: string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string") {
      out.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (["string", "number", "boolean"].includes(typeof item)) out.push(String(item));
      }
    } else if (isDict(value)) {
      out.push(...stringValues(value));
    }
  }
  return out;
}

/** Collect values for known keys, falling back to all nested strings. */
export function collect(args: Dict, keys: string[]): string[] {
  let out: string[] = [];
  for (const key of keys) {
    if (!(key in args)) {
      continue;
    }
    const value = args[key];
    if (typeof value === "string") {
      out.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (["string", "number", "boolean"].includes(typeof item)) {
          out.push(String(item));
        }
      }
    } else if (isDict(value)) {
      out.push(...stringValues(value));
    }
  }
  if (out.length === 0) {
    out = [...stringValues(args)];
  }
  return out;
}

export function normalizeTool(name: string | null | undefined): string {
  if (!name) {
    return "";
  }
  let tool = plainString(String(name)).toLowerCase();
  for (const prefix of ["cortex_step_type_", "cortex_step_"]) {
    if (tool.startsWith(prefix)) {
      tool = tool.slice(prefix.length);
    }
  }
  // Direct MCP tool calls arrive as `mcp__<server>__<tool>` or
  // `<brawn-server>:<tool>`; reason about the bare tool name.
  if (tool.startsWith("mcp__")) {
    const marker = tool.indexOf("__", "mcp__".length);
    if (marker > 0 && marker + 2 < tool.length) {
      tool = tool.slice(marker + 2);
    }
  }
  if (/^brawn[^:]*:/.test(tool)) {
    tool = tool.slice(tool.indexOf(":") + 1);
  }
  return tool;
}

export function toolParts(payload: Dict): [string, Dict] {
  const rawCall = firstNonEmpty(payload.toolCall, payload.tool_call, payload.tool, {});
  const call: Dict = isDict(rawCall) ? rawCall : {};

  let name = firstStr(call, ["name", "toolName", "tool_name"]);
  if (name === null) {
    name = firstStr(payload, ["toolName", "tool_name", "name", "tool"]);
  }

  const rawArgs = firstNonEmpty(
    call.args,
    call.arguments,
    call.input,
    call.parameters,
    payload.toolInput,
    payload.tool_input,
    payload.toolArgs,
    payload.args,
    payload.arguments,
    payload.input,
    {},
  );
  const args = isDict(rawArgs) ? rawArgs : {};
  return [normalizeTool(name), args];
}

export function normalizedArg(args: Dict, keys: string[]): string {
  const value = firstNonEmpty(...keys.map((key) => args[key]));
  return typeof value === "string" ? plainString(value).trim().toLowerCase() : "";
}

/**
 * Resolve the Brawn tool name for an MCP wrapper or a direct tool call.
 *
 * `call_mcp_tool` nests the real name under `ToolName`; a direct Brawn tool
 * keeps it at the top level. Only these two shapes may record a panel intent.
 */
export function panelToolName(tool: string, args: Dict): string {
  const direct = normalizeTool(tool);
  if (BRAWN_TOOL_RE.test(direct)) return direct;
  const nested = firstNonEmpty(
    args.ToolName,
    args.toolName,
    args.tool_name,
    args.name,
  );
  return typeof nested === "string" ? normalizeTool(nested) : "";
}

export function isBrawnInvocation(tool: string, args: Dict): boolean {
  if (MCP_CALL_TOOLS.has(tool)) {
    const server = firstNonEmpty(args.ServerName, args.serverName, args.server_name, args.server);
    if (typeof server === "string" && /brawn/i.test(plainString(server))) {
      return true;
    }
    const nested = firstNonEmpty(args.ToolName, args.toolName, args.tool_name, args.name);
    return typeof nested === "string" && BRAWN_TOOL_RE.test(normalizeTool(nested));
  }
  // Direct MCP tool name (`mcp__<server>__dispatch_task`) or a bare tool name.
  return BRAWN_TOOL_RE.test(tool);
}

/**
 * Resolve the hook guard's two safety switches from environment overrides
 * (`BRAWN_STRICT_DELEGATE`, `BRAWN_POLL_GUARD_DISABLE` / `BRAWN_POLL_GUARD`),
 * defaulting to `true`.
 */
export function readHookGuardConfig(
  env: HookEnv = process.env,
): { strict_delegate: boolean; poll_guard_enabled: boolean; state_dir: string } {
  let stateDir = "";
  try {
    stateDir = resolveStateDir(env);
  } catch {
    stateDir = "";
  }
  return {
    strict_delegate: resolveStrictDelegate(stateDir, { env }),
    poll_guard_enabled: resolvePollGuardEnabled(stateDir, { env }),
    state_dir: stateDir,
  };
}

export function strictDelegationEnabled(env: HookEnv): boolean {
  return readHookGuardConfig(env).strict_delegate;
}

export function pollGuardEnabled(env: HookEnv): boolean {
  if (env.BRAWN_DIRECT_EDIT_EMERGENCY === "1") {
    return false;
  }
  return readHookGuardConfig(env).poll_guard_enabled;
}

/** Explicit falsy values bypass the native Orchestrator conflict prompt. */
export function nativeConflictPromptEnabled(env: HookEnv): boolean {
  return normalizeBooleanSetting(env.BRAWN_NATIVE_CONFLICT_PROMPT) !== false;
}

/** Host mode recorded by the running Daemon, or an explicit env override. */
export function resolveDaemonMode(
  stateDir: string,
  env: HookEnv,
): string | null {
  const forced = env.BRAWN_DAEMON_MODE;
  if (forced === "sidecar" || forced === "standalone") return forced;
  const metadata = readDaemonMetadata(stateDir);
  if (metadata === null) return null;
  // A crashed sidecar leaves discovery metadata behind; never arm a pill that
  // points at a dead Daemon. The env override above is authoritative.
  if (!isPidAlive(metadata.pid)) return null;
  return metadata.mode;
}
