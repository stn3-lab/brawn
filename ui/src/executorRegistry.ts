/**
 * Canonical executor identity.
 *
 * Every surface (dashboard, side panel, cockpit, orbs, stats, trajectory) reads
 * display names, badge text, vendor/provider mapping, and brand colours from
 * here. `dsh` (DeepSeek Harness) is the default subagent executor; `claude` and
 * `codex` remain explicit choices and independent reviewers.
 *
 * Harness identity and model provider stay separate: `dsh` is the harness and
 * `deepseek` is its default model provider, so a Claude/Codex model running
 * inside another harness is never presented as DeepSeek.
 */

export type ExecutorId = "dsh" | "claude" | "codex" | "agy";

export type ExecutorProvider = "deepseek" | "anthropic" | "openai" | "google";

export interface ExecutorTheme {
  /** Stable executor id. */
  id: ExecutorId;
  /** Full product name for detail views and tooltips. */
  displayName: string;
  /** Short badge matching the existing Claude / Codex label width. */
  badge: string;
  /** Default model provider for this harness. */
  provider: ExecutorProvider;
  /** Primary brand hue used by orbs, edges, and vendor pills. */
  hue: string;
  /** Light accent used for gradients and highlights. */
  accent: string;
}

export const EXECUTORS: Record<ExecutorId, ExecutorTheme> = {
  dsh: {
    id: "dsh",
    displayName: "DeepSeek Harness",
    badge: "DSH",
    provider: "deepseek",
    hue: "#4D6BFE",
    accent: "#9DB4FF",
  },
  claude: {
    id: "claude",
    displayName: "Claude Code",
    badge: "Claude",
    provider: "anthropic",
    hue: "#D97757",
    accent: "#F4B79A",
  },
  codex: {
    id: "codex",
    displayName: "Codex CLI",
    badge: "Codex",
    provider: "openai",
    hue: "#10A37F",
    accent: "#7BE3C4",
  },
  agy: {
    id: "agy",
    displayName: "Antigravity",
    badge: "AGY",
    provider: "google",
    hue: "#4796E3",
    accent: "#A78BFA",
  },
};

/** Executors the dispatcher accepts for subagent work. */
export const DISPATCH_EXECUTORS = ["dsh", "claude", "codex", "agy"] as const;

export type DispatchExecutor = (typeof DISPATCH_EXECUTORS)[number];

/** Default executor when `dispatch_task` omits `executor`. */
export const DEFAULT_EXECUTOR_ID: DispatchExecutor = "dsh";

const EXECUTOR_ALIASES: Record<string, ExecutorId> = {
  dsh: "dsh",
  "deepseek-harness": "dsh",
  deepseek_harness: "dsh",
  "deepseek harness": "dsh",
  deepseek: "dsh",
  claude: "claude",
  "claude-code": "claude",
  claude_code: "claude",
  anthropic: "claude",
  codex: "codex",
  "codex-cli": "codex",
  openai: "codex",
  agy: "agy",
  google: "agy",
  gemini: "agy",
  antigravity: "agy",
  orchestrator: "agy",
};

/**
 * Normalize an executor or vendor string.
 *
 * Unknown values resolve to the default executor (`dsh`) rather than silently
 * labelling them as Codex. Backend jobs always carry a known executor, so this
 * only affects partially populated payloads.
 */
export function normalizeExecutor(value: string): ExecutorId {
  const key = value.trim().toLowerCase();
  return EXECUTOR_ALIASES[key] ?? DEFAULT_EXECUTOR_ID;
}

export function isDispatchExecutor(value: string): value is DispatchExecutor {
  const key = value.trim().toLowerCase();
  return (DISPATCH_EXECUTORS as readonly string[]).includes(key);
}

export function executorTheme(value: string): ExecutorTheme {
  return EXECUTORS[normalizeExecutor(value)];
}

export function executorBadge(value: string): string {
  return executorTheme(value).badge;
}

export function executorDisplayName(value: string): string {
  return executorTheme(value).displayName;
}

export function executorProvider(value: string): ExecutorProvider {
  return executorTheme(value).provider;
}

export interface ExecutorAvailability {
  dsh?: boolean;
  claude?: boolean;
  codex?: boolean;
  agy?: boolean;
}

/** Available dispatch executors in stable order (dsh, claude, codex, agy). */
export function availableDispatchExecutors(
  capabilities: ExecutorAvailability | null | undefined,
): DispatchExecutor[] {
  if (!capabilities) return [];
  return DISPATCH_EXECUTORS.filter((id) => capabilities[id] === true);
}

export function hasDispatchExecutor(
  capabilities: ExecutorAvailability | null | undefined,
): boolean {
  return availableDispatchExecutors(capabilities).length > 0;
}

/** Readiness line for the idle standby strip, e.g. `DSH / Claude / Codex`. */
export function executorReadinessLabel(
  capabilities: ExecutorAvailability | null | undefined,
): string {
  const labels = availableDispatchExecutors(capabilities).map((id) => EXECUTORS[id].badge);
  return labels.join(" / ");
}

/** Short availability summary such as `DSH / Codex`. */
export function availableExecutorLabel(
  capabilities: ExecutorAvailability | null | undefined,
): string {
  return availableDispatchExecutors(capabilities)
    .map((id) => EXECUTORS[id].badge)
    .join(" / ");
}

/** True when the reviewer ran on a different engine than the implementer. */
export function isCrossEngineReview(implementer: string, reviewer: string): boolean {
  if (!reviewer.trim()) return false;
  return normalizeExecutor(implementer) !== normalizeExecutor(reviewer);
}
