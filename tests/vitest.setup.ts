// Vitest setup: keep every suite independent of the shell that launched it.
//
// Antigravity, VS Code, and CI can all export host-specific variables. Those
// values are runtime inputs for the plugin, never test fixtures, so remove
// them before any test module is evaluated. Suites that need a host variable
// pass it explicitly through `JobManager({ env })` or set it inside the test.

import { afterEach } from "vitest";
import { closeAllStateDbs } from "../src/shared/state_db";

const AMBIENT_PREFIXES = ["ANTIGRAVITY_", "AGY_", "BRAWN_"];

for (const key of Object.keys(process.env)) {
  if (AMBIENT_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    delete process.env[key];
  }
}

afterEach(() => {
  closeAllStateDbs();
});
