// Hook lifecycle event classification, brain state sync, PreInvocation slash
// directives and sidecar pill injection, Stop state, conversation bindings,
// and bounded Daemon event pushes.

import * as os from "node:os";
import * as path from "node:path";

import {
  readBrainHookState,
  recordBrainIdle,
  recordBrainRunning,
} from "../cockpit/brain_state";
import { readDaemonMetadata } from "../daemon/lifecycle";
import { probeEnvironmentCapabilities } from "../jobs/capabilities";
import { resolveStateDir } from "../shared/constants";
import {
  mergeConversationState,
  readConversationState,
  updateConversationState,
} from "../shared/conversation_state";
import {
  hasAnyHistoricalJobs,
  markOnboardingPromptIntroduced,
  readOnboardingState,
} from "../shared/onboarding";
import {
  buildPanelPillInjection,
  claimSidecarPanelPillForTurn,
  PANEL_PILL_MARKDOWN,
} from "../shared/panel_pill";
import {
  clearWakeActivity,
  consumeWakeInflight,
  recordWakeActivity,
} from "../shared/panel_session";
import {
  applyBrawnSlashDirective,
  buildPreInvocationInjection,
  HIGH_TRUST_ORCHESTRATOR_BRIEF,
  isSessionOrchestrationActive,
  parseBrawnSlashCommand,
  PAUSED_ORCHESTRATOR_NOTICE,
  readLatestUserInputFromTranscript,
  setSessionOrchestrationMode,
  type BrawnSlashDirective,
  type PreInvocationHookInjection,
} from "../shared/session_orchestration";
import {
  EXECUTOR_NAMES,
  readUnifiedSettings,
  resolveAutoOpenPanel,
} from "../shared/settings";
import { recordScopedConversationBinding } from "../wake/conversation_binding";
import {
  type Dict,
  type HookEnv,
  ORCHESTRATION_TOOL_RE,
  firstNonEmpty,
  hookConversationId,
  isBrawnInvocation,
  isDict,
  normalizedArg,
  panelToolName,
  resolveDaemonMode,
  toolParts,
  validConversationId,
} from "./config";
import { hookProjectRoot } from "./path_rules";

/** Brawn's injected completion message always starts with this header. */
export const WAKE_HEADER = "[Brawn]";

/**
 * The exact structured wake preamble emitted by `buildNotification()` in
 * `src/notifier.ts`:
 *   - single job: `[Brawn] <title> <status>（<job_id>…）`
 *   - batch:      `[Brawn] <n> 个子任务已结束：`
 *
 * Requiring the header at the START of the trimmed first line (followed by
 * whitespace and content) is what separates an injected wake from ordinary
 * human prose that merely mentions the product name mid-sentence.
 */
export const WAKE_FIRST_LINE_RE = /^\[Brawn\]\s+\S/;

/** Throttle thresholds for `PreToolUse` brain-running heartbeats. */
export const PRE_TOOL_USE_BRAIN_WRITE_THROTTLE_SEC = 2;
export const PRE_TOOL_USE_PUSH_THROTTLE_SEC = 5;

export interface PreToolUseBrainSyncResult {
  wrote: boolean;
  shouldPush: boolean;
}

/** Lifecycle event names accepted by the Daemon's hook-event endpoint. */
export type HostHookEventName = "stop" | "pre_invocation" | "session_start" | "tool_use";

/**
 * Remember which conversation just ran a tool.
 *
 * The MCP server cannot see the caller's conversation id, so the dispatch path
 * reads this binding to know where to deliver a job-completion wake-up. This is
 * a single small file write per tool call; it never touches the model context.
 */
