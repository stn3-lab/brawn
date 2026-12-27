// Per-session Brawn orchestration activation & single-shot PreInvocation brief.
//
// Each conversation owns an optional `orchestration_enabled` flag in `brawn.db`
// (`conversation_states`). When unset, the global `session_activation_mode`
// setting decides whether a session starts in Standby (`opt_in`, default) or
// active (`always_on`).
//
// When a session enters active orchestration, `PreInvocation` injects the compact
// High-Trust Contract brief at most once so subsequent turns keep the cloud
// prompt cache warm.

import { unwrapAgyUserPrompt } from "../adapters/agy/hook_protocol";
import { normalizeConversationId } from "./conversation_id";
import { readBoundedTail } from "./utils";
import {
  readConversationState,
  updateConversationState,
} from "./conversation_state";
import { listConversationStateIds } from "./state_db";
import {
  buildPanelPillInjection,
  claimSidecarPanelPillForTurn,
} from "./panel_pill";
import {
  areAllExecutorsDisabled,
  resolveAutoOpenPanel,
  resolveSessionActivationMode,
} from "./settings";

export interface SessionOrchestrationState {
  /** Explicit per-session override (`true`/`false`), or `null` when inheriting global mode. */
  explicit: boolean | null;
  /** Effective active verdict after combining per-session override and global mode. */
  active: boolean;
  /** Last brief transition injected into this conversation (`"active"` | `"paused"` | null). */
  brief_state: "active" | "paused" | null;
  /** One-shot transition queued by an explicit session-mode toggle. */
  brief_pending: "active" | "paused" | null;
}

export interface PreInvocationInjectStep {
  systemMessage: {
    systemMessage: string;
    metadata?: { user_markdown: string };
  };
}

export interface PreInvocationHookInjection {
  injectSteps: PreInvocationInjectStep[];
}

/**
 * Compact (~220-token) High-Trust Contract brief injected once when a session
 * activates Brawn orchestration.
 */
export const HIGH_TRUST_ORCHESTRATOR_BRIEF = [
  "[Brawn Session Orchestrator — Active]",
  "High-Trust Contract Mode is active for this entire session:",
  "Tools (call via `call_mcp_tool` with ServerName=\"brawn_brawn_bridge\", skip schema JSON/SKILL.md): `dispatch_task({prompt, cwd, conversation_id, task_title, batch_id, phase?(\"explore\"|\"plan\"|\"execute\"|\"review\"|\"verify\"|\"other\"), role?(\"implementer\"|\"explorer\"|\"reviewer\"|\"tester\"), executor?(\"dsh\"|\"codex\"|\"claude\"|\"agy\"), model?, reasoning_effort?(\"inherit\"|\"low\"|\"medium\"|\"high\"), depends_on?, assignment_reason?, allowed_paths?, supersedes?, use_worktree?})` | `inspect_task({task_id, include_diff?})` | `resume_task({task_id, prompt, conversation_id?})` | `merge_task({task_id?, task_ids?, cleanup?})` | `cancel_task({task_id, cleanup_worktree?, reason?})`.",
  "1. Trust the IC: Skip serial `explore` jobs; dispatch ONE `implementer` to explore, code, and test in one warm session (3-5 min). Split into 2-3 worktrees only for disjoint modules. Prefer `resume_task` on the previous completed worker for follow-up turns on the same repo/module.",
  "2. Delta Contract (~500-1000 chars): (a) Goal & Non-goals (+ `allowed_paths`), (b) 2-4 Key Invariants/Pitfalls, (c) 1 Targeted Verify Command (no spec dumps/repo-wide sweeps). Omit `executor` for default and omit `reasoning_effort` on `reviewer` jobs (uses calibrated default; optional `low`/`medium`/`high` for implementers). Pass `conversation_id`, `task_title`, `batch_id`, `phase`, `use_worktree: true` on overlapping writes. End turn immediately after dispatch/resume (never poll).",
  "3. 3-Tier PR-Diff Gate: When wake `verify:` digest shows `fast_path=ok` (`risk=low` or verified `medium`, 0 fail, `scope=ok`), skip `inspect_task` and `read_file` — merge directly via `merge_task(task_id=..., cleanup=true)` / `merge_task(task_ids=[...], cleanup=true)` (if worktree) or reply concisely immediately (if no worktree). Else inspect `inspect_task(task_id=..., include_diff=true)` (`details.commands`, `details.verification.receipt`, `details.git.diff`): trust clean `low`/`medium`, fix bugs via `resume_task`, escalate `receipt.risk_level === \"high\"` (failed cmds, breaking multi-file API, security/financial/concurrency, deleted tests, out-of-scope) to fresh `reviewer` with `depends_on: [<impl_task_id>]` (cross-engine preferred; still isolated in single-engine setups). Cap independent review at 1 round per task: fix findings via `resume_task`, verify via its `verify:` digest, then merge (no 2nd re-review round unless tests fail). Reply in product language.",
].join("\n");

