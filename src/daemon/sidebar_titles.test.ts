import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { HostAdapter } from "../adapters/types";
import { sidebarPrefixes, stripManagedPrefix } from "../adapters/sidebar_prefix";
import type { JobManager } from "../jobs/manager";
import { mergeConversationState } from "../shared/conversation_state";
import { dismissAttention } from "../wake/attention";
import {
  conversationTitleStates,
  maybeLazyReconcileConversationTitle,
  syncConversationTitles,
} from "./sidebar_titles";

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

test("lazy title reconciliation runs once only for persisted Brawn-owned prefixes", async () => {
  const manager = managerWith(METAS);
  const { adapter, updates } = adapterWith();
  const emptyManager = managerWith(METAS);
  const empty = adapterWith();
  try {
    mergeConversationState("conv-lazy", manager.stateDir, {
      conversation_id: "conv-lazy",
      sidebar_last_prefix: "🔴 ",
    });
    maybeLazyReconcileConversationTitle(manager, adapter, "conv-lazy");
    maybeLazyReconcileConversationTitle(manager, adapter, "conv-lazy");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(updates, ["conv-lazy"]);

    maybeLazyReconcileConversationTitle(emptyManager, empty.adapter, "conv-empty");
    maybeLazyReconcileConversationTitle(emptyManager, empty.adapter, "conv-empty");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(empty.updates, []);
  } finally {
    fs.rmSync(manager.stateDir, { recursive: true, force: true });
    fs.rmSync(emptyManager.stateDir, { recursive: true, force: true });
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

test("subsequent completed job does not auto-clear an unresolved failure without explicit resolution", () => {
  const states = conversationTitleStates([
    {
      job_id: "old-interrupted",
      status: "interrupted",
      origin_conversation_id: "conv-unresolved",
      created_at: 100,
      finished_at: 110,
    },
    {
      job_id: "later-ok",
      status: "completed",
      origin_conversation_id: "conv-unresolved",
      created_at: 140,
      finished_at: 160,
    },
  ]);
  assert.equal(states.get("conv-unresolved")?.failed, 1);
  assert.deepEqual(states.get("conv-unresolved")?.failedJobIds, ["old-interrupted"]);
});

test("sidebar_acked_failed_ids suppresses acknowledged failures while a new failure lights red again", () => {
  const stateDir = tmp();
  try {
    mergeConversationState("conv-acked", stateDir, {
      conversation_id: "conv-acked",
      sidebar_acked_failed_ids: ["job-1"],
    });
    const ackedOnly = conversationTitleStates(
      [
        {
          job_id: "job-1",
          status: "failed",
          origin_conversation_id: "conv-acked",
        },
      ],
      { stateDir },
    );
    assert.equal(ackedOnly.get("conv-acked")?.failed ?? 0, 0);
    assert.deepEqual(ackedOnly.get("conv-acked")?.failedJobIds ?? [], []);

    const withNewFailure = conversationTitleStates(
      [
        {
          job_id: "job-1",
          status: "failed",
          origin_conversation_id: "conv-acked",
        },
        {
          job_id: "job-2",
          status: "timed_out",
          origin_conversation_id: "conv-acked",
        },
      ],
      { stateDir },
    );
    assert.equal(withNewFailure.get("conv-acked")?.failed, 1);
    assert.deepEqual(withNewFailure.get("conv-acked")?.failedJobIds, ["job-2"]);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("attention_dismissed.json suppresses red badge even without meta.resolution", () => {
  const stateDir = tmp();
  try {
    dismissAttention(stateDir, {
      conversationId: "conv-dismissed",
      jobId: "dismissed-job",
    });
    const states = conversationTitleStates(
      [
        {
          job_id: "dismissed-job",
          status: "failed",
          origin_conversation_id: "conv-dismissed",
          created_at: 100,
          finished_at: 110,
        },
        {
          job_id: "other-failed-job",
          status: "failed",
          origin_conversation_id: "conv-still-red",
          created_at: 100,
          finished_at: 110,
        },
      ],
      { stateDir },
    );
    assert.equal(states.get("conv-dismissed")?.failed ?? 0, 0);
    assert.deepEqual(states.get("conv-dismissed")?.failedJobIds ?? [], []);
    assert.equal(states.get("conv-still-red")?.failed, 1);
    assert.deepEqual(states.get("conv-still-red")?.failedJobIds, ["other-failed-job"]);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