export function recordConversation(
  payload: Dict,
  env: HookEnv,
  tool: string,
  args: Dict,
): void {
  // Only Brawn's own MCP calls may claim the wake-up target. Otherwise any
  // tool call in any other open conversation silently re-routes completions.
  if (!isBrawnInvocation(tool, args)) {
    return;
  }
  const brawnTool = panelToolName(tool, args);
  // Passive status polls (`app_get_dashboard_state`, `app_job_action`, ...) must
  // not refresh the binding. Only actions that own a conversation may do so.
  if (!ORCHESTRATION_TOOL_RE.test(brawnTool)) {
    return;
  }
  // The host's stdin `conversationId` is authoritative; model-supplied args are
  // advisory and may name a different (or stale) conversation.
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) {
    return;
  }
  // Scope the binding to this window's LS instance. Otherwise a tool call in
  // another Antigravity window overwrites the wake target for every session.
  const stateDir = resolveStateDir(env);
  recordScopedConversationBinding(stateDir, {
    conversationId,
    at: Math.floor(Date.now() / 1000),
    projectRoot: hookProjectRoot(payload),
    env,
  });
}

/**
 * Record a genuine human prompt.
 *
 * A real user turn must refresh `active_conversation.json` for this exact
 * scope. Without it, a session that only talks to MCP tools (no shell/file
 * hooks) keeps a binding that ages past the wake TTL and every new job is
 * stamped with a null origin.
 */
function recordHumanPrompt(payload: Dict, env: HookEnv): void {
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) return;
  recordScopedConversationBinding(resolveStateDir(env), {
    conversationId,
    at: Math.floor(Date.now() / 1000),
    projectRoot: hookProjectRoot(payload),
    env,
  });
}

/**
 * Persist deterministic board-member focus for exactly this conversation.
 *
 * A native board tool already owns the user's attention, so a later
 * PreInvocation in the same conversation must not move the panel/wake focus.
 * There is no TTL and no cross-conversation lookup.
 */
export function recordNativeBoardFocus(payload: Dict, env: HookEnv): void {
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) return;
  mergeConversationState(conversationId, resolveStateDir(env), {
    conversation_id: conversationId,
    native_board: true,
  });
}

function isNativeBoardConversation(conversationId: string, stateDir: string): boolean {
  if (!validConversationId(conversationId)) return false;
  return readConversationState(conversationId, stateDir).native_board === true;
}

/**
 * Collect prompt/message-like text carried by a PreInvocation payload.
 *
 * Antigravity has used several shapes over time (`prompt`, `message` under the
 * payload, or nested under `invocation`/`input`/`args`), so this walks the
 * common keys instead of assuming one. Only short-ish strings are inspected;
 * the wake header is the literal first line of every injected completion.
 */
function hookPromptTexts(payload: Dict, depth = 0): string[] {
  if (depth > 3) return [];
  const texts: string[] = [];
  const keys = [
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
  ];
  for (const key of keys) {
    if (!(key in payload)) continue;
    const value = payload[key];
    if (typeof value === "string") {
      if (value.trim()) texts.push(value);
    } else if (isDict(value)) {
      texts.push(...hookPromptTexts(value, depth + 1));
    }
  }
  return texts;
}

/**
 * True when this PreInvocation was triggered by a GeminiIron completion wake-up
 * rather than a human typing. Defense-in-depth alongside the wake-in-flight
 * token: the injected message always carries the `[Brawn]` header.
 */
export function isWakePromptPayload(payload: Dict): boolean {
  for (const text of hookPromptTexts(payload)) {
    const trimmed = text.trimStart();
    if (!trimmed) continue;
    // ONLY the first line may decide this. A header appearing mid-sentence
    // (e.g. "为什么 [Brawn] 的侧栏不显示？") is human prose, not a wake.
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (WAKE_FIRST_LINE_RE.test(firstLine)) return true;
  }
  return false;
}

/**
 * True when this PreInvocation is a GeminiIron completion wake-up.
 *
 * Two independent signals: the notifier's pre-delivery in-flight token (which
 * is consumed here, so it can never mask a later human turn) and the literal
 * `[Brawn]` wake header in the prompt payload (version drift fallback).
 */
