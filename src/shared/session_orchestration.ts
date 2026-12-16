// Per-session Brawn orchestration activation & single-shot PreInvocation brief.
//
// Each conversation owns an optional `orchestration_enabled` flag in
// `conversation_state/<id>.json`. When unset, the global `session_activation_mode`
// setting decides whether a session starts in Standby (`opt_in`, default) or
// active (`always_on`).
//
// When a session enters active orchestration, `PreInvocation` injects the compact
// High-Trust Contract brief at most once so subsequent turns keep the cloud
// prompt cache warm.

import * as fs from "node:fs";
import * as path from "node:path";

import { normalizeConversationId } from "./conversation_id";
import {
  readConversationState,
  updateConversationState,
} from "./conversation_state";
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
  "Tools (call via `call_mcp_tool` with ServerName=\"brawn_brawn_bridge\" — no need to read schema JSON files or SKILL.md first): `dispatch_task({prompt, cwd, conversation_id, task_title, batch_id, phase?(\"explore\"|\"plan\"|\"execute\"|\"review\"|\"verify\"|\"other\"), role?(\"implementer\"|\"explorer\"|\"reviewer\"|\"tester\"), executor?(\"dsh\"|\"codex\"|\"claude\"|\"agy\"), model?, reasoning_effort?(\"inherit\"|\"low\"|\"medium\"|\"high\"), allowed_paths?, use_worktree?})` | `inspect_task({task_id, include_diff?})` | `resume_task({task_id, prompt, conversation_id?})` | `merge_task({task_id, cleanup?})` | `cancel_task({task_id, cleanup_worktree?, reason?})`.",
  "1. Trust the IC (No Micromanagement): Do NOT run serial read-only `explore` jobs to copy source lines back into AGY. Dispatch ONE worker (`role: \"implementer\"`) to explore, implement, and test end-to-end inside one warm-cache session (aim for 3-5 min turnaround so cloud prompt cache stays warm). Only split into 2-3 parallel worktrees for genuinely disjoint modules.",
  "2. Delta Contract (~500-1000 chars, never parrot): Structure the prompt into 3 short parts — (a) Goal & Non-goals (2-3 lines + `allowed_paths` if scoped), (b) Key Invariants & Pitfalls (2-4 high-signal bullets that prevent subtle edge-case bugs), and (c) Exact Targeted Verification Command (1 command — do NOT paste huge verbatim specs or add unrelated repo-wide test sweeps). Omit `executor` to use the user's configured default; optionally set `reasoning_effort` (`medium` for routine single-point fixes, `high` for complex debugging/reviews, omit to inherit). Pass `conversation_id`, `task_title`, `batch_id`, `phase`, and `use_worktree: true` when writes may overlap. End the turn immediately after `dispatch_task` / `resume_task` (never poll).",
  "3. Manager PR-Diff Gate: When the worker finishes, inspect `inspect_task(task_id=..., include_diff=true)` (`details.git.diff` + `details.commands`) directly. If `details.commands` shows the targeted test/build command exited `0` and the inline diff is clean, trust it directly — do NOT re-read full modified source files or re-run the worker's test suite locally. Only re-verify locally or `resume_task` (on the SAME warm session, 2-3 crisp lines) if the diff or command exit codes expose a concrete bug/omission. Dispatch an independent cross-engine `reviewer` ONLY for high-risk/security/concurrency changes, scoped to a fast (<2 min) diff review. Merge with `merge_task(task_id=..., cleanup=true)` and reply in concise product language.",
].join("\n");

export const PAUSED_ORCHESTRATOR_NOTICE =
  "[Brawn] Orchestration paused for this session. Work directly as native Antigravity until re-enabled.";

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

const USER_REQUEST_TAG_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const BRAWN_SLASH_RE = /^\/brawn(?::brawn)?(?:\s+([\s\S]*))?$/i;
const BRAWN_PAUSE_ARG_RE = /^(?:off|pause|stop|standby)(?:\s|$)/i;
const TRANSCRIPT_TAIL_BYTES = 24 * 1024;

export interface ParsedBrawnSlashCommand {
  directive: BrawnSlashDirective;
  bare: boolean;
}

/**
 * Parse a leading `/brawn` or `/brawn off` slash directive from a user
 * message (including Antigravity's `<USER_REQUEST>` wrapper), distinguishing
 * bare `/brawn` from `/brawn <task>`.
 */
export function parseBrawnSlashCommand(
  rawText: string,
): ParsedBrawnSlashCommand | null {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  const wrapped = USER_REQUEST_TAG_RE.exec(rawText);
  const text = (wrapped ? wrapped[1] : rawText).trim();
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
 * message (including Antigravity's `<USER_REQUEST>` wrapper).
 */
export function parseBrawnSlashDirective(rawText: string): BrawnSlashDirective | null {
  return parseBrawnSlashCommand(rawText)?.directive ?? null;
}

/**
 * Read the most recent explicit `USER_INPUT` event from a conversation's
 * `transcript.jsonl` tail. Used as a fast (<1ms), fail-open fallback when
 * Antigravity omits the user prompt from the `PreInvocation` hook payload.
 */
export function readLatestUserInputFromTranscript(
  transcriptPath: string,
): { content: string; stepIndex: number | null } | null {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) return null;
    fd = fs.openSync(transcriptPath, "r");
    const start = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES);
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, start);
    let raw = buffer.subarray(0, read).toString("utf8");
    if (start > 0) {
      const nl = raw.indexOf("\n");
      raw = nl >= 0 ? raw.slice(nl + 1) : "";
    }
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
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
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
  const dir = path.join(stateDir, "conversation_state");
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const mode = resolveSessionActivationMode(stateDir, { env });
  const paused: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const rawId = entry.slice(0, -5);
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
  const persisted = updateConversationState(id, stateDir, (state) => {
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
  if (claimed === "paused") return PAUSED_ORCHESTRATOR_NOTICE;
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
  invocationNum?: number;
  userStepIndex?: number | null;
}): PreInvocationHookInjection | null {
  const env = options.env ?? process.env;
  const id = normalizeConversationId(options.conversationId);
  if (id === null) return null;

  const injectSteps: PreInvocationInjectStep[] = [];
  const brief = claimSessionOrchestrationBrief(id, options.stateDir, env);
  if (brief !== null) {
    injectSteps.push({
      systemMessage: {
        systemMessage: brief,
      },
    });
  }

  const invNum =
    typeof options.invocationNum === "number" && Number.isFinite(options.invocationNum)
      ? Math.trunc(options.invocationNum)
      : 0;
  if (
    invNum <= 0 &&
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
