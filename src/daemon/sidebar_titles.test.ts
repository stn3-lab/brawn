import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { HostAdapter } from "../adapters/types";
import { sidebarPrefixes, stripManagedPrefix } from "../adapters/sidebar_prefix";
import type { JobManager } from "../jobs/jobs";
import { syncConversationTitles } from "./sidebar_titles";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-sidebar-"));
}

function managerWith(
  metas: Record<string, any>[],
  enabled = true,
): JobManager {
  return {
    stateDir: tmp(),
    loadAllMetas: () => metas,
    getSettings: () => ({
      sidebar_title_status: enabled,
    }),
  } as unknown as JobManager;
}

function adapterWith(): {
  adapter: HostAdapter;
  updates: string[];
  states: Array<{ id: string; style?: string }>;
  clears: string[][];
} {
  const updates: string[] = [];
  const states: Array<{ id: string; style?: string }> = [];
  const clears: string[][] = [];
  const adapter = {
    name: "generic",
    isAvailable: () => true,
    sendWakeMessage: async () => ({ ok: false, via: "noop" }),
    updateSidebarTitle: async (
      conversationId: string,
      state?: { style?: string },
    ) => {
      updates.push(conversationId);
      states.push({ id: conversationId, style: state?.style });
    },
    clearSidebarTitles: async (ids: readonly string[] = []) => {
      clears.push([...ids]);
    },
    getBrainState: async () => null,
    handleHookEvent: async () => undefined,
    dispose: () => undefined,
    listDecoratedConversations: () => ["decorated-historical"],
  } as unknown as HostAdapter;
  return { adapter, updates, states, clears };
}

const METAS = [
  {
    job_id: "a-failed",
    status: "failed",
    origin_conversation_id: "conv-a",
    project_root: "/tmp/a",
  },
  {
    job_id: "b-failed",
    status: "timed_out",
    origin_conversation_id: "conv-b",
    project_root: "/tmp/b",
  },
];

test("scoped mutation resync touches only the target conversation", async () => {
  const manager = managerWith(METAS);
  const { adapter, updates } = adapterWith();
  try {
    await syncConversationTitles(manager, adapter, {
      conversationIds: ["conv-a"],
      gapMs: 0,
      flush: true,
    });
    assert.deepEqual(updates, ["conv-a"], "unrelated history must not be re-decorated");
  } finally {
    fs.rmSync(manager.stateDir, { recursive: true, force: true });
  }
});

test("full reconciliation sweeps history and adapter-known decorated conversations", async () => {
  const manager = managerWith(METAS);
  const { adapter, updates } = adapterWith();
  try {
    await syncConversationTitles(manager, adapter, { gapMs: 0, flush: true });
    assert.deepEqual(
      [...updates].sort(),
      ["conv-a", "conv-b", "decorated-historical"].sort(),
    );
  } finally {
    fs.rmSync(manager.stateDir, { recursive: true, force: true });
  }
});

test("scoped clear while titles are disabled only clears the target", async () => {
  const manager = managerWith(METAS, false);
  const { adapter, clears } = adapterWith();
  try {
    await syncConversationTitles(manager, adapter, {
      conversationIds: ["conv-b"],
      gapMs: 0,
    });
    assert.deepEqual(clears, [["conv-b"]]);
  } finally {
    fs.rmSync(manager.stateDir, { recursive: true, force: true });
  }
});

test("sidebar prefixes always use single emoji set including bell and strip legacy symbols", () => {
  const prefixes = sidebarPrefixes();
  assert.deepEqual(prefixes, {
    running: "⚡ ",
    attention: "🔴 ",
    bell: "🔔 ",
  });
  assert.equal(stripManagedPrefix("◉ Legacy running"), "Legacy running");
  assert.equal(stripManagedPrefix("✕ Legacy failed"), "Legacy failed");
  assert.equal(stripManagedPrefix("◎ Legacy bell"), "Legacy bell");
  assert.equal(stripManagedPrefix("🔔 Current bell"), "Current bell");
});