export function isWakeInvocation(
  payload: Dict,
  env: HookEnv = process.env,
): boolean {
  const conversationId = hookConversationId(payload);
  const consumed = consumeWakeInflight(resolveStateDir(env), conversationId);
  return consumed || isWakePromptPayload(payload);
}

/** Complementary non-coding subagents that coexist silently alongside Brawn. */
export const NATIVE_COMPLEMENTARY_SUBAGENTS = new Set(["browser", "image-generator"]);

export interface PostToolUseResult {
  paused: boolean;
  conversationId: string;
}

/** Installed and enabled local agents for this stateDir + env. */
async function usableLocalAgents(
  stateDir: string,
  env: HookEnv,
): Promise<{
  usable: (typeof EXECUTOR_NAMES)[number][];
  settings: ReturnType<typeof readUnifiedSettings>;
}> {
  const settings = readUnifiedSettings(stateDir, { env });
  const disabled = new Set<string>(settings.disabled_executors ?? []);
  if (EXECUTOR_NAMES.every((name) => disabled.has(name))) {
    return { usable: [], settings };
  }
  const capabilities = await probeEnvironmentCapabilities({
    env,
    stateDir,
    defaultExecutor: settings.default_executor,
  });
  const usable = EXECUTOR_NAMES.filter(
    (name) => capabilities[name] === true && !disabled.has(name),
  );
  return { usable, settings };
}

function buildNoUsableAgentsGuidance(isSidecar = false): string {
  const openHint = isSidecar
    ? ` Include the Cockpit link ${PANEL_PILL_MARKDOWN} so they can open Brawn to configure agents and click Re-check.`
    : " Guide them to install one (or enable one in Brawn Settings) and click Re-check in the Brawn side panel.";
  return [
    "[Brawn — No Local Agents Available]",
    "0 local agents (`dsh`, `claude`, `codex`, `agy`) are currently installed and enabled, so Brawn orchestration stayed inactive.",
    `Do not dispatch a job yet (do not call \`dispatch_task\`). Briefly tell the user (3 lines max) that no local coding CLI is installed/enabled.${openHint}`,
  ].join("\n");
}

/**
 * Build the one-time bare `/brawn` first-run onboarding note if this is the
 * user's first activation with no historical jobs on disk.
 */
async function buildFirstRunOnboardingNote(
  stateDir: string,
  env: HookEnv,
  isSidecar: boolean,
): Promise<{ note: string; hasUsableAgents: boolean }> {
  const { usable, settings } = await usableLocalAgents(stateDir, env);
  if (usable.length > 0) {
    const defaultAgent = usable.includes(settings.default_executor)
      ? settings.default_executor
      : usable[0];
    return {
      hasUsableAgents: true,
      note: [
        "[Brawn First-Run Onboarding]",
        `Detected local agents: ${usable.join(", ")} (default: ${defaultAgent}).`,
        `Greet briefly (3 lines max), confirm \`${defaultAgent}\` is the default local agent, and suggest a quick starter prompt.`,
      ].join("\n"),
    };
  }
  return {
    hasUsableAgents: false,
    note: buildNoUsableAgentsGuidance(isSidecar),
  };
}

function appendPanelPillIfMissing(
  injection: PreInvocationHookInjection | null,
): PreInvocationHookInjection {
  if (
    injection !== null &&
    injection.injectSteps.some(
      (step) => step.systemMessage.metadata?.user_markdown === PANEL_PILL_MARKDOWN,
    )
  ) {
    return injection;
  }
  const pillSteps = buildPanelPillInjection().injectSteps;
  return injection === null
    ? { injectSteps: pillSteps }
    : { injectSteps: [...injection.injectSteps, ...pillSteps] };
}

