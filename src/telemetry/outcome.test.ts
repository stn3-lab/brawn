// Unit coverage for `src/telemetry/outcome.ts`: inferring a job outcome from a
// CLI log without trusting the executor's exit code.

import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { inferOutcomeFromLog } from "./outcome";
import { jsonl } from "../../tests/helpers/fakeCli";

function tmpDir(prefix = "brawn-util-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("inferOutcomeFromLog applies dsh semantic failure rules", () => {
  const dir = tmpDir();
  try {
    const log = path.join(dir, "stdout.log");
    fs.writeFileSync(
      log,
      `${jsonl(
        { type: "session", sessionId: "orphan" },
        { type: "final", reason: { kind: "error" }, text: "orphan failed" },
      )}\n`,
      "utf8",
    );
    assert.deepEqual(inferOutcomeFromLog(dir, "dsh"), { status: "failed", exitCode: 1 });
    assert.equal(
      fs.readFileSync(path.join(dir, "last_message.md"), "utf8"),
      "orphan failed",
    );

    fs.writeFileSync(
      log,
      `${jsonl(
        { type: "tool_result", callId: "c", status: "completed", result: "[exit code: 1]" },
        { type: "final", reason: { kind: "completed" }, text: "orphan ok" },
      )}\n`,
      "utf8",
    );
    fs.rmSync(path.join(dir, "last_message.md"), { force: true });
    assert.deepEqual(inferOutcomeFromLog(dir, "dsh"), { status: "completed", exitCode: 0 });
  } finally {
    cleanup(dir);
  }
});
