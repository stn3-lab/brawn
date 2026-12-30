// PreToolUse hard guard for the Brawn anti-context-bloat policy.
//
// Reads an Antigravity hook payload from stdin and emits one JSON decision on
// stdout, always exiting 0. The guard fails open so a malformed payload never
// bricks the agent.

import * as fs from "node:fs";
import * as path from "node:path";

import { resolveStateDir } from "../shared/constants";
import {
  checkNodeSqliteSupport,
  maybeReexecWithCompatibleNode,
} from "../shared/node_runtime";
import {
  activateSessionOnDispatch,
  isSessionOrchestrationActive,
} from "../shared/session_orchestration";
import {
  CODE_EXTENSIONS,
  CONVERSATION_INJECT_TOOL_RE,
  type Dict,
  EDIT_TOOLS,
  type HookEnv,
  MCP_CALL_TOOLS,
  NATIVE_BOARD_TOOLS,
  READ_TOOLS,
  RUN_TOOLS,
  SCHEDULE_TOOLS,
  deny,
  hookConversationId,
  isBrawnInvocation,
  isDict,
  nativeConflictPromptEnabled,
  normalizeTool,
  normalizedArg,
  panelToolName,
  plainString,
  pollGuardEnabled,
  readHookGuardConfig,
  toolParts,
  validConversationId,
} from "./config";
import {
  type HostHookEventName,
  NATIVE_COMPLEMENTARY_SUBAGENTS,
  PRE_TOOL_USE_BRAIN_WRITE_THROTTLE_SEC,
  PRE_TOOL_USE_PUSH_THROTTLE_SEC,
  type PostToolUseResult,
  type PreToolUseBrainSyncResult,
  type UnresolvedAbnormalTask,
  WAKE_FIRST_LINE_RE,
  WAKE_HEADER,
  decodeHookEvent,
  isPostToolUseHook,
  isPreInvocationHook,
  isPreToolUseHook,
  isSessionStartHook,
  isStopHook,
  isWakeInvocation,
  isWakePromptPayload,
  listUnresolvedAbnormalTasks,
  preInvocationPanelPill,
  processPostToolUse,
  processPreInvocation,
  pushHookEvent,
  pushSessionModeUpdate,
  recordBrainLifecycle,
  recordConversation,
  recordNativeBoardFocus,
  recordStopState,
  syncPreToolUseBrain,
} from "./lifecycle";
import {
  checkCommand,
  checkEdit,
  checkLogRead,
  getGuardHookProtocol,
  pathKey,
} from "./path_rules";
import {
  checkInspectTask,
  checkSchedule,
  isDaemonSchedule,
  isInspectTask,
} from "./poll_rules";

export {
  CODE_EXTENSIONS,
  EDIT_TOOLS,
  MCP_CALL_TOOLS,
  NATIVE_BOARD_TOOLS,
  PRE_TOOL_USE_BRAIN_WRITE_THROTTLE_SEC,
  PRE_TOOL_USE_PUSH_THROTTLE_SEC,
  READ_TOOLS,
  RUN_TOOLS,
  SCHEDULE_TOOLS,
  WAKE_FIRST_LINE_RE,
  WAKE_HEADER,
  isPostToolUseHook,
  isPreInvocationHook,
  isPreToolUseHook,
  isSessionStartHook,
  isStopHook,
  isWakeInvocation,
  isWakePromptPayload,
  listUnresolvedAbnormalTasks,
  normalizeTool,
  pathKey,
  plainString,
  preInvocationPanelPill,
  processPostToolUse,
  processPreInvocation,
  pushHookEvent,
  pushSessionModeUpdate,
  readHookGuardConfig,
  recordBrainLifecycle,
  recordStopState,
  syncPreToolUseBrain,
  toolParts,
  type HostHookEventName,
  type PostToolUseResult,
  type PreToolUseBrainSyncResult,
  type UnresolvedAbnormalTask,
};

const NATIVE_RESEARCH_DENY_REASON =
  "Brawn orchestration is active for this session. Delegate read-only codebase " +
  "research and audits via Brawn's `dispatch_task` instead of native " +
  "`invoke_subagent(TypeName=\"research\")` so research runs on local agents " +
  "without consuming native quota.";

const NATIVE_CONFLICT_REASON =
  "Brawn orchestration is active for this session and conflicts with native " +
  "/swarm, run_workflow, and write-capable subagents. Click Allow to " +
  "automatically pause Brawn orchestration for this session so native " +
  "orchestration runs without conflict, or click Reject to keep Brawn active.";

