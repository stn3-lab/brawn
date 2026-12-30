import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { JobManager } from "../../src/jobs/manager";
import { closeStateDb, getKv, setKv } from "../../src/shared/state_db";
import {
  readConversationBinding,
  resolveBindingScope,
  writeConversationBinding,
} from "../../src/wake/conversation_binding";
import { rmWithRetry } from "../../src/shared/utils";

const CONV_A = "aaaaaaaa-1111-4111-8111-111111111111";
const CONV_B = "bbbbbbbb-2222-4222-8222-222222222222";
const SCOPE_A = "ls:111:4100";
const SCOPE_B = "ls:222:4101";

function tmp(prefix = "brawn-binding-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    closeStateDb(dir);
    rmWithRetry(dir);
  }
}

test("active_conversation is isolated per LS scope", async () => {
  const stateDir = tmp();
  try {
    writeConversationBinding(stateDir, {
      conversationId: CONV_A,
      scopeKey: SCOPE_A,
      at: 100,
      projectRoot: "/work/a",
    });
    writeConversationBinding(stateDir, {
      conversationId: CONV_B,
      scopeKey: SCOPE_B,
      at: 101,
      projectRoot: "/work/b",
    });
    await Promise.all([
      Promise.resolve(
        writeConversationBinding(stateDir, {
          conversationId: CONV_A,
          scopeKey: SCOPE_A,
          at: 102,
        }),
      ),
      Promise.resolve(
        writeConversationBinding(stateDir, {
          conversationId: CONV_B,
          scopeKey: SCOPE_B,
          at: 103,
        }),
      ),
    ]);
    assert.equal(
      readConversationBinding(stateDir, { scopeKey: SCOPE_A })?.conversation_id,
      CONV_A,
    );
    assert.equal(
      readConversationBinding(stateDir, { scopeKey: SCOPE_B })?.conversation_id,
      CONV_B,
    );
    const raw = getKv(stateDir, "active_conversation") as Record<string, unknown>;
    assert.deepEqual(Object.keys(raw).sort(), ["by_project", "by_scope", "version"]);
    assert.equal(raw.version, 2);
    assert.equal("conversation_id" in raw, false);
    assert.equal("at" in raw, false);
    assert.equal("latest" in raw, false);
    assert.equal(fs.existsSync(path.join(stateDir, "active_conversation.json")), false);
  } finally {
    cleanup(stateDir);
  }
});

test("one scoped entry is never inherited by an unmatched window", () => {
  const stateDir = tmp();
  try {
    writeConversationBinding(stateDir, {
      conversationId: CONV_A,
      scopeKey: SCOPE_A,
      at: 100,
    });
    assert.equal(readConversationBinding(stateDir, { scopeKey: SCOPE_B }), null);
    assert.equal(readConversationBinding(stateDir, { scopeKey: "ls:unknown" }), null);
  } finally {
    cleanup(stateDir);
  }
});

test("unscoped flat bindings require positive ownership", () => {
  const stateDir = tmp();
  try {
    setKv(stateDir, "active_conversation", { conversation_id: CONV_A, at: 10 });
    assert.equal(readConversationBinding(stateDir, { scopeKey: SCOPE_A }), null);
    assert.equal(
      readConversationBinding(stateDir, {
        scopeKey: SCOPE_A,
        positiveOwner: (id) => id === CONV_A,
      })?.conversation_id,
      CONV_A,
    );
  } finally {
    cleanup(stateDir);
  }
});

test("a shared project root never selects a foreign scoped binding", () => {
  const stateDir = tmp();
  try {
    writeConversationBinding(stateDir, {
      conversationId: CONV_A,
      scopeKey: SCOPE_A,
      at: 100,
      projectRoot: "/work/shared",
    });
    assert.equal(
      readConversationBinding(stateDir, {
        scopeKey: SCOPE_B,
        projectRoot: "/work/shared",
      }),
      null,
    );
  } finally {
    cleanup(stateDir);
  }
});

test("host conversation id wins for the window it provably owns", () => {
  const stateDir = tmp();
  try {
    writeConversationBinding(stateDir, {
      conversationId: CONV_A,
      scopeKey: SCOPE_A,
      at: 100,
    });
    const manager = new JobManager(stateDir, {
      env: { ANTIGRAVITY_CONVERSATION_ID: CONV_A },
      readOnly: true,
    });
    assert.equal(manager.hostConversationId, CONV_A);
  } finally {
    cleanup(stateDir);
  }
});

test("resolveBindingScope keeps explicit LS identity and project", () => {
  const scope = resolveBindingScope({
    identity: { scopeKey: SCOPE_A, pid: 111, httpPort: 4100 },
    projectRoot: "/work/a",
  });
  assert.equal(scope.scopeKey, SCOPE_A);
  assert.equal(scope.pid, 111);
  assert.equal(scope.projectRoot, path.resolve("/work/a"));
});
