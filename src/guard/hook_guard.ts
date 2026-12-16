// PreToolUse hard guard for the Brawn anti-context-bloat policy.
//
// Reads an Antigravity hook payload from stdin and emits one JSON decision on
// stdout, always exiting 0. The guard fails open so a malformed payload never
// bricks the agent.

import * as fs from "node:fs";
import * as path from "node:path";

import { resolveStateDir } from "../shared/constants";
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
  WAKE_FIRST_LINE_RE,
  WAKE_HEADER,
  isPostToolUseHook,
  isPreInvocationHook,
  isPreToolUseHook,
  isSessionStartHook,
  isStopHook,
  isWakeInvocation,
  isWakePromptPayload,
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
  const conversationId = hookConversationId(payload);
  if (!isSessionOrchestrationActive(conversationId, resolveStateDir(env), env)) {
    return { decision: "allow" };
  }
  if (tool === "swarm") {
    const action = normalizedArg(args, ["action", "Action"]);
    return action === "status" || action === "models"
      ? { decision: "allow" }
      : { decision: "ask", reason: NATIVE_CONFLICT_REASON };
  }
  if (tool === "run_workflow") {
    return { decision: "ask", reason: NATIVE_CONFLICT_REASON };
  }
  const typeName = normalizedArg(args, ["TypeName", "typeName", "type_name"]);
  if (NATIVE_COMPLEMENTARY_SUBAGENTS.has(typeName)) {
    return { decision: "allow" };
  }
  if (typeName === "research") {
    return deny(NATIVE_RESEARCH_DENY_REASON);
  }
  return { decision: "ask", reason: NATIVE_CONFLICT_REASON };
}

/**
 * Inject the hook's authoritative `conversation_id` into a dispatch/resume/open
 * call.
 *
 * Antigravity's `PreToolUse` contract supports a top-level `overwrite` object
 * that is shallow-merged into the tool call arguments. Returning `null` keeps
 * the response to a plain `{"decision":"allow"}` so an already-correct call
 * produces zero rewrite noise.
 */
function authoritativeConversationDecision(
  payload: Dict,
  tool: string,
  args: Dict,
): Dict | null {
  if (!isBrawnInvocation(tool, args)) return null;
  const brawnTool = panelToolName(tool, args);
  if (!CONVERSATION_INJECT_TOOL_RE.test(brawnTool)) return null;
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) return null;
  if (MCP_CALL_TOOLS.has(tool)) {
    const raw = args.Arguments ?? args.arguments;
    // Preserve the caller's wire type: production `call_mcp_tool` carries
    // `Arguments` as a JSON string. A failed parse must leave the original
    // call untouched instead of replacing its arguments with an empty object.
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
      return {
        decision: "allow",
        overwrite: {
          Arguments: JSON.stringify({
            ...parsed,
            conversation_id: conversationId,
          }),
        },
      };
    }
    if (isDict(raw)) {
      const current = raw.conversation_id;
      if (typeof current === "string" && current.trim() === conversationId) {
        return null;
      }
      return {
        decision: "allow",
        overwrite: {
          Arguments: { ...raw, conversation_id: conversationId },
        },
      };
    }
    return null;
  }
  const current = args.conversation_id;
  if (typeof current === "string" && current.trim() === conversationId) {
    return null;
  }
  return {
    decision: "allow",
    overwrite: { conversation_id: conversationId },
  };
}

