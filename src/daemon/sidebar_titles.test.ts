import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { HostAdapter } from "../adapters/types";
import { sidebarPrefixes, stripManagedPrefix } from "../adapters/sidebar_prefix";
import type { JobManager } from "../jobs/jobs";
import { dismissAttention } from "../wake/attention";
import {
  conversationTitleStates,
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

test("subsequent completed job strictly after a failure clears zombie red badge", () => {
  const states = conversationTitleStates([
    {
      job_id: "old-interrupted",
      status: "interrupted",
      origin_conversation_id: "conv-recovered",
      created_at: 100,
      finished_at: 110,
    },
    {
      job_id: "replacement-ok",
      status: "completed",
      origin_conversation_id: "conv-recovered",
      created_at: 140,
      finished_at: 160,
    },
  ]);
  assert.equal(states.get("conv-recovered")?.failed ?? 0, 0);
});

test("parallel batch failure stays red even when sibling in same batch completes later", () => {
  const states = conversationTitleStates([
    {
      job_id: "batch-failed",
      status: "failed",
      origin_conversation_id: "conv-batch",
      created_at: 100,
      finished_at: 110,
    },
    {
      job_id: "batch-completed",
      status: "completed",
      origin_conversation_id: "conv-batch",
      created_at: 100,
      finished_at: 130,
    },
  ]);
  assert.equal(states.get("conv-batch")?.failed, 1);
});

test("missing or non-positive timestamps do not auto-clear unresolved failures", () => {
  const states = conversationTitleStates([
    {
      job_id: "no-ts-failed",
      status: "failed",
      origin_conversation_id: "conv-missing-fail-ts",
    },
    {
      job_id: "later-ok",
      status: "completed",
      origin_conversation_id: "conv-missing-fail-ts",
      created_at: 200,
    },
    {
      job_id: "zero-ts-completed-failed",
      status: "timed_out",
      origin_conversation_id: "conv-missing-ok-ts",
      created_at: 100,
      finished_at: 110,
    },
    {
      job_id: "zero-ts-completed",
      status: "completed",
      origin_conversation_id: "conv-missing-ok-ts",
      created_at: 0,
    },
  ]);
  assert.equal(states.get("conv-missing-fail-ts")?.failed, 1);
  assert.equal(states.get("conv-missing-ok-ts")?.failed, 1);
});

test("newer failure after recovery triggers red badge and supports ISO timestamps", () => {
  const states = conversationTitleStates([
    {
      job_id: "job-a-old-fail",
      status: "failed",
      origin_conversation_id: "conv-relapse",
      created_at: "2026-12-17T00:01:40.000Z",
      finished_at: "2026-12-17T00:01:50.000Z",
    },
    {
      job_id: "job-c-recovered",
      status: "completed",
      origin_conversation_id: "conv-relapse",
      created_at: "2026-12-17T00:02:20.000Z",
      finished_at: "2026-12-17T00:02:40.000Z",
    },
    {
      job_id: "job-d-new-fail",
      status: "failed",
      origin_conversation_id: "conv-relapse",
      created_at: "2026-12-17T00:03:30.000Z",
      finished_at: "2026-12-17T00:03:40.000Z",
    },
  ]);
  assert.equal(states.get("conv-relapse")?.failed, 1);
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
    assert.equal(states.get("conv-still-red")?.failed, 1);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
