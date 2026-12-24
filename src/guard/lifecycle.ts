// Hook lifecycle event classification, brain state sync, pre-invocation slash
// directives and sidecar pill injection, stop state, conversation bindings,
// and bounded Daemon event pushes.
//
// Wire-level translation (`decodeEvent` / `encodeDecision` / `unwrapUserPrompt`
// / sidecar pill markdown) is delegated to the active `HostHookProtocol`.

import type {
  NeutralHookEvent,
  NeutralHookInjectionStep,
} from "../adapters/types";
import {
  readBrainHookState,
  recordBrainIdle,
  recordBrainRunning,
} from "../cockpit/brain_state";
import { readDaemonMetadata } from "../daemon/lifecycle";
import { probeEnvironmentCapabilities } from "../jobs/capabilities";
import { isTaskResolved, resumedParentIdsOf } from "../jobs/resolution";
import { ABNORMAL_FAILURE_STATUSES, statusText } from "../jobs/status";
import { resolveStateDir } from "../shared/constants";
import { normalizeConversationId } from "../shared/conversation_id";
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
import { claimSidecarPanelPillForTurn } from "../shared/panel_pill";
import {
  clearWakeActivity,
  consumeWakeInflight,
  recordWakeActivity,
} from "../shared/panel_session";
import {
  applyBrawnSlashDirective,
  claimSessionOrchestrationBrief,
  HIGH_TRUST_ORCHESTRATOR_BRIEF,
  isSessionOrchestrationActive,
  parseBrawnSlashCommand,
  PAUSED_ORCHESTRATOR_NOTICE,
  readLatestUserInputFromTranscript,
  setSessionOrchestrationMode,
  type BrawnSlashDirective,
} from "../shared/session_orchestration";
import {
  EXECUTOR_NAMES,
  readUnifiedSettings,
  resolveAutoOpenPanel,
} from "../shared/settings";
import { listJobRows } from "../shared/state_db";
import { asString } from "../shared/utils";
import {
  findAttentionDismissal,
  readAttentionDismissed,
  type AttentionDismissedStore,
} from "../wake/attention";
import { recordScopedConversationBinding } from "../wake/conversation_binding";
import {
  type Dict,
  type HookEnv,
  ORCHESTRATION_TOOL_RE,
  isBrawnInvocation,
  isDict,
  normalizedArg,
  panelToolName,
  resolveDaemonMode,
  toolParts,
  validConversationId,
} from "./config";
import {
  getGuardHookProtocol,
  getGuardHostAdapter,
  hookProjectRoot,
} from "./path_rules";

/** Decode a raw host hook payload into a host-neutral event via the active protocol. */
export function decodeHookEvent(
  payload: Dict,
  env: HookEnv = process.env,
): NeutralHookEvent {
  return getGuardHookProtocol(env, payload).decodeEvent(payload);
}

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
  // The host's stdin conversation id is authoritative; model-supplied args are
  // advisory and may name a different (or stale) conversation.
  const event = decodeHookEvent(payload, env);
  const conversationId = event.conversationId;
  if (!validConversationId(conversationId)) {
    return;
  }
  // Scope the binding to this window's host instance. Otherwise a tool call in
  // another window overwrites the wake target for every session.
  const stateDir = resolveStateDir(env);
  recordScopedConversationBinding(stateDir, {
    conversationId,
    at: Math.floor(Date.now() / 1000),
    projectRoot: hookProjectRoot(payload, env),
    adapter: getGuardHostAdapter(env),
    env,
  });
}

/**
 * Record a genuine human prompt.
 *
 * A real user turn must refresh the conversation binding in `brawn.db` for this exact
 * scope. Without it, a session that only talks to MCP tools (no shell/file
 * hooks) keeps a binding that ages past the wake TTL and every new job is
 * stamped with a null origin.
 */