export const PAUSED_ORCHESTRATOR_NOTICE =
  "[Brawn] Orchestration paused for this session. Work directly as native Antigravity until re-enabled.";

/** Host-aware paused orchestration notice (defaults to Antigravity for backward compatibility). */
export function buildPausedOrchestratorNotice(hostId?: string | null): string {
  const normalized = typeof hostId === "string" ? hostId.trim().toLowerCase() : "";
  if (!normalized || normalized === "agy" || normalized === "antigravity") {
    return PAUSED_ORCHESTRATOR_NOTICE;
  }
  if (normalized === "codex" || normalized === "openai") {
    return "[Brawn] Orchestration paused for this session. Work directly in Codex until re-enabled.";
  }
  return "[Brawn] Orchestration paused for this session. Work directly in your host agent until re-enabled.";
}

/** Read per-session orchestration state without acquiring a lock. */
export function readSessionOrchestrationState(
  conversationId: string,
  stateDir: string,
  env: Record<string, string | undefined> = process.env,
): SessionOrchestrationState {
  const allDisabled = areAllExecutorsDisabled(stateDir);
  const mode = resolveSessionActivationMode(stateDir, { env });
  const id = normalizeConversationId(conversationId);
  if (id === null) {
    return {
      explicit: null,
      active: !allDisabled && mode === "always_on",
      brief_state: null,
      brief_pending: null,
    };
  }
  const state = readConversationState(id, stateDir);
  const explicit =
    typeof state.orchestration_enabled === "boolean"
      ? state.orchestration_enabled
      : null;
  const briefState =
    state.orchestration_brief_state === "active" ||
    state.orchestration_brief_state === "paused"
      ? state.orchestration_brief_state
      : null;
  const briefPending =
    state.orchestration_brief_pending === "active" ||
    state.orchestration_brief_pending === "paused"
      ? state.orchestration_brief_pending
      : null;
  return {
    explicit,
    active: !allDisabled && (explicit !== null ? explicit : mode === "always_on"),
    brief_state: briefState,
    brief_pending: briefPending,
  };
}

/** True when Brawn orchestration is currently active for this conversation. */
export function isSessionOrchestrationActive(
  conversationId: string,
  stateDir: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return readSessionOrchestrationState(conversationId, stateDir, env).active;
}

export type BrawnSlashDirective = "activate" | "pause";

const BRAWN_SLASH_RE = /^\/brawn(?::brawn)?(?:\s+([\s\S]*))?$/i;
const BRAWN_PAUSE_ARG_RE = /^(?:off|pause|stop|standby)(?:\s|$)/i;
const TRANSCRIPT_TAIL_BYTES = 24 * 1024;

export interface ParsedBrawnSlashCommand {
  directive: BrawnSlashDirective;
  bare: boolean;
}

/**
 * Parse a leading `/brawn` or `/brawn off` slash directive from a user
 * message (unwrapping any host prompt envelope), distinguishing bare `/brawn`
 * from `/brawn <task>`.
 */
export function parseBrawnSlashCommand(
  rawText: string,
  unwrapPrompt: (raw: string) => string = unwrapAgyUserPrompt,
): ParsedBrawnSlashCommand | null {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  const text = unwrapPrompt(rawText).trim();
  const match = BRAWN_SLASH_RE.exec(text);
  if (!match) return null;
  const rest = (match[1] ?? "").trim();
  if (rest && BRAWN_PAUSE_ARG_RE.test(rest)) {
    return { directive: "pause", bare: false };
  }
  return { directive: "activate", bare: rest.length === 0 };
}

/**
 * Parse a leading `/brawn` or `/brawn off` slash directive from a user
 * message (unwrapping any host prompt envelope).
 */
export function parseBrawnSlashDirective(
  rawText: string,
  unwrapPrompt?: (raw: string) => string,
): BrawnSlashDirective | null {
  return parseBrawnSlashCommand(rawText, unwrapPrompt)?.directive ?? null;
}