function transcriptPathForPreInvocation(
  payload: Dict,
  conversationId: string,
  env: HookEnv,
): string | null {
  const artifactDir =
    typeof payload.artifactDirectoryPath === "string" && payload.artifactDirectoryPath.trim()
      ? payload.artifactDirectoryPath.trim()
      : typeof payload.artifact_directory_path === "string" && payload.artifact_directory_path.trim()
        ? payload.artifact_directory_path.trim()
        : null;
  if (artifactDir) {
    return path.join(artifactDir, ".system_generated", "logs", "transcript.jsonl");
  }
  const brainOverride = (env.BRAWN_BRAIN_DIR ?? "").trim();
  if (brainOverride) {
    return path.join(brainOverride, conversationId, ".system_generated", "logs", "transcript.jsonl");
  }
  return path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

function preInvocationNumber(payload: Dict): number {
  const raw = payload.invocationNum ?? payload.invocation_num;
  return typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : 0;
}

function detectPreInvocationSlashDirective(
  payload: Dict,
  conversationId: string,
  env: HookEnv,
  prefetchedLatestUserInput?: { content: string; stepIndex: number | null } | null,
): { directive: BrawnSlashDirective; bare: boolean; stepIndex: number | null } | null {
  if (!validConversationId(conversationId)) return null;
  for (const text of hookPromptTexts(payload)) {
    const parsed = parseBrawnSlashCommand(text);
    if (parsed !== null) {
      return { directive: parsed.directive, bare: parsed.bare, stepIndex: null };
    }
  }
  if (preInvocationNumber(payload) !== 0) return null;
  let latest = prefetchedLatestUserInput;
  if (latest === undefined) {
    const transcriptPath = transcriptPathForPreInvocation(payload, conversationId, env);
    latest = transcriptPath ? readLatestUserInputFromTranscript(transcriptPath) : null;
  }
  if (!latest) return null;
  const parsed = parseBrawnSlashCommand(latest.content);
  if (parsed === null) return null;
  return {
    directive: parsed.directive,
    bare: parsed.bare,
    stepIndex: latest.stepIndex,
  };
}

async function applyPreInvocationSlashDirective(
  payload: Dict,
  conversationId: string,
  stateDir: string,
  env: HookEnv,
): Promise<void> {
  const detected = detectPreInvocationSlashDirective(payload, conversationId, env);
  if (detected === null) return;
  if (
    detected.directive === "activate" &&
    (await usableLocalAgents(stateDir, env)).usable.length === 0
  ) {
    // Keep orchestration safely inactive so strict delegation never deadlocks
    // when 0 local agents are installed/enabled.
    if (isSessionOrchestrationActive(conversationId, stateDir, env)) {
      setSessionOrchestrationMode(conversationId, stateDir, false);
    }
    return;
  }
  applyBrawnSlashDirective(
    conversationId,
    stateDir,
    detected.directive,
    detected.stepIndex,
  );
}

/**
 * Build the `PreInvocationHookResult` for this turn: optional one-shot session
 * orchestration brief, zero-token sidecar cockpit pill (when this conversation
 * has active work and its panel is not open), and bare `/brawn` / 0-agent
 * onboarding guidance.
 */
export async function preInvocationPanelPill(
  payload: Dict,
  env: HookEnv = process.env,
): Promise<Dict | null> {
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) return null;
  const stateDir = resolveStateDir(env);
  const daemonMode = resolveDaemonMode(stateDir, env);
  const isSidecar = daemonMode === "sidecar";
  const invNum = preInvocationNumber(payload);
  const transcriptPath =
    invNum <= 0 ? transcriptPathForPreInvocation(payload, conversationId, env) : null;
  const latestUserInput = transcriptPath
    ? readLatestUserInputFromTranscript(transcriptPath)
    : null;
  const userStepIndex = latestUserInput?.stepIndex ?? null;
  const autoOpenPanel = isSidecar && resolveAutoOpenPanel(stateDir, { env });

  let injection: PreInvocationHookInjection | null = buildPreInvocationInjection({
    conversationId,
    stateDir,
    daemonMode,
    env,
    invocationNum: invNum,
    userStepIndex,
  });

  const tryAttachSidecarPill = (
    current: PreInvocationHookInjection | null,
  ): PreInvocationHookInjection | null => {
    if (!autoOpenPanel || invNum > 0) return current;
    if (
      current !== null &&
      current.injectSteps.some(
        (step) => step.systemMessage.metadata?.user_markdown === PANEL_PILL_MARKDOWN,
      )
    ) {
      return current;
    }
    if (
      !claimSidecarPanelPillForTurn(conversationId, stateDir, {
        userStepIndex,
        requireActiveJob: false,
      })
    ) {
      return current;
    }
    return appendPanelPillIfMissing(current);
  };

  const activeBriefIndex =
    injection?.injectSteps.findIndex(
      (step) => step.systemMessage.systemMessage === HIGH_TRUST_ORCHESTRATOR_BRIEF,
    ) ?? -1;
  const detected = !isWakePromptPayload(payload)
    ? detectPreInvocationSlashDirective(payload, conversationId, env, latestUserInput)
    : null;
  const isSlashActivate = detected?.directive === "activate";
  const isBareSlashActivate = isSlashActivate && detected?.bare === true;

  if (isSlashActivate && (await usableLocalAgents(stateDir, env)).usable.length === 0) {
    if (
      readOnboardingState(stateDir).prompt_introduced_at === null &&
      !hasAnyHistoricalJobs(stateDir)
    ) {
      markOnboardingPromptIntroduced(stateDir);
    }
    const guidance = buildNoUsableAgentsGuidance(isSidecar);
    if (injection === null) {
      injection = {
        injectSteps: [{ systemMessage: { systemMessage: guidance } }],
      };
    } else {
      const replaceIndex = injection.injectSteps.findIndex(
        (step) =>
          step.systemMessage.systemMessage === HIGH_TRUST_ORCHESTRATOR_BRIEF ||
          step.systemMessage.systemMessage === PAUSED_ORCHESTRATOR_NOTICE,
      );
      if (replaceIndex >= 0) {
        injection = {
          injectSteps: injection.injectSteps.map((step, index) =>
            index === replaceIndex
              ? {
                  systemMessage: {
                    ...step.systemMessage,
                    systemMessage: guidance,
                  },
                }
              : step,
          ),
        };
      } else {
        injection = {
          injectSteps: [
            { systemMessage: { systemMessage: guidance } },
            ...injection.injectSteps,
          ],
        };
      }
    }
    injection = tryAttachSidecarPill(injection);
  } else if (isSlashActivate) {
    if (
      isBareSlashActivate &&
      readOnboardingState(stateDir).prompt_introduced_at === null &&
      !hasAnyHistoricalJobs(stateDir)
    ) {
      markOnboardingPromptIntroduced(stateDir);
      const { note, hasUsableAgents } = await buildFirstRunOnboardingNote(
        stateDir,
        env,
        isSidecar,
      );
      if (injection === null) {
        injection = {
          injectSteps: [{ systemMessage: { systemMessage: note } }],
        };
      } else if (activeBriefIndex >= 0) {
        const existing = injection.injectSteps[activeBriefIndex];
        const nextMessage = hasUsableAgents
          ? `${existing.systemMessage.systemMessage}\n\n${note}`
          : note;
        injection = {
          injectSteps: injection.injectSteps.map((step, index) =>
            index === activeBriefIndex
              ? {
                  systemMessage: {
                    ...step.systemMessage,
                    systemMessage: nextMessage,
                  },
                }
              : step,
          ),
        };
      } else {
        injection = {
          injectSteps: [
            { systemMessage: { systemMessage: note } },
            ...injection.injectSteps,
          ],
        };
      }
    }
    injection = tryAttachSidecarPill(injection);
  }

  return injection;
}