function recordHumanPrompt(payload: Dict, env: HookEnv): void {
  const conversationId = decodeHookEvent(payload, env).conversationId;
  if (!validConversationId(conversationId)) return;
  recordScopedConversationBinding(resolveStateDir(env), {
    conversationId,
    at: Math.floor(Date.now() / 1000),
    projectRoot: hookProjectRoot(payload, env),
    adapter: getGuardHostAdapter(env),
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
  const conversationId = decodeHookEvent(payload, env).conversationId;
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
 * True when this PreInvocation was triggered by a completion wake-up
 * rather than a human typing. Defense-in-depth alongside the wake-in-flight
 * token: the injected message always carries the `[Brawn]` header.
 */
export function isWakePromptPayload(
  payload: Dict,
  env: HookEnv = process.env,
): boolean {
  for (const text of decodeHookEvent(payload, env).promptTexts) {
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
 * True when this PreInvocation is a completion wake-up.
 *
 * Two independent signals: the notifier's pre-delivery in-flight token (which
 * is consumed here, so it can never mask a later human turn) and the literal
 * `[Brawn]` wake header in the prompt payload (version drift fallback).
 */
export function isWakeInvocation(
  payload: Dict,
  env: HookEnv = process.env,
): boolean {
  const conversationId = decodeHookEvent(payload, env).conversationId;
  const consumed = consumeWakeInflight(resolveStateDir(env), conversationId);
  return consumed || isWakePromptPayload(payload, env);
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
    hostAdapter: getGuardHostAdapter(env),
  });
  const usable = EXECUTOR_NAMES.filter(
    (name) => capabilities[name] === true && !disabled.has(name),
  );
  return { usable, settings };
}

function buildNoUsableAgentsGuidance(pillMarkdown: string | null = null): string {
  const openHint = pillMarkdown
    ? ` Include the Cockpit link ${pillMarkdown} so they can open Brawn to configure agents and click Re-check.`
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
  pillMarkdown: string | null,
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
    note: buildNoUsableAgentsGuidance(pillMarkdown),
  };
}

function appendPanelPillIfMissing(
  steps: NeutralHookInjectionStep[],
  pillMarkdown: string,
): NeutralHookInjectionStep[] {
  if (steps.some((step) => step.userMarkdown === pillMarkdown)) {
    return steps;
  }
  return [...steps, { systemMessage: "", userMarkdown: pillMarkdown }];
}

function detectPreInvocationSlashDirective(
  event: NeutralHookEvent,
  env: HookEnv,
  prefetchedLatestUserInput?: { content: string; stepIndex: number | null } | null,
): { directive: BrawnSlashDirective; bare: boolean; stepIndex: number | null } | null {
  if (!validConversationId(event.conversationId)) return null;
  const protocol = getGuardHookProtocol(env, event.raw);
  for (const text of event.promptTexts) {
    const parsed = parseBrawnSlashCommand(text, protocol.unwrapUserPrompt);
    if (parsed !== null) {
      return { directive: parsed.directive, bare: parsed.bare, stepIndex: null };
    }
  }
  if (event.invocationNum !== 0) return null;
  let latest = prefetchedLatestUserInput;
  if (latest === undefined) {
    const transcriptPath = protocol.resolveTranscriptPath?.(event, env) ?? null;
    latest = transcriptPath ? readLatestUserInputFromTranscript(transcriptPath) : null;
  }
  if (!latest) return null;
  const parsed = parseBrawnSlashCommand(latest.content, protocol.unwrapUserPrompt);
  if (parsed === null) return null;
  return {
    directive: parsed.directive,
    bare: parsed.bare,
    stepIndex: latest.stepIndex,
  };
}

async function applyPreInvocationSlashDirective(
  event: NeutralHookEvent,
  stateDir: string,
  env: HookEnv,
): Promise<void> {
  const detected = detectPreInvocationSlashDirective(event, env);
  if (detected === null) return;
  if (
    detected.directive === "activate" &&
    (await usableLocalAgents(stateDir, env)).usable.length === 0
  ) {
    // Keep orchestration safely inactive so strict delegation never deadlocks
    // when 0 local agents are installed/enabled.
    if (isSessionOrchestrationActive(event.conversationId, stateDir, env)) {
      setSessionOrchestrationMode(event.conversationId, stateDir, false);
    }
    return;
  }
  applyBrawnSlashDirective(
    event.conversationId,
    stateDir,
    detected.directive,
    detected.stepIndex,
  );
}

const FAILURE_CLOSURE_WAKE_MARKER = "失败闭环：";
const MAX_REMINDER_FAILURE_ITEMS = 3;
const MAX_REMINDER_TITLE_CHARS = 60;

export interface UnresolvedAbnormalTask {
  jobId: string;
  title: string;
  status: string;
}

function normalizeSortedIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<string>();
  for (const item of raw) {
    const id = asString(item);
    if (id) unique.add(id);
  }
  return [...unique].sort();
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function textCarriesFailureClosureWake(
  rawText: string,
  unwrapPrompt: (raw: string) => string,
): boolean {
  const unwrapped = unwrapPrompt(rawText).trimStart();
  if (!unwrapped || !unwrapped.includes(FAILURE_CLOSURE_WAKE_MARKER)) return false;
  const firstLine = unwrapped.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return WAKE_FIRST_LINE_RE.test(firstLine);
}

function isFailureClosureWakeTurn(
  event: NeutralHookEvent,
  unwrapPrompt: (raw: string) => string,
  latestUserInput?: { content: string; stepIndex: number | null } | null,
): boolean {
  for (const text of event.promptTexts) {
    if (textCarriesFailureClosureWake(text, unwrapPrompt)) return true;
  }
  if (event.promptTexts.length === 0 && latestUserInput) {
    return textCarriesFailureClosureWake(latestUserInput.content, unwrapPrompt);
  }
  return false;
}

function formatReminderTitle(meta: Dict, jobId: string): string {
  const raw = asString(meta.task_title) || asString(meta.title);
  if (!raw) return "";
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed || collapsed === jobId) return "";
  return collapsed.length > MAX_REMINDER_TITLE_CHARS
    ? `${collapsed.slice(0, MAX_REMINDER_TITLE_CHARS - 1)}…`
    : collapsed;
}

