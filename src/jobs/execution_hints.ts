// Compact, role-aware execution hints prepended to executor prompts.
//
// The telemetry profile shows most wall time is fixed per-round model latency,
// so the cheapest win is fewer, fatter rounds. The prefix is stable per role so
// provider prompt caching stays effective, and it can be disabled with
// `BRAWN_EXECUTION_HINTS=0` (also `false` / `off` / `no`).

const DISABLED_VALUES = new Set(["0", "false", "off", "no"]);

export const EXECUTION_HINTS_ENV = "BRAWN_EXECUTION_HINTS";

/** Execution hints are enabled unless the value explicitly disables them. */
export function executionHintsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[EXECUTION_HINTS_ENV];
  if (typeof raw !== "string") {
    return true;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return true;
  }
  return !DISABLED_VALUES.has(normalized);
}

const NO_NESTING_NOTE =
  "- You are already a focused subagent; execute directly and do not spawn nested subagents.";

const BATCH_NOTE =
  "- Batch 3-6 independent read/search/edit tool calls in one turn instead of one call per turn.\n" +
  "- Read the full relevant line range in one read instead of repeated micro-reads.\n" +
  NO_NESTING_NOTE;

const EDITOR_NOTE =
  `${BATCH_NOTE}\n` +
  "- Keep edits minimal and strictly scoped to the task contract; do not write speculative extra tests or unrelated refactors.\n" +
  "- Avoid redundant reasoning and re-reads; inspect only what the edit requires.\n" +
  "- While iterating, run only targeted tests for the files you changed.\n" +
  "- After all edits are complete, run the single targeted verification command once: the full verification gate as a single chained command. Do not repeat it. Do not list changed files, paste diffs, or repeat full test logs (captured automatically); end with at most 3 bullets of non-obvious decisions/caveats, or simply 'Done.'";

const REVIEWER_NOTE =
  "- Perform a focused diff review within <=90 seconds and <=8 tool calls: run `git diff` once, inspect impacted callers once, then emit the verdict immediately.\n" +
  `${NO_NESTING_NOTE}\n` +
  "- Check correctness, regressions, edge cases, and security; avoid speculative style nitpicks, unrelated files, and re-reads.\n" +
  "- Keep reasoning tight and emit a concise verdict (`APPROVE` or actionable findings with file:line).";

const READER_NOTE =
  "- Batch 4-8 parallel file reads per turn and avoid redundant re-reads.\n" +
  `${NO_NESTING_NOTE}\n` +
  "- Emit the final verdict or report concisely.";

/** Stable per-role hint block (~90-140 tokens) used as part of the prefix. */
export function executionEfficiencyPreamble(role: string): string {
  const specific =
    role === "implementer" || role === "tester"
      ? EDITOR_NOTE
      : role === "reviewer"
        ? REVIEWER_NOTE
        : role === "explorer"
          ? READER_NOTE
          : BATCH_NOTE;
  return `[Execution Efficiency]\n${specific}`;
}

interface ComposePromptOptions {
  /** Resumed sessions already carry the role context; hints still apply. */
  resume?: boolean;
  env?: Record<string, string | undefined>;
}

/**
 * Compose the prompt sent to an executor.
 *
 * Fresh jobs carry the role preamble plus the efficiency block; resumed jobs
 * carry only the efficiency block (the session already knows its role).
 */
export function composeExecutionPrompt(
  role: string,
  prompt: string,
  rolePreamble: string,
  options: ComposePromptOptions = {},
): string {
  const hints = executionHintsEnabled(options.env) ? executionEfficiencyPreamble(role) : "";
  const prefix =
    options.resume || !rolePreamble
      ? hints
      : hints
        ? `${rolePreamble}\n${hints}`
        : rolePreamble;
  if (!prefix) {
    return prompt;
  }
  return `${prefix}\n\n${prompt}`;
}