/**
 * Shared PreInvocation side effects.
 *
 * Both `decide()` and the production CLI entrypoint MUST call this, otherwise
 * wake classification drifts between unit tests and the real hook process.
 */
export async function processPreInvocation(
  payload: Dict,
  env: HookEnv = process.env,
): Promise<void> {
  recordBrainLifecycle(payload, "running", env);
  const stateDir = resolveStateDir(env);
  const conversationId = hookConversationId(payload);
  if (!isWakeInvocation(payload, env)) {
    // A real human turn is the freshest possible evidence of the window's
    // current conversation. Refreshing the wake binding here keeps MCP-only
    // sessions from being hidden by a stale (>2h) `active_conversation.json`.
    // A native board call in this exact conversation already owns focus, so it
    // is never overwritten by later prompts until another surface claims it.
    if (!isNativeBoardConversation(conversationId, stateDir)) {
      recordHumanPrompt(payload, env);
    }
    // A human prompt supersedes an earlier completion wake: clear its
    // 5-minute marker so this turn's panel state is not misclassified.
    clearWakeActivity(stateDir, conversationId);
    await applyPreInvocationSlashDirective(payload, conversationId, stateDir, env);
  } else {
    recordWakeActivity(stateDir, conversationId);
  }
}

/**
 * True when this payload is Antigravity's `PreInvocation` lifecycle hook.
 *
 * Unlike `PreToolUse` this hook has no matcher and fires before the Main Brain
 * handles an invocation, which makes it the fastest "brain started" signal.
 */