/**
 * List unresolved abnormal tasks for `conversationId` using the same canonical
 * rules as sidebar red-lights (`ABNORMAL_FAILURE_STATUSES`, `!isTaskResolved`,
 * excluding `attention_dismissed` and `sidebar_acked_failed_ids`).
 */
export function listUnresolvedAbnormalTasks(
  conversationId: string,
  stateDir: string,
): UnresolvedAbnormalTask[] {
  const normalizedConvId = normalizeConversationId(conversationId);
  if (normalizedConvId === null || !stateDir) return [];
  let rows: ReturnType<typeof listJobRows>;
  try {
    rows = listJobRows(stateDir);
  } catch {
    return [];
  }
  if (rows.length === 0) return [];

  const allMetas: Dict[] = rows.map((row) =>
    asString(row.meta.job_id)
      ? row.meta
      : { ...row.meta, job_id: row.job_id, status: row.meta.status ?? row.status },
  );
  const resumedParents = resumedParentIdsOf(allMetas);

  let dismissedStore: AttentionDismissedStore | null = null;
  try {
    dismissedStore = readAttentionDismissed(stateDir);
  } catch {
    dismissedStore = null;
  }

  const convState = readConversationState(normalizedConvId, stateDir);
  const ackedFailedIds = new Set<string>(
    normalizeSortedIds(convState.sidebar_acked_failed_ids),
  );

  const byJobId = new Map<string, UnresolvedAbnormalTask>();
  for (const meta of allMetas) {
    const metaConvId = normalizeConversationId(
      meta.origin_conversation_id ?? meta.conversation_id,
    );
    if (metaConvId !== normalizedConvId) continue;
    const status = statusText(meta.status);
    if (!ABNORMAL_FAILURE_STATUSES.has(status)) continue;
    if (isTaskResolved(meta, allMetas, resumedParents)) continue;
    const jobId = asString(meta.job_id);
    if (!jobId) continue;
    if (
      dismissedStore &&
      findAttentionDismissal(
        stateDir,
        { conversationId: normalizedConvId, jobIds: [jobId] },
        dismissedStore,
      ) !== null
    ) {
      continue;
    }
    if (ackedFailedIds.has(jobId)) continue;
    byJobId.set(jobId, {
      jobId,
      title: formatReminderTitle(meta, jobId),
      status,
    });
  }

  return [...byJobId.values()].sort((a, b) =>
    a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0,
  );
}

