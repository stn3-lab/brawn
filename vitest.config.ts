import { defineConfig } from "vitest/config";

// Vitest runs the TypeScript suites directly from the source tree, so no
// `.test-dist/` bundling step is required. The source roots mirror the old
// custom runner exactly: backend unit tests under `src/`, frontend unit tests
// under `ui/src/`, and cross-subsystem/E2E suites under `tests/`.
const includePackagingRelease = process.argv.some((arg) =>
  arg.includes("packaging_release"),
);

export default defineConfig({
  test: {
    include: [
      "src/**/*.test.ts",
      "ui/src/**/*.test.ts",
      "tests/**/*.test.ts",
      "shared/**/*.test.ts",
    ],
    exclude: [
      "dist/**",
      ".test-dist/**",
      "node_modules/**",
      "ui/node_modules/**",
      ...(includePackagingRelease ? [] : ["tests/e2e/packaging_release.test.ts"]),
    ],
    environment: "node",
    // Strip host Antigravity/VS Code/CI environment variables before any suite
    // loads so the same tests pass in every launcher.
    setupFiles: ["tests/vitest.setup.ts"],
    // Forks isolate files that mutate `process.env`, call `process.chdir()`,
    // spawn child processes, or install process-level signal handlers.
    pool: "forks",
    testTimeout: 30000,
    hookTimeout: 30000,
    // UI tests read CSS as text and never rely on stylesheet side effects;
    // stubbing CSS keeps any incidental `.css`/`?inline` import resolvable
    // just as the previous esbuild bundle did.
    css: false,
  },
});