export function isPreInvocationHook(payload: Dict): boolean {
  const name = firstNonEmpty(payload.hookEventName, payload.hook_event_name, payload.hookEvent);
  if (typeof name === "string" && /^pre[_-]?invocation$/i.test(name.trim())) {
    return true;
  }
  return false;
}

/** Record the hook lifecycle status in `<stateDir>/brain_state.json`. */
export function recordBrainLifecycle(
  payload: Dict,
  status: "running" | "idle",
  env: HookEnv = process.env,
): boolean {
  const raw = firstNonEmpty(
    payload.conversationId,
    payload.conversation_id,
    payload.session_id,
  );
  const conversationId = typeof raw === "string" ? raw.trim() : "";
  if (!validConversationId(conversationId)) {
    return false;
  }
  const stateDir = resolveStateDir(env);
  return status === "running"
    ? recordBrainRunning(stateDir, conversationId)
    : recordBrainIdle(stateDir, conversationId);
}

/** True when this payload is Antigravity's `Stop` (turn-ended) hook. */
export function isStopHook(payload: Dict): boolean {
  const name = firstNonEmpty(payload.hookEventName, payload.hook_event_name, payload.hookEvent);
  if (typeof name === "string" && /^stop$/i.test(name.trim())) {
    return true;
  }
  // The Stop contract is the only hook carrying `fullyIdle`.
  return typeof payload.fullyIdle === "boolean" || typeof payload.fully_idle === "boolean";
}

/**
 * Persist AGY's own idle verdict for this conversation.
 *
 * The notifier uses this instead of inferring idleness from transcript mtime,
 * which can let a completion message land *inside* the orchestrator's own turn
 * and force an extra re-plan. `fullyIdle` is the platform's real answer,
 * including "background tasks are done".
 */
export function recordStopState(
  payload: Dict,
  env: HookEnv = process.env,
): boolean {
  const raw = firstNonEmpty(payload.conversationId, payload.conversation_id, payload.session_id);
  const conversationId = typeof raw === "string" ? raw.trim() : "";
  if (!validConversationId(conversationId)) {
    return false;
  }
  const fullyIdle = payload.fullyIdle === true || payload.fully_idle === true;
  const patchBase = {
    conversation_id: conversationId,
    fully_idle: fullyIdle,
    term: firstNonEmpty(payload.terminationReason, payload.termination_reason) ?? null,
    execution_num: payload.executionNum ?? payload.execution_num ?? null,
    at: Date.now() / 1000,
  };
  return updateConversationState(conversationId, resolveStateDir(env), (state) => {
    const hasRecordedUserStep =
      typeof state.panel_pill_user_step_idx === "number" &&
      Number.isFinite(state.panel_pill_user_step_idx);
    return {
      ...patchBase,
      ...(fullyIdle && !hasRecordedUserStep ? { panel_pill_turn_emitted: false } : {}),
    };
  });
}