/**
 * Read the most recent explicit `USER_INPUT` event from a conversation's
 * `transcript.jsonl` tail. Used as a fast (<1ms), fail-open fallback when
 * Antigravity omits the user prompt from the `PreInvocation` hook payload.
 */
export function readLatestUserInputFromTranscript(
  transcriptPath: string,
): { content: string; stepIndex: number | null } | null {
  const raw = readBoundedTail(transcriptPath, TRANSCRIPT_TAIL_BYTES, true);
  if (!raw) return null;
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type !== "USER_INPUT") continue;
    if (event.source === "SYSTEM") continue;
    const content = typeof event.content === "string" ? event.content : "";
    if (!content.trim()) continue;
    const stepIndex =
      typeof event.step_index === "number" && Number.isFinite(event.step_index)
        ? Math.trunc(event.step_index)
        : null;
    return { content, stepIndex };
  }
  return null;
}

/**
 * Persist a `/brawn` or `/brawn off` session switch idempotently.
 * When `stepIndex` is provided, the same transcript step is never re-applied
 * after a later manual pause/toggle.
 */
export function applyBrawnSlashDirective(
  conversationId: string,
  stateDir: string,
  directive: BrawnSlashDirective,
  stepIndex: number | null = null,
): boolean {
  const id = normalizeConversationId(conversationId);
  if (id === null) return false;
  const enabled = directive === "activate";
  return updateConversationState(id, stateDir, (state) => {
    if (
      stepIndex !== null &&
      typeof state.orchestration_slash_step_idx === "number" &&
      stepIndex <= state.orchestration_slash_step_idx
    ) {
      return null;
    }
    const prevBrief = state.orchestration_brief_state;
    const prevEnabled = state.orchestration_enabled;
    let briefPending: "active" | "paused" | null = null;
    if (enabled && prevBrief !== "active") {
      briefPending = "active";
    } else if (!enabled && (prevBrief === "active" || prevEnabled === true)) {
      briefPending = "paused";
    }
    const patch: Record<string, unknown> = {
      conversation_id: id,
      orchestration_enabled: enabled,
      orchestration_brief_pending: briefPending,
      orchestration_updated_at: Math.floor(Date.now() / 1000),
    };
    if (stepIndex !== null) {
      patch.orchestration_slash_step_idx = stepIndex;
    }
    return patch;
  });
}

/**
 * Pause every conversation currently marked active (`orchestration_enabled: true`,
 * or inheriting `always_on` with a persisted state file). Called when settings
 * updates leave 0 usable local agents so no session remains locked on.
 */
export function pauseAllActiveOrchestrationSessions(
  stateDir: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  let rawIds: string[];
  try {
    rawIds = listConversationStateIds(stateDir);
  } catch {
    return [];
  }
  const mode = resolveSessionActivationMode(stateDir, { env });
  const paused: string[] = [];
  for (const rawId of rawIds) {
    const id = normalizeConversationId(rawId);
    if (id === null) continue;
    const state = readConversationState(id, stateDir);
    const isExplicitlyOn = state.orchestration_enabled === true;
    const inheritsAlwaysOn =
      typeof state.orchestration_enabled !== "boolean" && mode === "always_on";
    if (!isExplicitlyOn && !inheritsAlwaysOn) continue;
    if (setSessionOrchestrationMode(id, stateDir, false)) {
      paused.push(id);
    }
  }
  return paused;
}
export function setSessionOrchestrationMode(
  conversationId: string,
  stateDir: string,
  enabled: boolean | null,
): boolean {
  const id = normalizeConversationId(conversationId);
  if (id === null) return false;
  return updateConversationState(id, stateDir, (state) => {
    const prevBrief = state.orchestration_brief_state;
    const prevEnabled = state.orchestration_enabled;
    let briefPending: "active" | "paused" | null = null;
    if (enabled === true && prevBrief !== "active") {
      briefPending = "active";
    } else if (
      enabled === false &&
      (prevBrief === "active" ||
        prevEnabled === true ||
        state.orchestration_brief_pending === "paused")
    ) {
      briefPending = "paused";
    }
    return {
      conversation_id: id,
      orchestration_enabled: enabled,
      orchestration_brief_pending: briefPending,
      orchestration_updated_at: Math.floor(Date.now() / 1000),
    };
  });
}