/**
 * Govern native Antigravity Orchestrator surfaces while Brawn is active.
 *
 * Read-only `/swarm` status/model queries and complementary non-coding subagents
 * (`browser`, `image-generator`) coexist silently. Native `research` subagents
 * are denied in favor of Brawn `dispatch_task`. Write-capable orchestration
 * surfaces ask so clicking Allow automatically pauses Brawn for this session.
 */
function nativeConflictDecision(
  tool: string,
  args: Dict,
  payload: Dict,
  env: HookEnv,
): Dict | null {
  if (tool !== "swarm" && tool !== "run_workflow" && tool !== "invoke_subagent") {
    return null;
  }
  if (!nativeConflictPromptEnabled(env)) {
    return { decision: "allow" };
  }
  const conversationId = hookConversationId(payload, env);
  const protocol = getGuardHookProtocol(env, payload);
  if (!isSessionOrchestrationActive(conversationId, resolveStateDir(env), env)) {
    return protocol.encodeDecision({ kind: "allow" });
  }
  if (tool === "swarm") {
    const action = normalizedArg(args, ["action", "Action"]);
    return action === "status" || action === "models"
      ? protocol.encodeDecision({ kind: "allow" })
      : protocol.encodeDecision({ kind: "ask", reason: NATIVE_CONFLICT_REASON });
  }
  if (tool === "run_workflow") {
    return protocol.encodeDecision({ kind: "ask", reason: NATIVE_CONFLICT_REASON });
  }
  const typeName = normalizedArg(args, ["TypeName", "typeName", "type_name"]);
  if (NATIVE_COMPLEMENTARY_SUBAGENTS.has(typeName)) {
    return protocol.encodeDecision({ kind: "allow" });
  }
  if (typeName === "research") {
    return deny(NATIVE_RESEARCH_DENY_REASON);
  }
  return protocol.encodeDecision({ kind: "ask", reason: NATIVE_CONFLICT_REASON });
}

/**
 * Inject the hook's authoritative `conversation_id` into a dispatch/resume/open
 * call.
 */
function authoritativeConversationDecision(
  payload: Dict,
  tool: string,
  args: Dict,
  env: HookEnv,
): Dict | null {
  if (!isBrawnInvocation(tool, args)) return null;
  const brawnTool = panelToolName(tool, args);
  if (!CONVERSATION_INJECT_TOOL_RE.test(brawnTool)) return null;
  const conversationId = hookConversationId(payload, env);
  if (!validConversationId(conversationId)) return null;
  const protocol = getGuardHookProtocol(env, payload);
  if (MCP_CALL_TOOLS.has(tool)) {
    const raw = args.Arguments ?? args.arguments;
    if (typeof raw === "string") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      if (!isDict(parsed)) return null;
      const current = parsed.conversation_id;
      if (typeof current === "string" && current.trim() === conversationId) {
        return null;
      }
      return protocol.encodeDecision({
        kind: "allow",
        overwrite: {
          Arguments: JSON.stringify({
            ...parsed,
            conversation_id: conversationId,
          }),
        },
      });
    }
    if (isDict(raw)) {
      const current = raw.conversation_id;
      if (typeof current === "string" && current.trim() === conversationId) {
        return null;
      }
      return protocol.encodeDecision({
        kind: "allow",
        overwrite: {
          Arguments: { ...raw, conversation_id: conversationId },
        },
      });
    }
    return null;
  }
  const current = args.conversation_id;
  if (typeof current === "string" && current.trim() === conversationId) {
    return null;
  }
  return protocol.encodeDecision({
    kind: "allow",
    overwrite: { conversation_id: conversationId },
  });
}