/** True when this payload is Antigravity's `SessionStart` lifecycle hook. */
export function isSessionStartHook(payload: Dict): boolean {
  const name = firstNonEmpty(payload.hookEventName, payload.hook_event_name, payload.hookEvent);
  return typeof name === "string" && /^session[_-]?start$/i.test(name.trim());
}

/** True when this payload is Antigravity's `PostToolUse` lifecycle hook. */
export function isPostToolUseHook(payload: Dict): boolean {
  const name = firstNonEmpty(payload.hookEventName, payload.hook_event_name, payload.hookEvent);
  return typeof name === "string" && /^post[_-]?tool[_-]?use$/i.test(name.trim());
}

/** True when this payload is a `PreToolUse` hook invocation. */
export function isPreToolUseHook(payload: Dict): boolean {
  if (
    isStopHook(payload) ||
    isPreInvocationHook(payload) ||
    isSessionStartHook(payload) ||
    isPostToolUseHook(payload)
  ) {
    return false;
  }
  const name = firstNonEmpty(payload.hookEventName, payload.hook_event_name, payload.hookEvent);
  if (typeof name === "string" && /^pre[_-]?tool[_-]?use$/i.test(name.trim())) {
    return true;
  }
  return Boolean(toolParts(payload)[0]);
}

function hasPostToolUseError(payload: Dict): boolean {
  if (
    payload.error !== undefined &&
    payload.error !== null &&
    payload.error !== false &&
    payload.error !== ""
  ) {
    return true;
  }
  if (payload.isError === true || payload.is_error === true) {
    return true;
  }
  for (const key of ["toolResult", "tool_result", "toolResponse", "tool_response"]) {
    const nested = payload[key];
    if (!isDict(nested)) continue;
    if (
      nested.isError === true ||
      nested.is_error === true ||
      (nested.error !== undefined &&
        nested.error !== null &&
        nested.error !== false &&
        nested.error !== "")
    ) {
      return true;
    }
  }
  return false;
}

/** True when a native orchestration tool takes ownership of execution in this session. */
export function isNativeOrchestrationHandoffTool(
  tool: string,
  args: Dict,
): boolean {
  if (tool === "swarm") {
    const action = normalizedArg(args, ["action", "Action"]);
    return action !== "status" && action !== "models";
  }
  if (tool === "run_workflow") {
    return true;
  }
  if (tool === "invoke_subagent") {
    const typeName = normalizedArg(args, ["TypeName", "typeName", "type_name"]);
    return !NATIVE_COMPLEMENTARY_SUBAGENTS.has(typeName);
  }
  return false;
}

/**
 * Auto-pause Brawn orchestration after the user approves a native orchestration
 * surface (`swarm`, `run_workflow`, or a non-complementary `invoke_subagent`).
 */
export function processPostToolUse(
  payload: Dict,
  env: HookEnv = process.env,
): PostToolUseResult {
  if (env.BRAWN_IN_WORKER === "1") {
    return { paused: false, conversationId: "" };
  }
  if (hasPostToolUseError(payload)) {
    return { paused: false, conversationId: "" };
  }
  const [tool, args] = toolParts(payload);
  if (!tool || !isNativeOrchestrationHandoffTool(tool, args)) {
    return { paused: false, conversationId: "" };
  }
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) {
    return { paused: false, conversationId: "" };
  }
  const stateDir = resolveStateDir(env);
  if (!isSessionOrchestrationActive(conversationId, stateDir, env)) {
    return { paused: false, conversationId };
  }
  const paused = setSessionOrchestrationMode(conversationId, stateDir, false);
  return { paused, conversationId };
}