function formatUnresolvedFailureReminder(tasks: readonly UnresolvedAbnormalTask[]): string {
  const listed = tasks.slice(0, MAX_REMINDER_FAILURE_ITEMS).map((item) =>
    item.title
      ? `${item.title} (${item.jobId}, ${item.status})`
      : `${item.jobId} (${item.status})`,
  );
  const overflow = tasks.length - listed.length;
  const overflowSuffix = overflow > 0 ? ` (+${overflow} more)` : "";
  const noun = tasks.length === 1 ? "task" : "tasks";
  return [
    `[Brawn Unresolved Failures] ${tasks.length} unresolved abnormal ${noun}: ${listed.join("; ")}${overflowSuffix}.`,
    "Main brain owns execution-level failures: verify state and autonomously call `resume_task`, `dispatch_task(..., supersedes: [...])`, or `cancel_task` (if already completed/obsolete) so red lights clear without pushing sub-task decisions onto the user. Leave unresolved only when a genuine product/human decision is required, and explicitly explain in chat what is blocked and what decision is needed.",
  ].join("\n");
}

function claimUnresolvedFailureReminder(
  conversationId: string,
  stateDir: string,
  env: HookEnv,
  event: NeutralHookEvent,
  unwrapPrompt: (raw: string) => string,
  latestUserInput?: { content: string; stepIndex: number | null } | null,
): string | null {
  if (!isSessionOrchestrationActive(conversationId, stateDir, env)) return null;
  const normalizedConvId = normalizeConversationId(conversationId);
  if (normalizedConvId === null) return null;

  const unresolved = listUnresolvedAbnormalTasks(normalizedConvId, stateDir);
  if (unresolved.length === 0) {
    const current = readConversationState(normalizedConvId, stateDir);
    if (normalizeSortedIds(current.unresolved_failure_reminded_ids).length > 0) {
      updateConversationState(normalizedConvId, stateDir, (state) => {
        if (normalizeSortedIds(state.unresolved_failure_reminded_ids).length === 0) {
          return null;
        }
        return {
          conversation_id: normalizedConvId,
          unresolved_failure_reminded_ids: [],
        };
      });
    }
    return null;
  }

  if (isFailureClosureWakeTurn(event, unwrapPrompt, latestUserInput)) {
    return null;
  }

  const currentIds = unresolved.map((item) => item.jobId);
  let shouldRemind = false;
  updateConversationState(normalizedConvId, stateDir, (state) => {
    const prevIds = normalizeSortedIds(state.unresolved_failure_reminded_ids);
    if (sameStringArray(prevIds, currentIds)) return null;
    shouldRemind = true;
    return {
      conversation_id: normalizedConvId,
      unresolved_failure_reminded_ids: currentIds,
    };
  });

  return shouldRemind ? formatUnresolvedFailureReminder(unresolved) : null;
}

/**
 * Build the host-encoded pre-invocation injection for this turn: optional
 * one-shot session orchestration brief, zero-token sidecar cockpit pill (when
 * this conversation has active work and its panel is not open), bare `/brawn`
 * / 0-agent onboarding guidance, and a deduplicated unresolved-failure reminder.
 */
