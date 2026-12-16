import { defineConfig } from "vitest/config";

// Dedicated serial Vitest configuration for packaging/release E2E tests that
// rebuild `dist/`, invoke `publish.mjs`, or stage archives under `release/`.
export default defineConfig({
  test: {
    include: ["tests/e2e/packaging_release.test.ts"],
    fileParallelism: false,
    environment: "node",
    // Strip host Antigravity/VS Code/CI environment variables before any suite
    // loads so the same tests pass in every launcher.
    setupFiles: ["tests/vitest.setup.ts"],
    pool: "forks",
    testTimeout: 30000,
    hookTimeout: 30000,
    css: false,
  },
});
