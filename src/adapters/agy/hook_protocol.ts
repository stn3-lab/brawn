// Antigravity hook wire protocol codec.
//
// Translates Antigravity's hook JSON wire format (`cascadeId`/`cascade_id`,
// `<USER_REQUEST>`, `PreInvocation`/`Stop`/`SessionStart`, `injectSteps`, and
// `[Brawn](sidecar://brawn/cockpit/)` pill rendering) to and from host-neutral
// `NeutralHookEvent` / `NeutralHookDecision` structures.

import * as os from "node:os";
import * as path from "node:path";

import { isDict } from "../../shared/utils";
import type {
  HostHookProtocol,
  NeutralHookDecision,
  NeutralHookEvent,
  NeutralHookEventKind,
  NeutralHookInjectionStep,
} from "../types";
import { resolveAntigravityTranscriptPath, transcriptPathInBrainDir } from "./platform_discovery";

type Dict = Record<string, any>;

/** Exact markdown pill that the Antigravity sidecar renders as a one-click button. */
export const AGY_PANEL_PILL_MARKDOWN = "[Brawn](sidecar://brawn/cockpit/)";

const USER_REQUEST_TAG_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;

const PROMPT_TEXT_KEYS = [
  "prompt",
  "Prompt",
  "message",
  "Message",
  "text",
  "Text",
  "content",
  "Content",
  "userPrompt",
  "user_prompt",
  "input",
  "Input",
  "invocation",
  "Invocation",
  "args",
  "Args",
] as const;

function firstNonEmpty(...values: unknown[]): unknown {
  for (const value of values) {
    if (value === null || value === undefined || value === false) continue;
    if (typeof value === "number" && value === 0) continue;
    if (typeof value === "string" && value.length === 0) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (typeof value === "object" && Object.keys(value as Record<string, unknown>).length === 0) {
      continue;
    }
    return value;
  }
  return undefined;
}

/** Extract conversation id from an Antigravity hook payload (`conversationId` / `cascadeId` / `sessionId`). */
export function extractAgyConversationId(payload: Dict): string {
  const raw = firstNonEmpty(
    payload.conversationId,
    payload.conversation_id,
    payload.sessionId,
    payload.session_id,
    payload.cascadeId,
    payload.cascade_id,
  );
  return typeof raw === "string" ? raw.trim() : "";
}

/** Collect prompt/message-like strings from an Antigravity PreInvocation payload. */
export function collectAgyPromptTexts(payload: Dict, depth = 0): string[] {
  if (depth > 3) return [];
  const texts: string[] = [];
  for (const key of PROMPT_TEXT_KEYS) {
    if (!(key in payload)) continue;
    const value = payload[key];
    if (typeof value === "string") {
      if (value.trim()) texts.push(value);
    } else if (isDict(value)) {
      texts.push(...collectAgyPromptTexts(value, depth + 1));
    }
  }
  return texts;
}

/** Classify an Antigravity hook payload into a host-neutral event kind. */
export function classifyAgyHookKind(payload: Dict): NeutralHookEventKind {
  const name = firstNonEmpty(payload.hookEventName, payload.hook_event_name, payload.hookEvent);
  if (typeof name === "string") {
    const trimmed = name.trim();
    if (/^stop$/i.test(trimmed)) return "stop";
    if (/^pre[_-]?invocation$/i.test(trimmed)) return "pre_invocation";
    if (/^session[_-]?start$/i.test(trimmed)) return "session_start";
    if (/^post[_-]?tool[_-]?use$/i.test(trimmed)) return "post_tool_use";
    if (/^pre[_-]?tool[_-]?use$/i.test(trimmed)) return "pre_tool_use";
  }
  if (typeof payload.fullyIdle === "boolean" || typeof payload.fully_idle === "boolean") {
    return "stop";
  }
  const hasTool = Boolean(
    firstNonEmpty(
      isDict(payload.toolCall) ? payload.toolCall.name ?? payload.toolCall.toolName ?? payload.toolCall.tool_name : null,
      isDict(payload.tool_call) ? payload.tool_call.name ?? payload.tool_call.toolName ?? payload.tool_call.tool_name : null,
      payload.toolName,
      payload.tool_name,
      payload.name,
      typeof payload.tool === "string" ? payload.tool : null,
    ),
  );
  return hasTool ? "pre_tool_use" : "unknown";
}

