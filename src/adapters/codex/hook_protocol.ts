// Codex hook wire protocol codec.
//
// Translates Codex's `hooks.json` stdin JSON payloads (`hook_event_name`,
// `session_id`, `cwd`, `transcript_path`, `tool_name`, `tool_input`, `prompt`)
// and response format (`hookSpecificOutput` / `permissionDecision` /
// `additionalContext`) to and from host-neutral guard types.

import { asString, isDict } from "../../shared/utils";
import type {
  HostHookProtocol,
  NeutralHookDecision,
  NeutralHookEvent,
  NeutralHookEventKind,
  NeutralHookInjectionStep,
} from "../types";
import { resolveCodexHome } from "./platform_discovery";
import { findCodexRolloutPath } from "./thread_store";

type Dict = Record<string, any>;

function classifyCodexHookKind(payload: Dict): NeutralHookEventKind {
  const name = asString(payload.hook_event_name ?? payload.hookEventName ?? payload.hookEvent);
  if (name) {
    if (/^stop$/i.test(name)) return "stop";
    if (/^user[_-]?prompt[_-]?submit$/i.test(name) || /^pre[_-]?invocation$/i.test(name)) {
      return "pre_invocation";
    }
    if (/^session[_-]?start$/i.test(name)) return "session_start";
    if (/^post[_-]?tool[_-]?use$/i.test(name)) return "post_tool_use";
    if (/^pre[_-]?tool[_-]?use$/i.test(name)) return "pre_tool_use";
  }
  if (asString(payload.tool_name ?? payload.toolName)) {
    return "pre_tool_use";
  }
  if (asString(payload.prompt)) {
    return "pre_invocation";
  }
  return "unknown";
}

function collectCodexPromptTexts(payload: Dict): string[] {
  const texts: string[] = [];
  for (const key of ["prompt", "user_prompt", "message", "text"] as const) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) {
      texts.push(value);
    }
  }
  return texts;
}

/** Decode a Codex `hooks.json` stdin JSON payload into a host-neutral event. */
export function decodeCodexHookEvent(rawPayload: Dict): NeutralHookEvent {
  const payload = isDict(rawPayload) ? rawPayload : {};
  const kind = classifyCodexHookKind(payload);
  const conversationId = asString(
    payload.session_id ??
      payload.sessionId ??
      payload.thread_id ??
      payload.threadId ??
      payload.conversation_id ??
      payload.conversationId,
  );
  const rawInv = payload.invocation_num ?? payload.invocationNum;
  const fullyIdle =
    payload.fully_idle === true ||
    payload.fullyIdle === true ||
    (kind === "stop" && payload.stop_hook_active !== true);

  return {
    kind,
    conversationId,
    artifactDir: null,
    invocationNum:
      typeof rawInv === "number" && Number.isFinite(rawInv) ? Math.trunc(rawInv) : 0,
    fullyIdle,
    terminationReason: payload.termination_reason ?? payload.reason ?? null,
    executionNum: payload.execution_num ?? null,
    promptTexts: collectCodexPromptTexts(payload),
    raw: payload,
  };
}

/** Encode neutral injection steps into Codex's `hookSpecificOutput.additionalContext` format. */
export function encodeCodexInjectionSteps(
  steps: NeutralHookInjectionStep[],
): Record<string, any> {
  const additionalContext = steps
    .map((step) => asString(step.systemMessage))
    .filter(Boolean)
    .join("\n\n");
  if (!additionalContext) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext,
    },
  };
}

/** Encode a host-neutral guard decision into Codex's `hooks.json` wire response. */
export function encodeCodexHookDecision(decision: NeutralHookDecision): Dict {
  switch (decision.kind) {
    case "empty":
      return {};
    case "allow":
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          ...(decision.overwrite ? { updatedInput: decision.overwrite } : {}),
        },
      };
    case "deny":
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: decision.reason,
        },
      };
    case "ask":
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: decision.reason,
        },
      };
    case "inject":
      return decision.steps.length > 0 ? encodeCodexInjectionSteps(decision.steps) : {};
  }
}

/** Strip Codex environment wrappers from user prompt text. */
export function unwrapCodexUserPrompt(rawText: string): string {
  if (typeof rawText !== "string") return "";
  return rawText
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
    .trim();
}

/** Resolve the rollout transcript path for a Codex hook event. */
export function resolveCodexHookTranscriptPath(
  event: NeutralHookEvent,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const explicit = asString(event.raw?.transcript_path ?? event.raw?.transcriptPath);
  if (explicit) return explicit;
  if (!event.conversationId) return null;
  return findCodexRolloutPath(event.conversationId, resolveCodexHome({ env }));
}

/** Codex implementation of `HostHookProtocol`. */
export const codexHookProtocol: HostHookProtocol = {
  decodeEvent: decodeCodexHookEvent,
  encodeDecision: encodeCodexHookDecision,
  encodeInjectionSteps: encodeCodexInjectionSteps,
  unwrapUserPrompt: unwrapCodexUserPrompt,
  panelPillMarkdown: () => null,
  resolveTranscriptPath: resolveCodexHookTranscriptPath,
};