/** Return a deny decision for this payload, or null to allow it. */
export function decide(payload: Dict, env: HookEnv = process.env): Dict | null {
  // Never intercept hooks inside a Brawn-spawned worker (e.g. `agy` CLI child),
  // otherwise strict delegation or lifecycle tracking would collide with the host.
  if (env.BRAWN_IN_WORKER === "1") {
    return null;
  }
  if (isStopHook(payload)) {
    recordStopState(payload, env);
    recordBrainLifecycle(payload, "idle", env);
    // `Stop` is a lifecycle event, not human prompt activity: writing the panel
    // tracker here let another session's turn-end hijack a manual `+` panel.
    // Wake routing (`active_conversation.json`) and wake anchors stay untouched.
    return null;
  }
  if (isPreInvocationHook(payload)) {
    // A completion wake-up also fires PreInvocation, but it is NOT a human
    // prompt. Async callers (`evaluateHookPayload` / `main`) await this directly.
    void processPreInvocation(payload, env);
    return null;
  }
  if (isPostToolUseHook(payload)) {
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
    const dispatchConv = hookConversationId(payload);
    if (validConversationId(dispatchConv)) {
      activateSessionOnDispatch(dispatchConv, resolveStateDir(env));
    }
  }
  // Tool calls are model activity, never human prompts, so they must not
  // refresh the human-prompt binding.
  if (NATIVE_BOARD_TOOLS.has(tool)) {
    // The board is native and already owns the conversation's focus. Record it
    // for this exact conversation so later PreInvocation hooks do not move the
    // panel/wake binding, then allow the read/interaction through.
    recordNativeBoardFocus(payload, env);
    return { decision: "allow" };
  }
  const nativeDecision = nativeConflictDecision(tool, args, payload, env);
  if (nativeDecision !== null) {
    return nativeDecision;
  }
  if (SCHEDULE_TOOLS.has(tool)) {
    // Daemon schedules (`swarm_monitor`, user cron) are not model polling and
    // are always legitimate, regardless of any running Brawn job.
    if (isDaemonSchedule(args)) {
      return null;
    }
    // The schedule guard is part of the poll guard: disabling polling also
    // allows `schedule` timers (its own running-jobs check still applies when
    // the guard is enabled).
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
  return authoritativeConversationDecision(payload, tool, args);
}

/** Fail-open hook evaluator returning an explicit decision object. */
export function evaluateHook(
  payload: unknown,
  env: HookEnv = process.env,
): Dict {
  try {
    const safePayload = isDict(payload) ? payload : {};
    if (isPostToolUseHook(safePayload)) {
      processPostToolUse(safePayload, env);
      return {};
    }
    if (isStopHook(safePayload) || isPreInvocationHook(safePayload)) {
      // Lifecycle observation hooks must answer `{}`: a PreToolUse-style
      // `allow` decision is unsupported for Stop and would be logged as an
      // error by AGY.
      decide(safePayload, env);
      return {};
    }
    if (isSessionStartHook(safePayload)) {
      recordBrainLifecycle(safePayload, "running", env);
      return {};
    }
    const result = decide(safePayload, env);
    return result ?? { decision: "allow" };
  } catch {
    return isDict(payload) && isPostToolUseHook(payload) ? {} : { decision: "allow" };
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
  try {
    const safePayload = isDict(payload) ? payload : {};
    if (isPostToolUseHook(safePayload)) {
      processPostToolUse(safePayload, env);
      return {};
    }
    if (isStopHook(safePayload)) {
      recordStopState(safePayload, env);
      recordBrainLifecycle(safePayload, "idle", env);
      return {};
    }
    if (isPreInvocationHook(safePayload)) {
      await processPreInvocation(safePayload, env);
      return (await preInvocationPanelPill(safePayload, env)) ?? {};
    }
    if (isSessionStartHook(safePayload)) {
      recordBrainLifecycle(safePayload, "running", env);
      return {};
    }
    return evaluateHook(safePayload, env);
  } catch {
    return isDict(payload) && isPostToolUseHook(payload) ? {} : { decision: "allow" };
  }
}

export async function main(): Promise<number> {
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
    if (isDict(payload) && isPostToolUseHook(payload)) {
      // `PostToolUse` MUST answer `{}`: Antigravity rejects PreToolUse decision
      // fields on PostToolUse hooks.
      postToolUse = true;
      const result = processPostToolUse(payload, process.env);
      if (result.paused && result.conversationId) {
        pausedSessionConversationId = result.conversationId;
      }
      output = {};
    } else if (isDict(payload) && isStopHook(payload)) {
      // `Stop` has its own contract: `{"decision":"continue"}` blocks the stop
      // and any other value allows it. AGY logs an "unsupported hook decision"
      // for a PreToolUse-style `allow` here, so a Stop handler answers `{}`.
      recordStopState(payload);
      recordBrainLifecycle(payload, "idle");
      // Stop is lifecycle-only: it must never write the human-prompt tracker.
      output = {};
      lifecyclePayload = payload;
    } else if (isDict(payload) && isPreInvocationHook(payload)) {
      // PreInvocation answers `{}` as well: it is an observation hook, not a
      // PreToolUse decision, and any decision value would be rejected. The
      // sidecar cockpit pill is the one supported exception.
      await processPreInvocation(payload, process.env);
      output = (await preInvocationPanelPill(payload, process.env)) ?? {};
      lifecyclePayload = payload;
    } else if (isDict(payload) && isSessionStartHook(payload)) {
      recordBrainLifecycle(payload, "running");
      output = {};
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
    // Fail open: never brick AGY because a hook payload changed.
    // PreToolUse requires a "decision"; an empty {} is treated as a deny.
    // PostToolUse requires `{}` and rejects PreToolUse decision fields.
    output = postToolUse ? {} : { decision: "allow" };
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
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      // A hook must never fail the host turn.
      process.exitCode = 0;
    });
}