/**
 * Throttle-record brain `running` on `PreToolUse` and decide whether to push
 * a `tool_use` event to the Daemon.
 *
 * Skips disk writes when `brain_state.json` already reports `running` within
 * the last 2s. Requests a Daemon push whenever the brain transitions into
 * `running` or more than 5s have elapsed since the previous `running` stamp.
 */
export function syncPreToolUseBrain(
  payload: Dict,
  env: HookEnv = process.env,
  nowSec: number = Date.now() / 1000,
): PreToolUseBrainSyncResult {
  if (!isPreToolUseHook(payload)) {
    return { wrote: false, shouldPush: false };
  }
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) {
    return { wrote: false, shouldPush: false };
  }
  const stateDir = resolveStateDir(env);
  const existing = readBrainHookState(stateDir, conversationId);
  const wasRunning = existing !== null && existing.status === "running";
  const elapsedSec =
    existing !== null && Number.isFinite(existing.updated_at)
      ? nowSec - existing.updated_at
      : Number.POSITIVE_INFINITY;
  const shouldWrite =
    !wasRunning ||
    elapsedSec < 0 ||
    elapsedSec >= PRE_TOOL_USE_BRAIN_WRITE_THROTTLE_SEC;
  const shouldPush =
    !wasRunning ||
    elapsedSec < 0 ||
    elapsedSec >= PRE_TOOL_USE_PUSH_THROTTLE_SEC;
  const wrote = shouldWrite
    ? recordBrainRunning(stateDir, conversationId, nowSec)
    : false;
  return { wrote, shouldPush };
}

function hostHookEventName(payload: Dict): HostHookEventName | null {
  if (isStopHook(payload)) return "stop";
  if (isPreInvocationHook(payload)) return "pre_invocation";
  if (isSessionStartHook(payload)) return "session_start";
  if (isPreToolUseHook(payload)) return "tool_use";
  return null;
}

/**
 * Push a session-mode update (e.g. `PostToolUse` auto-pause) to the local
 * Daemon so connected Cockpit clients and deferred completions sync immediately.
 */
export async function pushSessionModeUpdate(
  conversationId: string,
  enabled: boolean,
  env: HookEnv = process.env,
): Promise<boolean> {
  if (!validConversationId(conversationId)) return false;
  const metadata = readDaemonMetadata(resolveStateDir(env));
  if (metadata === null) return false;
  try {
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(400)
        : undefined;
    const response = await fetch(
      `http://127.0.0.1:${metadata.port}/api/actions/session-mode`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${metadata.token}`,
        },
        body: JSON.stringify({
          conversation_id: conversationId,
          enabled,
        }),
        signal,
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Push one lifecycle event to the Daemon, with a hard 400ms ceiling.
 *
 * Hooks must never block or fail a host turn: a missing Daemon metadata file or
 * any transport error returns false immediately, leaving the local state write
 * as the only observable side effect.
 */
export async function pushHookEvent(
  payload: Dict,
  env: HookEnv = process.env,
): Promise<boolean> {
  const event = hostHookEventName(payload);
  if (event === null) return false;
  const metadata = readDaemonMetadata(resolveStateDir(env));
  if (metadata === null) return false;
  try {
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(400)
        : undefined;
    const response = await fetch(
      `http://127.0.0.1:${metadata.port}/api/host/hook-event`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${metadata.token}`,
        },
        body: JSON.stringify({
          event,
          conversationId: hookConversationId(payload) || undefined,
          projectRoot: hookProjectRoot(payload) || undefined,
          payload,
          timestamp: Math.floor(Date.now() / 1000),
        }),
        signal,
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}