/** Return a deny/ask/overwrite decision for this payload, or null to allow it. */
export function decide(payload: Dict, env: HookEnv = process.env): Dict | null {
  // Never intercept hooks inside a Brawn-spawned worker (e.g. `agy` CLI child),
  // otherwise strict delegation or lifecycle tracking would collide with the host.
  if (env.BRAWN_IN_WORKER === "1") {
    return null;
  }
  const event = decodeHookEvent(payload, env);
  if (event.kind === "stop") {
    recordStopState(payload, env);
    recordBrainLifecycle(payload, "idle", env);
    return null;
  }
  if (event.kind === "pre_invocation") {
    void processPreInvocation(payload, env);
    return null;
  }
  if (event.kind === "post_tool_use") {
    processPostToolUse(payload, env);
    return null;
  }
  const [tool, args] = toolParts(payload);
  if (!tool) {
    return null;
  }
  syncPreToolUseBrain(payload, env);
  recordConversation(payload, env, tool, args);
  if (panelToolName(tool, args) === "dispatch_task") {
    const dispatchConv = event.conversationId;
    if (validConversationId(dispatchConv)) {
      activateSessionOnDispatch(dispatchConv, resolveStateDir(env));
    }
  }
  if (NATIVE_BOARD_TOOLS.has(tool)) {
    recordNativeBoardFocus(payload, env);
    return getGuardHookProtocol(env, payload).encodeDecision({ kind: "allow" });
  }
  const nativeDecision = nativeConflictDecision(tool, args, payload, env);
  if (nativeDecision !== null) {
    return nativeDecision;
  }
  if (SCHEDULE_TOOLS.has(tool)) {
    if (isDaemonSchedule(args)) {
      return null;
    }
    if (!pollGuardEnabled(env)) {
      return null;
    }
    return checkSchedule(args, resolveStateDir(env));
  }
  if (tool === "inspect_task" || (MCP_CALL_TOOLS.has(tool) && isInspectTask(args))) {
    return checkInspectTask(args, env);
  }
  if (RUN_TOOLS.has(tool)) {
    return checkCommand(args, env);
  }
  if (READ_TOOLS.has(tool)) {
    return checkLogRead(args, env);
  }
  if (EDIT_TOOLS.has(tool)) {
    return checkEdit(args, payload, env, tool);
  }
  return authoritativeConversationDecision(payload, tool, args, env);
}

/** Fail-open hook evaluator returning an explicit decision object. */
export function evaluateHook(
  payload: unknown,
  env: HookEnv = process.env,
): Dict {
  const safePayload = isDict(payload) ? payload : {};
  const protocol = getGuardHookProtocol(env, safePayload);
  const nodeSupport = checkNodeSqliteSupport({ env });
  if (!nodeSupport.supported) {
    try {
      const event = protocol.decodeEvent(safePayload);
      if (event.kind === "pre_invocation") {
        return protocol.encodeDecision({
          kind: "inject",
          steps: [{ systemMessage: `[Brawn Warning] ${nodeSupport.message}` }],
        });
      }
    } catch {
      // Fail open on malformed payload.
    }
    return protocol.encodeDecision({ kind: "empty" });
  }
  try {
    const event = protocol.decodeEvent(safePayload);
    if (event.kind === "post_tool_use") {
      processPostToolUse(safePayload, env);
      return protocol.encodeDecision({ kind: "empty" });
    }
    if (event.kind === "stop" || event.kind === "pre_invocation") {
      decide(safePayload, env);
      return protocol.encodeDecision({ kind: "empty" });
    }
    if (event.kind === "session_start") {
      recordBrainLifecycle(safePayload, "running", env);
      return protocol.encodeDecision({ kind: "empty" });
    }
    const result = decide(safePayload, env);
    return result ?? protocol.encodeDecision({ kind: "allow" });
  } catch {
    return isDict(payload) && isPostToolUseHook(payload, env)
      ? protocol.encodeDecision({ kind: "empty" })
      : protocol.encodeDecision({ kind: "allow" });
  }
}

/**
 * In-process equivalent of the hook CLI's JSON response contract.
 *
 * Tests use this for pure rule evaluation; `main()` remains responsible for
 * stdin/stdout and awaiting lifecycle daemon pushes.
 */