export async function preInvocationPanelPill(
  payload: Dict,
  env: HookEnv = process.env,
): Promise<Dict | null> {
  const protocol = getGuardHookProtocol(env, payload);
  const event = protocol.decodeEvent(payload);
  const conversationId = event.conversationId;
  if (!validConversationId(conversationId)) return null;
  const stateDir = resolveStateDir(env);
  const daemonMode = resolveDaemonMode(stateDir, env);
  const isSidecar = daemonMode === "sidecar";
  const pillMarkdown = isSidecar ? protocol.panelPillMarkdown() : null;
  const invNum = event.invocationNum;
  const transcriptPath =
    invNum <= 0 ? (protocol.resolveTranscriptPath?.(event, env) ?? null) : null;
  const latestUserInput = transcriptPath
    ? readLatestUserInputFromTranscript(transcriptPath)
    : null;
  const userStepIndex = latestUserInput?.stepIndex ?? null;
  const autoOpenPanel = isSidecar && pillMarkdown !== null && resolveAutoOpenPanel(stateDir, { env });

  let steps: NeutralHookInjectionStep[] = [];
  const brief = claimSessionOrchestrationBrief(conversationId, stateDir, env);
  if (brief !== null) {
    steps.push({ systemMessage: brief });
  }
  if (
    autoOpenPanel &&
    pillMarkdown !== null &&
    claimSidecarPanelPillForTurn(conversationId, stateDir, { userStepIndex })
  ) {
    steps = appendPanelPillIfMissing(steps, pillMarkdown);
  }

  const tryAttachSidecarPill = (
    current: NeutralHookInjectionStep[],
  ): NeutralHookInjectionStep[] => {
    if (!autoOpenPanel || pillMarkdown === null || invNum > 0) return current;
    if (current.some((step) => step.userMarkdown === pillMarkdown)) {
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
    return appendPanelPillIfMissing(current, pillMarkdown);
  };

  const activeBriefIndex = steps.findIndex(
    (step) => step.systemMessage === HIGH_TRUST_ORCHESTRATOR_BRIEF,
  );
  const detected = !isWakePromptPayload(payload, env)
    ? detectPreInvocationSlashDirective(event, env, latestUserInput)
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
    const guidance = buildNoUsableAgentsGuidance(pillMarkdown);
    const replaceIndex = steps.findIndex(
      (step) =>
        step.systemMessage === HIGH_TRUST_ORCHESTRATOR_BRIEF ||
        step.systemMessage === PAUSED_ORCHESTRATOR_NOTICE,
    );
    if (replaceIndex >= 0) {
      steps = steps.map((step, index) =>
        index === replaceIndex ? { ...step, systemMessage: guidance } : step,
      );
    } else {
      steps = [{ systemMessage: guidance }, ...steps];
    }
    steps = tryAttachSidecarPill(steps);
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
        pillMarkdown,
      );
      if (activeBriefIndex >= 0) {
        const existing = steps[activeBriefIndex];
        const nextMessage = hasUsableAgents
          ? `${existing.systemMessage}\n\n${note}`
          : note;
        steps = steps.map((step, index) =>
          index === activeBriefIndex
            ? { ...step, systemMessage: nextMessage }
            : step,
        );
      } else {
        steps = [{ systemMessage: note }, ...steps];
      }
    }
    steps = tryAttachSidecarPill(steps);
  }

  const failureReminder = claimUnresolvedFailureReminder(
    conversationId,
    stateDir,
    env,
    event,
    protocol.unwrapUserPrompt,
    latestUserInput,
  );
  if (failureReminder !== null) {
    const msgIndex = steps.findIndex(
      (step) => step.systemMessage.length > 0 && step.userMarkdown === undefined,
    );
    if (msgIndex >= 0) {
      steps = steps.map((step, index) =>
        index === msgIndex
          ? { ...step, systemMessage: `${step.systemMessage}\n\n${failureReminder}` }
          : step,
      );
    } else {
      steps = [{ systemMessage: failureReminder }, ...steps];
    }
  }

  return steps.length > 0 ? protocol.encodeDecision({ kind: "inject", steps }) : null;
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
  const event = decodeHookEvent(payload, env);
  const conversationId = event.conversationId;
  if (!isWakeInvocation(payload, env)) {
    if (!isNativeBoardConversation(conversationId, stateDir)) {
      recordHumanPrompt(payload, env);
    }
    clearWakeActivity(stateDir, conversationId);
    await applyPreInvocationSlashDirective(event, stateDir, env);
  } else {
    recordWakeActivity(stateDir, conversationId);
  }
}

