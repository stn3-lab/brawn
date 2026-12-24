// Vitest setup: keep every suite independent of the shell that launched it.
//
// Antigravity, VS Code, and CI can all export host-specific variables. Those
// values are runtime inputs for the plugin, never test fixtures, so remove
// them before any test module is evaluated. Suites that need a host variable
// pass it explicitly through `JobManager({ env })` or set it inside the test.

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, vi } from "vitest";
import { closeAllStateDbs, closeStateDbsUnder } from "../src/shared/state_db";

const stateDbCleanup = vi.hoisted(() => ({
  closeUnder: (_target: string): void => {},
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const targetPath = (target: unknown): string | null => {
    if (typeof target === "string") return path.resolve(target);
    if (target instanceof URL) return fileURLToPath(target);
    if (Buffer.isBuffer(target)) return path.resolve(target.toString("utf8"));
    return null;
  };
  const rmSync: typeof actual.rmSync = ((target: any, options?: any) => {
    const targetString = targetPath(target);
    if (targetString) stateDbCleanup.closeUnder(targetString);
    return (actual.rmSync as (...args: unknown[]) => unknown)(target, options);
  }) as typeof actual.rmSync;
  const rm: typeof actual.promises.rm = (async (target: any, options?: any) => {
    const targetString = targetPath(target);
    if (targetString) stateDbCleanup.closeUnder(targetString);
    return (actual.promises.rm as (...args: unknown[]) => unknown)(target, options);
  }) as typeof actual.promises.rm;
  const promises = { ...actual.promises, rm };
  const wrapped = { ...actual, rmSync, promises };
  return { ...wrapped, default: wrapped };
});

stateDbCleanup.closeUnder = closeStateDbsUnder;

const AMBIENT_PREFIXES = ["ANTIGRAVITY_", "AGY_", "BRAWN_"];

for (const key of Object.keys(process.env)) {
  if (AMBIENT_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    delete process.env[key];
  }
}

afterEach(() => {
  closeAllStateDbs();
});