/**
 * Activate orchestration for a session when the brain explicitly dispatches a
 * Brawn task while the session had no explicit preference yet.
 */
export function activateSessionOnDispatch(
  conversationId: string,
  stateDir: string,
): boolean {
  const id = normalizeConversationId(conversationId);
  if (id === null) return false;
  const current = readConversationState(id, stateDir);
  // Respect an explicit per-session pause (`false`) as well as an already-active session (`true`).
  if (typeof current.orchestration_enabled === "boolean") return false;
  return updateConversationState(id, stateDir, (state) => {
    if (typeof state.orchestration_enabled === "boolean") return null;
    return {
      conversation_id: id,
      orchestration_enabled: true,
      orchestration_brief_pending: null,
      orchestration_updated_at: Math.floor(Date.now() / 1000),
    };
  });
}

/**
 * Claim a one-shot PreInvocation brief transition for this conversation.
 *
 * - Active session without an active brief -> injects `HIGH_TRUST_ORCHESTRATOR_BRIEF` once.
 * - Explicitly paused session that previously received an active brief -> injects
 *   `PAUSED_ORCHESTRATOR_NOTICE` once.
 * - Otherwise returns `null` without acquiring a file lock.
 */
export function claimSessionOrchestrationBrief(
  conversationId: string,
  stateDir: string,
  env: Record<string, string | undefined> = process.env,
  hostId?: string | null,
): string | null {
  const id = normalizeConversationId(conversationId);
  if (id === null) return null;
  const preflight = readSessionOrchestrationState(id, stateDir, env);
  const autoAlwaysOnBrief =
    preflight.brief_pending === null &&
    preflight.active &&
    preflight.explicit === null &&
    preflight.brief_state !== "active";
  if (preflight.brief_pending === null && !autoAlwaysOnBrief) return null;
  // Never inject an active brief while all executors are disabled.
  if (preflight.brief_pending === "active" && !preflight.active) return null;

  let claimed: "active" | "paused" | null = null;
  let storedHostId: string | null = null;
  const persisted = updateConversationState(id, stateDir, (state) => {
    if (typeof state.host_id === "string" && state.host_id.trim()) {
      storedHostId = state.host_id.trim();
    }
    const pending =
      state.orchestration_brief_pending === "active" ||
      state.orchestration_brief_pending === "paused"
        ? state.orchestration_brief_pending
        : null;
    if (pending !== null) {
      claimed = pending;
      return {
        orchestration_brief_pending: null,
        orchestration_brief_state: pending,
      };
    }
    if (
      autoAlwaysOnBrief &&
      typeof state.orchestration_enabled !== "boolean" &&
      state.orchestration_brief_state !== "active"
    ) {
      claimed = "active";
      return {
        orchestration_brief_state: "active",
      };
    }
    return null;
  });
  if (!persisted) return null;

  if (claimed === "active") return HIGH_TRUST_ORCHESTRATOR_BRIEF;
  if (claimed === "paused") return buildPausedOrchestratorNotice(hostId ?? storedHostId);
  return null;
}

/**
 * Merge optional one-shot session orchestration brief + optional sidecar panel
 * pill into a single strictly-shaped `PreInvocationHookResult`, or return `null`
 * when nothing needs to be injected on this turn.
 */
export function buildPreInvocationInjection(options: {
  conversationId: string;
  stateDir: string;
  daemonMode: string | null;
  env?: Record<string, string | undefined>;
  hostId?: string | null;
  invocationNum?: number;
  userStepIndex?: number | null;
}): PreInvocationHookInjection | null {
  const env = options.env ?? process.env;
  const id = normalizeConversationId(options.conversationId);
  if (id === null) return null;

  const injectSteps: PreInvocationInjectStep[] = [];
  const brief = claimSessionOrchestrationBrief(id, options.stateDir, env, options.hostId);
  if (brief !== null) {
    injectSteps.push({
      systemMessage: {
        systemMessage: brief,
      },
    });
  }

  if (
    options.daemonMode === "sidecar" &&
    resolveAutoOpenPanel(options.stateDir, { env }) &&
    claimSidecarPanelPillForTurn(id, options.stateDir, {
      userStepIndex: options.userStepIndex ?? null,
    })
  ) {
    injectSteps.push(...buildPanelPillInjection().injectSteps);
  }

  return injectSteps.length > 0 ? { injectSteps } : null;
}
