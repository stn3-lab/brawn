import { defineConfig } from "vitest/config";

// Dedicated serial Vitest configuration for opt-in pre-release live executor
// lifecycle tests (`BRAWN_LIVE_EXECUTOR_TESTS=1`).
//
// Deliberately omits `tests/vitest.setup.ts`: that setup strips `BRAWN_*` /
// `AGY_*` / `ANTIGRAVITY_*` env vars and redirects `HOME` to a blank temp dir,
// which would break live CLI authentication (`agy`, `dsh`, `claude`, `codex`)
// and read-only inspection of `~/.gemini/antigravity-cli/conversation_summaries.db`.
export default defineConfig({
  test: {
    include: ["tests/e2e/live_executor_lifecycle.test.ts"],
    fileParallelism: false,
    environment: "node",
    pool: "forks",
    testTimeout: 120_000,
    hookTimeout: 60_000,
    css: false,
  },
});
