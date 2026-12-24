import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  mergeConversationState,
  readConversationState,
  updateConversationState,
} from "./conversation_state";
import { closeStateDb, listConversationStateIds } from "./state_db";

function tmp(prefix = "brawn-conversation-state-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const CONVERSATION = "conv-1";

test("atomic SQLite merges preserve native_board, orchestration_enabled, and fully_idle", () => {
  const dir = tmp();
  try {
    assert.equal(
      mergeConversationState(CONVERSATION, dir, { native_board: true }),
      true,
    );
    assert.equal(
      mergeConversationState(CONVERSATION, dir, { orchestration_enabled: true }),
      true,
    );
    assert.equal(
      mergeConversationState(CONVERSATION, dir, {
        fully_idle: true,
        term: "NO_TOOL_CALL",
      }),
      true,
    );

    assert.deepEqual(readConversationState(CONVERSATION, dir), {
      native_board: true,
      orchestration_enabled: true,
      fully_idle: true,
      term: "NO_TOOL_CALL",
    });
    assert.equal(fs.existsSync(path.join(dir, "conversation_state")), false);
  } finally {
    closeStateDb(dir);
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
    assert.deepEqual(listConversationStateIds(dir), []);
    assert.equal(fs.existsSync(path.join(dir, "conversation_state")), false);
  } finally {
    closeStateDb(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt brawn.db self-heals on write and unopenable path fails open without throwing", () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, "brawn.db"), "corrupt-not-sqlite");
    assert.deepEqual(readConversationState(CONVERSATION, dir), {});
    // Writable open quarantines the corrupt file and restores persistence.
    assert.equal(
      mergeConversationState(CONVERSATION, dir, { native_board: true }),
      true,
    );
    assert.deepEqual(readConversationState(CONVERSATION, dir), { native_board: true });
    assert.ok(fs.readdirSync(dir).some((name) => name.startsWith("brawn.db.corrupt.")));
  } finally {
    closeStateDb(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Non-recoverable path failure (directory at brawn.db) still fails open without throwing.
  const badDir = tmp();
  try {
    fs.mkdirSync(path.join(badDir, "brawn.db"));
    assert.deepEqual(readConversationState(CONVERSATION, badDir), {});
    assert.equal(
      mergeConversationState(CONVERSATION, badDir, { native_board: true }),
      false,
    );
  } finally {
    closeStateDb(badDir);
    fs.rmSync(badDir, { recursive: true, force: true });
  }
});
