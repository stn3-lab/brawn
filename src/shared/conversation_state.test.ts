import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  CONVERSATION_STATE_LOCK_WAIT_MS,
  mergeConversationState,
  readConversationState,
  updateConversationState,
} from "./conversation_state";
import { conversationIdlePath } from "./constants";
import { claimPanelPillShown, markPanelPillPending } from "./panel_pill";

function tmp(prefix = "geminiron-conversation-state-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const CONVERSATION = "conv-1";

test("locked merges preserve native_board, panel_pill_shown, and fully_idle", () => {
  const dir = tmp();
  try {
    assert.equal(
      mergeConversationState(CONVERSATION, dir, { native_board: true }),
      true,
    );
    assert.equal(markPanelPillPending(CONVERSATION, dir), true);
    assert.equal(claimPanelPillShown(CONVERSATION, dir), true);
    assert.equal(
      mergeConversationState(CONVERSATION, dir, {
        fully_idle: true,
        term: "NO_TOOL_CALL",
      }),
      true,
    );

    assert.deepEqual(readConversationState(CONVERSATION, dir), {
      native_board: true,
      panel_pill_pending: false,
      panel_pill_shown: true,
      fully_idle: true,
      term: "NO_TOOL_CALL",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an aborted update never writes and unsafe ids are rejected", () => {
  const dir = tmp();
  try {
    assert.equal(
      updateConversationState(CONVERSATION, dir, () => null),
      false,
    );
    assert.deepEqual(readConversationState(CONVERSATION, dir), {});

    for (const unsafe of ["../escape", "a/b", "..", "foo\0bar", ""]) {
      assert.equal(
        mergeConversationState(unsafe, dir, { native_board: true }),
        false,
      );
    }
    const stateFiles = fs.existsSync(path.join(dir, "conversation_state"))
      ? fs.readdirSync(path.join(dir, "conversation_state"))
      : [];
    assert.deepEqual(stateFiles, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a live foreign lock fails open within the short hook deadline", () => {
  const dir = tmp();
  try {
    const target = conversationIdlePath(CONVERSATION, dir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // A fresh lock owned by this live process cannot be reclaimed, so the
    // writer must give up instead of waiting the default 20 seconds.
    fs.writeFileSync(`${target}.lock`, `${process.pid}:${Date.now()}:test\n`);
    const started = Date.now();
    assert.equal(
      mergeConversationState(CONVERSATION, dir, { native_board: true }),
      false,
    );
    const elapsed = Date.now() - started;
    assert.ok(
      elapsed >= CONVERSATION_STATE_LOCK_WAIT_MS - 20 &&
        elapsed < 2_000,
      `lock wait must stay bounded (took ${elapsed}ms)`,
    );
    assert.deepEqual(readConversationState(CONVERSATION, dir), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("claimPanelPillShown returns without touching the lock when nothing is pending", () => {
  const dir = tmp();
  try {
    const target = conversationIdlePath(CONVERSATION, dir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      `${JSON.stringify({
        native_board: true,
        panel_pill_pending: false,
        panel_pill_shown: false,
      })}\n`,
    );
    fs.writeFileSync(`${target}.lock`, `${process.pid}:${Date.now()}:test\n`);
    const started = Date.now();
    assert.equal(claimPanelPillShown(CONVERSATION, dir), false);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 100, `fast pre-check must not wait for a lock (${elapsed}ms)`);
    // The foreign lock was never touched.
    assert.equal(fs.existsSync(`${target}.lock`), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
