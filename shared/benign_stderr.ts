// Known self-healed CLI stderr noise patterns that are safe to fold on success.
// Shared between backend job text shaping and cockpit UI contracts.

export const BENIGN_SUCCESS_STDERR: readonly RegExp[] = [
  /codex_core::tools::router:\s*error=unsupported call:?\s*update_plan/i,
  /codex_core::tools::router:\s*error=failed to parse function arguments/i,
  /\[claude-code:unrecognized_model\]/i,
];