/** Decode an Antigravity hook wire payload into a host-neutral event. */
export function decodeAgyHookEvent(rawPayload: Dict): NeutralHookEvent {
  const payload = isDict(rawPayload) ? rawPayload : {};
  const artifactDirRaw = firstNonEmpty(
    payload.artifactDirectoryPath,
    payload.artifact_directory_path,
  );
  const rawInv = payload.invocationNum ?? payload.invocation_num;
  return {
    kind: classifyAgyHookKind(payload),
    conversationId: extractAgyConversationId(payload),
    artifactDir: typeof artifactDirRaw === "string" && artifactDirRaw.trim() ? artifactDirRaw.trim() : null,
    invocationNum:
      typeof rawInv === "number" && Number.isFinite(rawInv) ? Math.trunc(rawInv) : 0,
    fullyIdle: payload.fullyIdle === true || payload.fully_idle === true,
    terminationReason:
      firstNonEmpty(payload.terminationReason, payload.termination_reason) ?? null,
    executionNum: payload.executionNum ?? payload.execution_num ?? null,
    promptTexts: collectAgyPromptTexts(payload),
    raw: payload,
  };
}

/** Encode neutral injection steps into Antigravity's `PreInvocationHookResult.injectSteps` format. */
export function encodeAgyInjectionSteps(
  steps: NeutralHookInjectionStep[],
): {
  injectSteps: Array<{
    systemMessage: {
      systemMessage: string;
      metadata?: { user_markdown: string };
    };
  }>;
} {
  return {
    injectSteps: steps.map((step) => ({
      systemMessage: {
        systemMessage: step.systemMessage,
        ...(step.userMarkdown !== undefined
          ? { metadata: { user_markdown: step.userMarkdown } }
          : {}),
      },
    })),
  };
}

/** Encode a host-neutral hook decision into Antigravity's JSON wire response. */
export function encodeAgyHookDecision(decision: NeutralHookDecision): Dict {
  switch (decision.kind) {
    case "empty":
      return {};
    case "allow":
      return decision.overwrite
        ? { decision: "allow", overwrite: decision.overwrite }
        : { decision: "allow" };
    case "deny":
      return { decision: "deny", reason: decision.reason };
    case "ask":
      return { decision: "ask", reason: decision.reason };
    case "inject":
      return decision.steps.length > 0 ? encodeAgyInjectionSteps(decision.steps) : {};
  }
}

/** Unwrap Antigravity's `<USER_REQUEST>...</USER_REQUEST>` wrapper if present. */
export function unwrapAgyUserPrompt(rawText: string): string {
  if (typeof rawText !== "string") return "";
  const wrapped = USER_REQUEST_TAG_RE.exec(rawText);
  return (wrapped ? wrapped[1] : rawText).trim();
}

/** Resolve the transcript path for an Antigravity PreInvocation hook payload. */
export function resolveAgyHookTranscriptPath(
  event: NeutralHookEvent,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!event.conversationId) return null;
  if (event.artifactDir) {
    return path.join(event.artifactDir, ".system_generated", "logs", "transcript.jsonl");
  }
  const brainOverride = (env.BRAWN_BRAIN_DIR ?? "").trim();
  if (brainOverride) {
    return transcriptPathInBrainDir(brainOverride, event.conversationId);
  }
  return resolveAntigravityTranscriptPath(
    event.conversationId,
    path.join(os.homedir(), ".gemini", "antigravity"),
  );
}

/**
 * True when a raw hook payload or sidecar override uses Antigravity's hook
 * wire contract (used only when neither `BRAWN_HOST` nor an injected adapter
 * explicitly selects another host).
 */
export function isAgyHookWirePayload(
  payload?: Dict | null,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.BRAWN_DAEMON_MODE === "sidecar") return true;
  if (!payload || !isDict(payload)) return false;
  if (
    "cascadeId" in payload ||
    "cascade_id" in payload ||
    "artifactDirectoryPath" in payload ||
    "artifact_directory_path" in payload ||
    "toolCall" in payload ||
    "fullyIdle" in payload
  ) {
    return true;
  }
  const eventName = firstNonEmpty(
    payload.hookEventName,
    payload.hook_event_name,
    payload.hookEvent,
  );
  return (
    typeof eventName === "string" &&
    /^(?:pre[_-]?invocation|pre[_-]?tool[_-]?use|post[_-]?tool[_-]?use|stop|session[_-]?start)$/i.test(
      eventName.trim(),
    )
  );
}

/** Antigravity implementation of `HostHookProtocol`. */
export const agyHookProtocol: HostHookProtocol = {
  decodeEvent: decodeAgyHookEvent,
  encodeDecision: encodeAgyHookDecision,
  encodeInjectionSteps: encodeAgyInjectionSteps,
  unwrapUserPrompt: unwrapAgyUserPrompt,
  panelPillMarkdown: () => AGY_PANEL_PILL_MARKDOWN,
  resolveTranscriptPath: resolveAgyHookTranscriptPath,
};
