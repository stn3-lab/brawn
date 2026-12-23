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

test("corrupt brawn.db fails open without throwing on read or update", () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, "brawn.db"), "corrupt-not-sqlite");
    assert.deepEqual(readConversationState(CONVERSATION, dir), {});
    assert.equal(
      mergeConversationState(CONVERSATION, dir, { native_board: true }),
      false,
    );
  } finally {
    closeStateDb(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