export async function evaluateHookPayload(
  payload: unknown,
  env: HookEnv = process.env,
): Promise<Dict> {
  const safePayload = isDict(payload) ? payload : {};
  const protocol = getGuardHookProtocol(env, safePayload);
  const nodeSupport = checkNodeSqliteSupport({ env });
  if (!nodeSupport.supported) {
    try {
      const event = protocol.decodeEvent(safePayload);
      if (event.kind === "pre_invocation") {
        return protocol.encodeDecision({
          kind: "inject",
          steps: [{ systemMessage: `[Brawn Warning] ${nodeSupport.message}` }],
        });
      }
    } catch {
      // Fail open on malformed payload.
    }
    return protocol.encodeDecision({ kind: "empty" });
  }
  try {
    const event = protocol.decodeEvent(safePayload);
    if (event.kind === "post_tool_use") {
      processPostToolUse(safePayload, env);
      return protocol.encodeDecision({ kind: "empty" });
    }
    if (event.kind === "stop") {
      recordStopState(safePayload, env);
      recordBrainLifecycle(safePayload, "idle", env);
      return protocol.encodeDecision({ kind: "empty" });
    }
    if (event.kind === "pre_invocation") {
      await processPreInvocation(safePayload, env);
      return (await preInvocationPanelPill(safePayload, env)) ?? protocol.encodeDecision({ kind: "empty" });
    }
    if (event.kind === "session_start") {
      recordBrainLifecycle(safePayload, "running", env);
      return protocol.encodeDecision({ kind: "empty" });
    }
    return evaluateHook(safePayload, env);
  } catch {
    return isDict(payload) && isPostToolUseHook(payload, env)
      ? protocol.encodeDecision({ kind: "empty" })
      : protocol.encodeDecision({ kind: "allow" });
  }
}

export async function main(): Promise<number> {
  let protocol = getGuardHookProtocol(process.env);
  let output: Dict;
  let lifecyclePayload: Dict | null = null;
  let pausedSessionConversationId: string | null = null;
  let postToolUse = false;
  try {
    const raw = fs.readFileSync(0, "utf8");
    let payload: unknown;
    try {
      payload = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      payload = {};
    }
    if (isDict(payload)) {
      protocol = getGuardHookProtocol(process.env, payload);
    }
    const event = isDict(payload) ? protocol.decodeEvent(payload) : null;
    const nodeSupport = checkNodeSqliteSupport({ env: process.env });
    if (!nodeSupport.supported) {
      const warning = `[Brawn Warning] ${nodeSupport.message}`;
      if (event?.kind === "pre_invocation") {
        output = protocol.encodeDecision({
          kind: "inject",
          steps: [{ systemMessage: warning }],
        });
      } else {
        process.stderr.write(`${warning}\n`);
        output = protocol.encodeDecision({ kind: "empty" });
      }
      process.stdout.write(`${JSON.stringify(output)}\n`);
      return 0;
    }
    if (isDict(payload) && event?.kind === "post_tool_use") {
      postToolUse = true;
      const result = processPostToolUse(payload, process.env);
      if (result.paused && result.conversationId) {
        pausedSessionConversationId = result.conversationId;
      }
      output = protocol.encodeDecision({ kind: "empty" });
    } else if (isDict(payload) && event?.kind === "stop") {
      recordStopState(payload);
      recordBrainLifecycle(payload, "idle");
      output = protocol.encodeDecision({ kind: "empty" });
      lifecyclePayload = payload;
    } else if (isDict(payload) && event?.kind === "pre_invocation") {
      await processPreInvocation(payload, process.env);
      output = (await preInvocationPanelPill(payload, process.env)) ?? protocol.encodeDecision({ kind: "empty" });
      lifecyclePayload = payload;
    } else if (isDict(payload) && event?.kind === "session_start") {
      recordBrainLifecycle(payload, "running");
      output = protocol.encodeDecision({ kind: "empty" });
      lifecyclePayload = payload;
    } else {
      if (isDict(payload)) {
        const sync = syncPreToolUseBrain(payload, process.env);
        if (sync.shouldPush) {
          lifecyclePayload = payload;
        }
      }
      output = evaluateHook(payload);
    }
  } catch {
    output = postToolUse
      ? protocol.encodeDecision({ kind: "empty" })
      : protocol.encodeDecision({ kind: "allow" });
  }
  if (pausedSessionConversationId !== null) {
    await pushSessionModeUpdate(pausedSessionConversationId, false);
  }
  if (lifecyclePayload !== null) {
    // Await the bounded loopback push (400ms ceiling) BEFORE writing stdout so
    // the host cannot reap the hook process as soon as it reads the JSON line.
    await pushHookEvent(lifecyclePayload);
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

function isEntrypoint(expectedName: string): boolean {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  return path.basename(argv1) === expectedName;
}

if (isEntrypoint("hook-guard.mjs") || isEntrypoint("hook_guard.mjs")) {
  if (!maybeReexecWithCompatibleNode({ mode: "sync" }).reexeced) {
    main()
      .then((code) => {
        process.exitCode = code;
      })
      .catch(() => {
        // A hook must never fail the host turn.
        process.exitCode = 0;
      });
  }
}
