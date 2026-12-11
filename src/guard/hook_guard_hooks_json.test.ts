import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  attentionForJobs,
  buildCockpitState,
  computeBrainState,
  lifecycleFor,
} from "../cockpit/cockpit_bridge";
import {
  BRAIN_HOOK_FRESH_SEC,
  clearBrainRpcCache,
  detectBrainActivity,
  readBrainHookState,
  recordBrainIdle,
  recordBrainRunning,
} from "../cockpit/brain_state";
import { ContextMonitor } from "../cockpit/context_monitor";
import { JobManager } from "../jobs/jobs";
import { CockpitHarness } from "../../tests/helpers/cockpitHarness";
import {
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  updateUnifiedSettings,
} from "../shared/settings";
import { writePendingCompletions } from "../wake/pending_completions";

type Dict = Record<string, any>;

(() => {
test("hooks.json keeps PreInvocation and Stop as flat handler arrays (no matcher)", () => {
  const hooks = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "hooks.json"), "utf8"),
  );
  for (const group of Object.values(hooks) as Dict[]) {
    assert.ok(Array.isArray(group.PreInvocation), "PreInvocation must be an array");
    assert.ok(Array.isArray(group.Stop), "Stop must be an array");
    for (const handler of group.PreInvocation) {
      assert.equal(handler.type, "command");
      assert.equal(typeof handler.command, "string");
      assert.equal("matcher" in handler, false);
      assert.equal("hooks" in handler, false);
    }
    for (const handler of group.Stop) {
      assert.equal(handler.type, "command");
      assert.equal(typeof handler.command, "string");
      assert.equal("matcher" in handler, false);
      assert.equal("hooks" in handler, false);
    }
    for (const entry of group.PreToolUse ?? []) {
      assert.ok(Array.isArray(entry.hooks), "PreToolUse is matcher-grouped");
      assert.match(String(entry.matcher), /mcp__geminiron/);
      assert.match(String(entry.matcher), /geminiron\[\^:\]\*:\.\*/);
    }
  }
});
})();