/** True when this payload is a host pre-invocation lifecycle hook. */
export function isPreInvocationHook(
  payload: Dict,
  env: HookEnv = process.env,
): boolean {
  return decodeHookEvent(payload, env).kind === "pre_invocation";
}

/** Record the hook lifecycle status in `<stateDir>/brawn.db`. */
export function recordBrainLifecycle(
  payload: Dict,
  status: "running" | "idle",
  env: HookEnv = process.env,
): boolean {
  const conversationId = decodeHookEvent(payload, env).conversationId;
  if (!validConversationId(conversationId)) {
    return false;
  }
  const stateDir = resolveStateDir(env);
  return status === "running"
    ? recordBrainRunning(stateDir, conversationId)
    : recordBrainIdle(stateDir, conversationId);
}

/** True when this payload is a host turn-ended (`Stop`) hook. */
export function isStopHook(
  payload: Dict,
  env: HookEnv = process.env,
): boolean {
  return decodeHookEvent(payload, env).kind === "stop";
}

/**
 * Persist the host's own idle verdict for this conversation.
 */
export function recordStopState(
  payload: Dict,
  env: HookEnv = process.env,
): boolean {
  const event = decodeHookEvent(payload, env);
  const conversationId = event.conversationId;
  if (!validConversationId(conversationId)) {
    return false;
  }
  const fullyIdle = event.fullyIdle;
  const patchBase = {
    conversation_id: conversationId,
    fully_idle: fullyIdle,
    term: event.terminationReason ?? null,
    execution_num: event.executionNum ?? null,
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

/** True when this payload is a host session-start lifecycle hook. */
export function isSessionStartHook(
  payload: Dict,
  env: HookEnv = process.env,
): boolean {
  return decodeHookEvent(payload, env).kind === "session_start";
}

/** True when this payload is a host post-tool-use lifecycle hook. */
export function isPostToolUseHook(
  payload: Dict,
  env: HookEnv = process.env,
): boolean {
  return decodeHookEvent(payload, env).kind === "post_tool_use";
}

/** True when this payload is a host pre-tool-use hook invocation. */
export function isPreToolUseHook(
  payload: Dict,
  env: HookEnv = process.env,
): boolean {
  const kind = decodeHookEvent(payload, env).kind;
  if (kind === "pre_tool_use") return true;
  if (kind !== "unknown") return false;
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
  const conversationId = decodeHookEvent(payload, env).conversationId;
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
 * Skips DB writes when `brawn.db` already reports `running` within
 * the last 2s. Requests a Daemon push whenever the brain transitions into
 * `running` or more than 5s have elapsed since the previous `running` stamp.
 */
export function syncPreToolUseBrain(
  payload: Dict,
  env: HookEnv = process.env,
  nowSec: number = Date.now() / 1000,
): PreToolUseBrainSyncResult {
  if (!isPreToolUseHook(payload, env)) {
    return { wrote: false, shouldPush: false };
  }
  const conversationId = decodeHookEvent(payload, env).conversationId;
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

function hostHookEventName(
  payload: Dict,
  env: HookEnv = process.env,
): HostHookEventName | null {
  const kind = decodeHookEvent(payload, env).kind;
  if (kind === "stop") return "stop";
  if (kind === "pre_invocation") return "pre_invocation";
  if (kind === "session_start") return "session_start";
  if (kind === "pre_tool_use" || (kind === "unknown" && Boolean(toolParts(payload)[0]))) {
    return "tool_use";
  }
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
  const event = hostHookEventName(payload, env);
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
          conversationId: decodeHookEvent(payload, env).conversationId || undefined,
          projectRoot: hookProjectRoot(payload, env) || undefined,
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
