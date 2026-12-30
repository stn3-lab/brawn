import { beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { PLUGIN_ROOT } from "../../tests/helpers/pluginRoot";
import {
  evaluateHook,
  evaluateHookPayload,
  isPostToolUseHook,
  isPreToolUseHook,
  pathKey,
  syncPreToolUseBrain,
} from "../../src/guard/hook_guard";
import {
  isSessionOrchestrationActive,
  setSessionOrchestrationMode,
} from "../../src/shared/session_orchestration";
import { readBrainHookState, recordBrainIdle } from "../../src/cockpit/brain_state";
import {
  mergeConversationState,
  readConversationState,
} from "../../src/shared/conversation_state";
import { getKv, upsertJobMeta } from "../../src/shared/state_db";
import { dismissAttention } from "../../src/wake/attention";
import { readConversationBindingDocument } from "../../src/wake/conversation_binding";

/// <reference lib="dom" />
const PLUGIN_DIR = PLUGIN_ROOT;
const GUARD = path.join(PLUGIN_DIR, "dist", "hook-guard.mjs");
const PROJECT_ROOT = path.resolve("/srv/work/example-project");
const JOBS_LOG =
  path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "brawn", "jobs") +
  "/claude-101010-abcdef/stdout.log";
const ARTIFACT =
  "/home/tester/.gemini/antigravity/brain/" +
  "0f1e2d3c-aaaa-bbbb-cccc-ddddeeeeffff/scratch/fix.py";

beforeAll(() => {
  if (!fs.existsSync(GUARD)) {
    const result = spawnSync(process.execPath, [path.join(PLUGIN_DIR, "scripts", "build.mjs")], {
      cwd: PLUGIN_DIR,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  }
});

function payload(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  return {
    toolCall: { id: "toolu_01", name: tool, args },
    hookEventName: "PreToolUse",
  };
}

function cleanEnv(
  envOverrides?: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PLUGIN_DATA;
  delete env.BRAWN_STATE_DIR;
  delete env.AGY_DIRECT_EDIT_EMERGENCY;
  delete env.BRAWN_DIRECT_EDIT_EMERGENCY;
  delete env.BRAWN_STRICT_DELEGATE;
  delete env.BRAWN_NATIVE_CONFLICT_PROMPT;
  delete env.BRAWN_SESSION_ACTIVATION_MODE;
  if (envOverrides) {
    Object.assign(env, envOverrides);
  }
  return env;
}

function runCli(
  rawInput: string,
  envOverrides?: Record<string, string>,
): { status: number | null; output: Record<string, any>; stderr: string } {
  const proc = spawnSync(process.execPath, [GUARD], {
    input: rawInput,
    encoding: "utf8",
    timeout: 20000,
    env: cleanEnv(envOverrides),
  });
  let output: Record<string, any>;
  try {
    output = JSON.parse(proc.stdout || "{}");
  } catch {
    output = { _unparsable: proc.stdout };
  }
  return { status: proc.status, output, stderr: proc.stderr };
}

async function runPayload(
  value: Record<string, unknown>,
  envOverrides?: Record<string, string>,
): Promise<{ status: number | null; output: Record<string, any>; stderr: string }> {
  return {
    status: 0,
    output: await evaluateHookPayload(value, cleanEnv(envOverrides)),
    stderr: "",
  };
}

async function assertDenied(
  value: Record<string, unknown>,
  envOverrides?: Record<string, string>,
): Promise<Record<string, any>> {
  const result = await runPayload(value, envOverrides);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output.decision, "deny", JSON.stringify(result.output));
  assert.ok(result.output.reason, JSON.stringify(result.output));
  return result.output;
}

async function assertAllowed(
  value: Record<string, unknown>,
  envOverrides?: Record<string, string>,
): Promise<Record<string, any>> {
  const result = await runPayload(value, envOverrides);
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(result.output.decision, "deny", JSON.stringify(result.output));
  return result.output;
}

test("denies read_file of stdout log", async () => {
  const output = await assertDenied(payload("read_file", { Path: JOBS_LOG }));
  assert.ok(String(output.reason).includes("inspect_task"));
  assert.ok(String(output.reason).includes("side panel"));
  assert.ok(String(output.reason).includes("Brawn"));
});

test("denies view_file of stderr log camel case", async () => {
  await assertDenied(payload("view_file", { path: JOBS_LOG.replace("stdout.log", "stderr.log") }));
});

test("denies cat stdout log via run_command", async () => {
  const output = await assertDenied(payload("run_command", { CommandLine: `cat ${JOBS_LOG}` }));
  assert.ok(String(output.reason).includes("stdout.log"));
});

test("denies tail stderr log via run_command camel case", async () => {
  await assertDenied(
    payload("run_command", {
      commandLine: `tail -n 200 ${JOBS_LOG.replace("stdout.log", "stderr.log")}`,
    }),
  );
});

const ACTIVE_MODE = { BRAWN_SESSION_ACTIVATION_MODE: "always_on" };

test("standby opt-in default allows direct edits and native orchestrator surfaces", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-standby-"));
  const conv = "12121212-3434-4567-89ab-cdef01234567";
  const env = { BRAWN_STATE_DIR: stateDir };
  await assertAllowed(
    { ...payload("edit_file", { Path: path.join(PROJECT_ROOT, "server", "jobs.py") }), conversationId: conv },
    env,
  );
  await assertAllowedExact(
    { ...payload("swarm", { action: "add" }), conversationId: conv },
    env,
  );
  await assertAllowedExact(
    { ...payload("run_workflow", { prompt: "go" }), conversationId: conv },
    env,
  );
  await assertAllowedExact(
    { ...payload("invoke_subagent", { TypeName: "self" }), conversationId: conv },
    env,
  );
  // Once dispatch_task runs in this session, orchestration auto-activates for the session.
  await assertAllowed(
    { ...payload("dispatch_task", { cwd: PROJECT_ROOT, prompt: "do work" }), conversationId: conv },
    env,
  );
  await assertDenied(
    { ...payload("edit_file", { Path: path.join(PROJECT_ROOT, "server", "jobs.py") }), conversationId: conv },
    env,
  );
});

test("denies direct code and config edits when session orchestration is active", async () => {
  for (const value of [
    path.join(PROJECT_ROOT, "server", "jobs.py"),
    path.join(PROJECT_ROOT, "ui", "src", "flow.ts"),
    path.join(PROJECT_ROOT, "config", "app.json"),
  ]) {
    const output = await assertDenied(payload("edit_file", { Path: value }), ACTIVE_MODE);
    assert.ok(String(output.reason).includes("BRAWN_STRICT_DELEGATE=0"));
    assert.ok(String(output.reason).includes("BRAWN_DIRECT_EDIT_EMERGENCY=1"));
    assert.ok(String(output.reason).includes("dispatch_task"));
  }
  await assertDenied(
    payload("write_file", { path: path.join(PROJECT_ROOT, "ui", "src", "flow.ts") }),
    ACTIVE_MODE,
  );
  await assertDenied(
    payload("WriteToFile", { path: path.join(PROJECT_ROOT, "server", "waiter.py") }),
    ACTIVE_MODE,
  );
});

test("strict delegate opt-out allows direct edits", async () => {
  for (const value of ["0", "false", "off", "no", "FALSE", "Off"]) {
    await assertAllowed(
      payload("edit_file", { Path: path.join(PROJECT_ROOT, "server", "jobs.py") }),
      { BRAWN_STRICT_DELEGATE: value },
    );
  }
  await assertAllowed(
    payload("write_to_file", { path: path.join(PROJECT_ROOT, "ui", "src", "flow.ts") }),
    { BRAWN_STRICT_DELEGATE: "0" },
  );
});

test("allows artifact writes under brain", async () => {
  await assertAllowed(payload("write_file", { Path: ARTIFACT }));
  await assertAllowed(payload("edit_file", { path: ARTIFACT }));
  await assertAllowed(payload("write_file", { Path: ARTIFACT }), { BRAWN_STRICT_DELEGATE: "1" });
  await assertAllowed(payload("write_file", { Path: ARTIFACT }), { BRAWN_STRICT_DELEGATE: "0" });
});

test("allows antigravity cli brain artifacts", async () => {
  const artifact = ARTIFACT.replace("/antigravity/brain/", "/antigravity-cli/brain/");
  await assertAllowed(payload("write_to_file", { path: artifact }));
});

test("denies unlisted reader of stdout log", async () => {
  await assertDenied(payload("run_command", { CommandLine: "jq . jobs/x/stdout.log" }));
});

test("allows ordinary source read", async () => {
  await assertAllowed(payload("read_file", { Path: path.join(PROJECT_ROOT, "README.md") }));
});

test("edit emergency env bypasses strict edit guard", async () => {
  await assertAllowed(
    payload("edit_file", { Path: path.join(PROJECT_ROOT, "server", "jobs.py") }),
    { ...ACTIVE_MODE, BRAWN_DIRECT_EDIT_EMERGENCY: "1" },
  );
});

test("fails open on malformed json", async () => {
  const result = runCli("{this is not json");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.output, { decision: "allow" });
});

test("fails open on empty input", async () => {
  const result = runCli("");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.output, { decision: "allow" });
});

test("CLI parses stdin JSON and persists the PreToolUse allow contract", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-cli-stdin-"));
  try {
    const result = runCli(
      JSON.stringify(
        payload("read_file", { Path: path.join(PROJECT_ROOT, "README.md") }),
      ),
      { PLUGIN_DATA: stateDir },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.output, { decision: "allow" });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Raw log blocking and platform path handling
// ---------------------------------------------------------------------------

test("denies direct Windows backslash source edits outside the artifact brain", async () => {
  await assertDenied(
    payload("edit_file", { Path: "C:\\Users\\alice\\project\\src\\file.ts" }),
    ACTIVE_MODE,
  );
});

test("pathKey folds case only on case-insensitive platforms", async () => {
  const upper = "/tmp/Project/Brain/File.py";
  const lower = "/tmp/project/brain/file.py";
  assert.notEqual(pathKey(upper, "linux"), pathKey(lower, "linux"));
  assert.equal(pathKey(upper, "win32"), pathKey(lower, "win32"));
  assert.equal(pathKey(upper, "darwin"), pathKey(lower, "darwin"));
  assert.equal(pathKey("C:\\Users\\Alice\\Project", "win32"), "c:/users/alice/project");
  assert.equal(pathKey("C:\\Users\\Alice\\Project", "linux"), "C:/Users/Alice/Project");
});

test("allows Windows drive-letter brain artifacts with different casing", async () => {
  const brain = "C:\\Users\\Alice\\.gemini\\antigravity\\brain\\0f1e2d3c-aaaa-bbbb-cccc-ddddeeeeffff";
  await assertAllowed(
    payload("write_to_file", {
      Path: `${brain}\\scratch\\fix.py`.replace("C:\\Users\\Alice", "c:/Users/alice"),
      artifactDirectoryPath: brain,
    }),
  );
});

test("denies node script that reads a raw executor log", async () => {
  await assertDenied(payload("run_command", { CommandLine: "node tools/cat.js jobs/x/stderr.log" }));
});

// ---------------------------------------------------------------------------
// Schedule-polling guard and running-task inspection de-duplication
//
// A schedule wake-up replays the whole conversation, so using the built-in
// timer as a poll loop dominates Gemini quota usage in real sessions. The guard
// rejects polling-intent prompts only, and limits repeated inspection of a
// still-running task.
// ---------------------------------------------------------------------------

/**
 * A state dir with one running job.
 *
 * The schedule guard only fires while real work is in flight: with nothing
 * running there is nothing to poll, and blocking there would also kill genuine
 * reminders that merely mention a job.
 */
function stateWithRunningJob(): Record<string, string> {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-state-"));
  upsertJobMeta(stateDir, "claude-010423-064c21", {
    job_id: "claude-010423-064c21",
    status: "running",
  });
  return { PLUGIN_DATA: stateDir };
}

function lockPayload(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  return {
    toolCall: { id: "call_01", name: tool, args },
    hookEventName: "PreToolUse",
  };
}

function inspectCall(taskId: string): Record<string, unknown> {
  return lockPayload("call_mcp_tool", {
    ServerName: "brawn_brawn_bridge",
    ToolName: "inspect_task",
    Arguments: JSON.stringify({ task_id: taskId, log_tail_lines: 20 }),
  });
}

test("denies a schedule prompt that polls a running task", async () => {
  const env = stateWithRunningJob();
  const output = await assertDenied(
    payload("schedule", {
      DurationSeconds: "150",
      Prompt: "Check review job claude-010423-064c21 via inspect_task and publish.",
    }),
    env,
  );
  assert.ok(String(output.reason).includes("wake this conversation"));
});

test("denies schedule prompt that only names a job id", async () => {
  const env = stateWithRunningJob();
  await assertDenied(
    payload("schedule", {
      DurationSeconds: 90,
      Prompt: "Check completion of README animation integration & publish job claude-143132-43c75a",
    }),
    env,
  );
});

test("recognises dsh job ids in schedule and details guards", async () => {
  const env = stateWithRunningJob();
  const dshJobId = "dsh-143132-43c75a";
  await assertDenied(
    payload("schedule", {
      DurationSeconds: 90,
      Prompt: `Check completion of job ${dshJobId}`,
    }),
    env,
  );
  const stateDir = env.PLUGIN_DATA;
  writeJobMeta(stateDir, dshJobId, "running");
  await assertAllowed(inspectCall(dshJobId), {
    PLUGIN_DATA: stateDir,
  });
});

test("denies schedule prompt that polls or watches a job by plain wording", async () => {
  const env = stateWithRunningJob();
  for (const prompt of [
    "Poll the two v2 parallel worktree jobs",
    "Watch the export jobs and report back",
    "Check status of brawn job and continue the workflow.",
    "Once completed, merge the worktree and publish.",
    "Check app_get_dashboard_state for stat3-v2-visual-polish; once running==0, dispatch triage.",
  ]) {
    await assertDenied(payload("schedule", { DurationSeconds: 120, Prompt: prompt }), env);
  }
});

test("denies schedule prompt that calls inspect_task", async () => {
  const env = stateWithRunningJob();
  await assertDenied(
    payload("schedule", {
      DurationSeconds: 60,
      Prompt: "Check status of brawn job claude-013720-579cee via inspect_task.",
    }),
    env,
  );
});

test("allows schedule prompt for a genuine timed reminder", async () => {
  await assertAllowed(
    payload("schedule", {
      DurationSeconds: 3600,
      Prompt: "Remind me to drink water and stretch.",
    }),
  );
  await assertAllowed(
    payload("schedule", {
      DurationSeconds: 1800,
      Prompt: "Every Monday summarize my open pull requests.",
    }),
  );
});

test("schedule guard survives a differently shaped prompt field", async () => {
  const env = stateWithRunningJob();
  await assertDenied(
    lockPayload("Schedule", { durationSeconds: 90, prompt: "Poll claude-101010-abcdef via inspect_task" }),
    env,
  );
});

test("schedule polling is allowed when nothing is running", async () => {
  // No running jobs means the prompt cannot be a poll loop; genuine reminders
  // and cron reports that merely mention a job must still work.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-state-idle-"));
  await assertAllowed(
    payload("schedule", {
      DurationSeconds: 90,
      Prompt: "Check completion of job claude-143132-43c75a",
    }),
    { PLUGIN_DATA: stateDir },
  );
});

function latestScopedEntry(stateDir: string): Record<string, any> | null {
  const raw = readConversationBindingDocument(stateDir);
  if (!raw) return null;
  if (raw.by_scope && typeof raw.by_scope === "object") {
    let best: Record<string, any> | null = null;
    for (const value of Object.values(raw.by_scope)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Record<string, any>;
      if (typeof entry.conversation_id !== "string") continue;
      if (!best || Number(entry.at ?? 0) >= Number(best.at ?? 0)) {
        best = entry;
      }
    }
    if (best) return best;
  }
  if (raw.latest && typeof raw.latest.conversation_id === "string") {
    return raw.latest;
  }
  return null;
}

function readBinding(stateDir: string): string | null {
  const entry = latestScopedEntry(stateDir);
  return typeof entry?.conversation_id === "string" ? entry.conversation_id : null;
}

test("only Brawn MCP calls claim the completion wake-up target", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-bind-"));
  const env = { PLUGIN_DATA: stateDir };
  const dispatchCall = {
    ...lockPayload("call_mcp_tool", {
      ServerName: "brawn_brawn_bridge",
      ToolName: "dispatch_task",
      Arguments: JSON.stringify({ executor: "codex", prompt: "do work" }),
    }),
    conversationId: "22222222-2222-4222-8222-222222222222",
  };

  // An unrelated tool call from a different conversation must not bind.
  await assertAllowed(
    {
      ...payload("read_file", { Path: "/srv/work/example-project/notes.md" }),
      conversationId: "11111111-1111-4111-8111-111111111111",
    },
    env,
  );
  assert.equal(readBinding(stateDir), null);

  await assertAllowed(dispatchCall, env);
  assert.equal(readBinding(stateDir), "22222222-2222-4222-8222-222222222222");

  // A later unrelated call in another conversation must not steal the binding.
  await assertAllowed(
    {
      ...payload("read_file", { Path: "/srv/work/example-project/notes.md" }),
      conversationId: "33333333-3333-4333-8333-333333333333",
    },
    env,
  );
  assert.equal(readBinding(stateDir), "22222222-2222-4222-8222-222222222222");
});

function readStopState(stateDir: string, conversationId: string): Record<string, any> | null {
  const state = readConversationState(conversationId, stateDir);
  return Object.keys(state).length > 0 ? state : null;
}



function writeJobMeta(stateDir: string, jobId: string, status: string): void {
  upsertJobMeta(stateDir, jobId, { job_id: jobId, status });
}

test("repeated inspect_task on a running task is throttled", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-detail-"));
  const env = { PLUGIN_DATA: stateDir };
  const jobId = "codex-101010-aa11";
  writeJobMeta(stateDir, jobId, "running");

  await assertAllowed(inspectCall(jobId), env);
  const second = await assertDenied(inspectCall(jobId), env);
  assert.match(String(second.reason), /still running/);
});

test("inspect_task on a finished task is never throttled", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-detail-"));
  const env = { PLUGIN_DATA: stateDir };
  const jobId = "codex-101010-bb22";
  writeJobMeta(stateDir, jobId, "completed");

  await assertAllowed(inspectCall(jobId), env);
  await assertAllowed(inspectCall(jobId), env);
});

/**
 * AGY double-encodes MCP arguments: `ToolName` arrives as the JSON string
 * literal `"inspect_task"`. Comparing the raw text against a bare tool name
 * never matched, so the throttle silently did nothing in production.
 */
test("inspect_task throttle recognises a JSON-quoted ToolName", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-detail-"));
  const env = { PLUGIN_DATA: stateDir };
  const jobId = "codex-101010-cc33";
  writeJobMeta(stateDir, jobId, "running");
  const quoted = lockPayload("call_mcp_tool", {
    ServerName: '"brawn_brawn_bridge"',
    ToolName: '"inspect_task"',
    Arguments: JSON.stringify({ task_id: jobId, log_tail_lines: 20 }),
  });

  await assertAllowed(quoted, env);
  const denied = await assertDenied(quoted, env);
  assert.match(String(denied.reason), /still running/);
});

test("Stop hook records AGY's own fullyIdle verdict per conversation", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-stop-"));
  const env = { PLUGIN_DATA: stateDir };
  const conversationId = "44444444-4444-4444-8444-444444444444";

  await assertAllowed(
    {
      hookEventName: "Stop",
      conversationId,
      executionNum: 3,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    },
    env,
  );
  const idle = readStopState(stateDir, conversationId);
  assert.equal(idle?.fully_idle, true);
  assert.equal(idle?.term, "NO_TOOL_CALL");

  await assertAllowed(
    {
      hookEventName: "Stop",
      conversationId,
      executionNum: 4,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: false,
    },
    env,
  );
  assert.equal(readStopState(stateDir, conversationId)?.fully_idle, false);

  // A Stop hook never denies; it must only inform the notifier.
  assert.equal(readStopState(stateDir, "55555555-5555-4555-8555-555555555555"), null);
});

function readPanelSession(stateDir: string): Record<string, any> | null {
  const latest = latestScopedEntry(stateDir);
  if (!latest || typeof latest.conversation_id !== "string") return null;
  return {
    latest: {
      ...latest,
      source: "hook",
      cause: "user_prompt",
      updated_at: latest.at,
    },
  };
}

test("only a human PreInvocation refreshes the scoped binding; Stop/tool calls never do", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-panel-"));
  const env = { PLUGIN_DATA: stateDir };
  const bound = "66666666-6666-4666-8666-666666666666";
  const fresh = "77777777-7777-4777-8777-777777777777";

  // A real Brawn dispatch establishes the wake-routing binding.
  const dispatch = {
    ...lockPayload("call_mcp_tool", {
      ServerName: "brawn_brawn_bridge",
      ToolName: "dispatch_task",
      Arguments: JSON.stringify({ executor: "codex", prompt: "do work" }),
    }),
    conversationId: bound,
  };
  await assertAllowed(dispatch, env);
  assert.equal(readBinding(stateDir), bound);

  // Talking in a brand-new conversation without calling any Brawn tool
  // must move the panel tracker and leave the wake binding alone. The brain
  // artifact directory is not a workspace and must never become project_root.
  await assertAllowed(
    {
      hookEventName: "PreInvocation",
      conversationId: fresh,
      artifactDirectoryPath: "/home/tester/.gemini/antigravity/brain/new",
    },
    env,
  );
  const afterPre = readPanelSession(stateDir);
  assert.equal(afterPre?.latest?.conversation_id, fresh);
  assert.equal(afterPre?.latest?.source, "hook");
  assert.equal(
    afterPre?.latest?.project_root,
    null,
    "artifactDirectoryPath must never be recorded as project_root",
  );
  // A genuine human prompt refreshes this window's scoped binding too, so a
  // chat that only talks to MCP tools does not age past the wake TTL.
  assert.equal(readBinding(stateDir), fresh, "human PreInvocation refreshes the scoped binding");

  assert.equal(
    afterPre?.latest?.cause,
    "user_prompt",
    "only genuine human prompts carry the eligible cause",
  );

  // Stop is lifecycle-only: it must NOT write the human-prompt tracker.
  await assertAllowed({ hookEventName: "Stop", conversationId: fresh, fullyIdle: true }, env);
  assert.equal(readPanelSession(stateDir)?.latest?.conversation_id, fresh);
  assert.equal(readBinding(stateDir), fresh, "Stop leaves the human prompt's scope binding intact");
  const beforeStop = readPanelSession(stateDir)?.latest?.updated_at;
  await assertAllowed(
    { hookEventName: "Stop", conversationId: bound, fullyIdle: true },
    env,
  );
  assert.equal(
    readPanelSession(stateDir)?.latest?.conversation_id,
    fresh,
    "another session's Stop must not hijack the panel tracker",
  );
  assert.equal(readPanelSession(stateDir)?.latest?.updated_at, beforeStop);

  // A model tool call (even with an explicit conversation_id) is not human
  // activity: it must not overwrite the tracker either.
  await assertAllowed(
    {
      ...lockPayload("call_mcp_tool", {
        ServerName: "brawn_brawn_bridge",
        ToolName: "list_tasks",
        Arguments: JSON.stringify({ conversation_id: bound }),
      }),
      conversationId: fresh,
    },
    env,
  );
  assert.equal(readPanelSession(stateDir)?.latest?.conversation_id, fresh);
  assert.equal(readPanelSession(stateDir)?.latest?.source, "hook");
});

test("production PreInvocation records wake activity and a human turn clears it", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-preinvoke-"));
  const conversation = "99999999-9999-4999-8999-999999999999";
  try {
    const env = { PLUGIN_DATA: stateDir };

    // A completion wake reaches the real bundled entrypoint with the wake
    // header and must leave its short-lived marker.
    const wake = await runPayload(
      {
        hookEventName: "PreInvocation",
        conversationId: conversation,
        prompt: "[Brawn] job completed",
      },
      env,
    );
    assert.equal(wake.status, 0, wake.stderr);
    assert.deepEqual(wake.output, {});
    const afterWake = (getKv(stateDir, "wake_activity") as { entries?: Array<Record<string, any>> } | null) ?? { entries: [] };
    assert.ok(
      (afterWake.entries ?? []).some(
        (entry: Record<string, any>) => entry.conversation_id === conversation,
      ),
      "the production entrypoint must record wake activity",
    );

    // The next real human prompt in the same conversation clears the marker.
    const human = await runPayload(
      {
        hookEventName: "PreInvocation",
        conversationId: conversation,
        prompt: "continue with the next change",
      },
      env,
    );
    assert.equal(human.status, 0, human.stderr);
    assert.deepEqual(human.output, {});
    const afterHuman = (getKv(stateDir, "wake_activity") as { entries?: Array<Record<string, any>> } | null) ?? { entries: [] };
    assert.ok(
      !(afterHuman.entries ?? []).some(
        (entry: Record<string, any>) => entry.conversation_id === conversation,
      ),
      "a human turn must clear the same conversation's wake marker",
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("B4 project_root comes from workspace fields and exact values are preserved", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-panel-root-"));
  const env = { PLUGIN_DATA: stateDir };
  const conversation = "88888888-8888-4888-8888-888888888888";

  // A payload that carries both a real workspace and the artifact directory
  // must keep the workspace path exactly and ignore the brain store.
  await assertAllowed(
    {
      hookEventName: "PreInvocation",
      conversationId: conversation,
      workspaceRoot: PROJECT_ROOT,
      artifactDirectoryPath: `${ARTIFACT.slice(0, ARTIFACT.indexOf("/scratch/"))}`,
    },
    env,
  );
  assert.equal(readPanelSession(stateDir)?.latest?.project_root, PROJECT_ROOT);

  // `cwd` / `workingDirectory` are also valid workspace roots.
  await assertAllowed(
    {
      hookEventName: "PreInvocation",
      conversationId: conversation,
      cwd: PROJECT_ROOT,
      artifact_directory_path: `${ARTIFACT.slice(0, ARTIFACT.indexOf("/scratch/"))}`,
    },
    env,
  );
  assert.equal(readPanelSession(stateDir)?.latest?.project_root, PROJECT_ROOT);

  // Only a brain artifact directory: leave project_root null so downstream
  // job/transcript resolution can match the workspace cleanly.
  await assertAllowed(
    {
      hookEventName: "PreInvocation",
      conversationId: conversation,
      artifactDirectoryPath: path.join(PROJECT_ROOT, ".gemini", "antigravity", "brain", conversation),
    },
    env,
  );
  assert.equal(readPanelSession(stateDir)?.latest?.project_root, null);
});

/* ------------------------------------------------------------------ *
 * Native Orchestrator / swarm coexistence
 * ------------------------------------------------------------------ */

async function assertAsked(
  value: Record<string, unknown>,
  envOverrides?: Record<string, string>,
): Promise<Record<string, any>> {
  const result = await runPayload(value, envOverrides);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output.decision, "ask", JSON.stringify(result.output));
  assert.ok(result.output.reason, JSON.stringify(result.output));
  return result.output;
}

async function assertAllowedExact(
  value: Record<string, unknown>,
  envOverrides?: Record<string, string>,
): Promise<void> {
  const result = await runPayload(value, envOverrides);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output.decision, "allow", JSON.stringify(result.output));
}

test("native swarm write/control actions ask before running beside Brawn", async () => {
  for (const action of ["add", "title", "model", "kill", "restart", "ADD"]) {
    const asked = await assertAsked(payload("swarm", { action }), ACTIVE_MODE);
    assert.match(String(asked.reason), /automatically pause Brawn/i);
    assert.doesNotMatch(String(asked.reason), /left-sidebar Customizations/i);
  }
  // Missing action is ambiguous, so it asks rather than guessing.
  await assertAsked(payload("swarm", {}), ACTIVE_MODE);
  for (const action of ["status", "models", "STATUS", " Models "]) {
    await assertAllowedExact(payload("swarm", { action }), ACTIVE_MODE);
  }
});

test("native run_workflow always asks before running beside Brawn", async () => {
  const asked = await assertAsked(
    payload("run_workflow", { prompt: "implement the feature" }),
    ACTIVE_MODE,
  );
  assert.match(String(asked.reason), /Allow.*automatically pause Brawn/i);
  assert.match(String(asked.reason), /Reject.*keep Brawn active/i);
});

test("complementary native subagents coexist silently while research is denied when active", async () => {
  for (const typeName of ["self", "custom-worker", "", "coding"]) {
    const args = typeName === "" ? {} : { TypeName: typeName };
    const asked = await assertAsked(payload("invoke_subagent", args), ACTIVE_MODE);
    assert.match(String(asked.reason), /automatically pause Brawn/i);
  }
  const allowed: Array<[string, string]> = [
    ["TypeName", "browser"],
    ["type_name", " Image-Generator "],
  ];
  for (const [key, typeName] of allowed) {
    await assertAllowedExact(payload("invoke_subagent", { [key]: typeName }), ACTIVE_MODE);
  }
  for (const [key, typeName] of [
    ["TypeName", "research"],
    ["typeName", "RESEARCH"],
    ["type_name", " research "],
  ] as const) {
    const denied = await assertDenied(
      payload("invoke_subagent", { [key]: typeName }),
      ACTIVE_MODE,
    );
    assert.match(String(denied.reason), /dispatch_task/);
    assert.match(String(denied.reason), /research/i);
  }
  // In standby mode, native research subagents remain allowed.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-research-standby-"));
  try {
    await assertAllowedExact(
      {
        ...payload("invoke_subagent", { TypeName: "research" }),
        conversationId: "12121212-3434-4567-89ab-cdef01234568",
      },
      { BRAWN_STATE_DIR: stateDir },
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("PostToolUse auto-pauses active Brawn session on approved native orchestration and always returns {}", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-posttool-"));
  const convId = "91919191-2222-4333-8444-555555555555";
  const env = { PLUGIN_DATA: stateDir };
  try {
    const postPayload = (
      tool: string,
      args: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      hookEventName: "PostToolUse",
      conversationId: convId,
      toolCall: { id: "toolu_post", name: tool, args },
      ...extra,
    });

    // PostToolUse must never be misclassified as PreToolUse.
    const swarmAdd = postPayload("swarm", { action: "add" });
    assert.equal(isPostToolUseHook(swarmAdd), true);
    assert.equal(isPreToolUseHook(swarmAdd), false);

    // Readonly swarm and complementary subagents do NOT pause an active session.
    setSessionOrchestrationMode(convId, stateDir, true);
    assert.deepEqual(
      await evaluateHookPayload(postPayload("swarm", { action: "status" }), env),
      {},
    );
    assert.deepEqual(
      await evaluateHookPayload(postPayload("invoke_subagent", { TypeName: "browser" }), env),
      {},
    );
    assert.deepEqual(
      await evaluateHookPayload(
        postPayload("invoke_subagent", { TypeName: "image-generator" }),
        env,
      ),
      {},
    );
    assert.equal(isSessionOrchestrationActive(convId, stateDir, env), true);

    // A PostToolUse carrying payload.error must NOT pause Brawn.
    assert.deepEqual(
      await evaluateHookPayload(
        postPayload("run_workflow", { prompt: "go" }, { error: "user rejected" }),
        env,
      ),
      {},
    );
    assert.equal(isSessionOrchestrationActive(convId, stateDir, env), true);

    // Approved swarm(add), run_workflow, and non-complementary invoke_subagent pause Brawn and return {}.
    for (const sample of [
      postPayload("swarm", { action: "add" }),
      postPayload("run_workflow", { prompt: "go" }),
      postPayload("invoke_subagent", { TypeName: "self" }),
    ]) {
      setSessionOrchestrationMode(convId, stateDir, true);
      assert.equal(isSessionOrchestrationActive(convId, stateDir, env), true);
      const out = await evaluateHookPayload(sample, env);
      assert.deepEqual(out, {});
      assert.equal(isSessionOrchestrationActive(convId, stateDir, env), false);
    }

    // Synchronous evaluateHook also returns {} (never { decision: "allow" }).
    setSessionOrchestrationMode(convId, stateDir, true);
    assert.deepEqual(evaluateHook(postPayload("run_workflow", {}), env), {});
    assert.equal(isSessionOrchestrationActive(convId, stateDir, env), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("PostToolUse CLI pushes session-mode pause to Daemon and emits {}", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-posttool-cli-"));
  const convId = "92929292-2222-4333-8444-555555555555";
  const requests: Array<{ url: string; auth: string; body: Record<string, any> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      requests.push({
        url: req.url ?? "",
        auth: String(req.headers.authorization ?? ""),
        body: raw ? JSON.parse(raw) : {},
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    fs.writeFileSync(
      path.join(stateDir, "daemon.json"),
      JSON.stringify({
        pid: process.pid,
        port,
        token: "post-token",
        mode: "sidecar",
        version: "0.2.3-beta",
        started_at: new Date().toISOString(),
        host_adapter: "agy",
      }),
    );
    setSessionOrchestrationMode(convId, stateDir, true);

    const run = await runHookAsync(
      JSON.stringify({
        hookEventName: "PostToolUse",
        conversationId: convId,
        toolCall: { id: "toolu_1", name: "swarm", args: { action: "add" } },
      }),
      { PLUGIN_DATA: stateDir },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.output, {});
    assert.equal(isSessionOrchestrationActive(convId, stateDir, {}), false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/actions/session-mode");
    assert.equal(requests[0].auth, "Bearer post-token");
    assert.deepEqual(requests[0].body, {
      conversation_id: convId,
      enabled: false,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("BRAWN_NATIVE_CONFLICT_PROMPT falsy values bypass the conflict prompt", async () => {
  for (const value of ["0", "false", "off", "no", "FALSE"]) {
    const env = { ...ACTIVE_MODE, BRAWN_NATIVE_CONFLICT_PROMPT: value };
    await assertAllowedExact(payload("swarm", { action: "add" }), env);
    await assertAllowedExact(payload("run_workflow", {}), env);
    await assertAllowedExact(payload("invoke_subagent", { TypeName: "self" }), env);
  }
  await assertAsked(payload("swarm", { action: "add" }), {
    ...ACTIVE_MODE,
    BRAWN_NATIVE_CONFLICT_PROMPT: "1",
  });
});

test("workspace enum values never become project_root", async () => {
  for (const workspace of ["share", "branch", "inherit"]) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-workspace-enum-"));
    const conversation = "cccccccc-3333-4333-8333-333333333333";
    await assertAllowed(
      {
        hookEventName: "PreInvocation",
        conversationId: conversation,
        workspace,
      },
      { PLUGIN_DATA: stateDir },
    );
    assert.equal(
      readPanelSession(stateDir)?.latest?.project_root,
      null,
      `workspace "${workspace}" must never be recorded as project_root`,
    );

    // A real absolute workspace alongside the enum still wins.
    await assertAllowed(
      {
        hookEventName: "PreInvocation",
        conversationId: conversation,
        workspace,
        cwd: PROJECT_ROOT,
      },
      { PLUGIN_DATA: stateDir },
    );
    assert.equal(readPanelSession(stateDir)?.latest?.project_root, PROJECT_ROOT);
  }
});

test("tilde workspace roots become absolute project roots", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-workspace-tilde-"));
  const conversation = "abababab-9999-4999-8999-999999999999";
  await assertAllowed(
    {
      hookEventName: "PreInvocation",
      conversationId: conversation,
      workspaceRoot: "~/proj",
    },
    { PLUGIN_DATA: stateDir },
  );
  assert.equal(
    readPanelSession(stateDir)?.latest?.project_root,
    path.join(os.homedir(), "proj"),
  );
  for (const workspace of ["share", "branch", "inherit"]) {
    await assertAllowed(
      { hookEventName: "PreInvocation", conversationId: conversation, workspace },
      { PLUGIN_DATA: stateDir },
    );
    assert.equal(
      readPanelSession(stateDir)?.latest?.project_root,
      null,
      `workspace "${workspace}" must never be recorded as project_root`,
    );
  }
});

test("daemon schedules are exempt even while a Brawn job runs", async () => {
  const env = stateWithRunningJob();
  const prompt = "Poll job claude-010423-064c21 via inspect_task every 30s";
  for (const key of ["IsDaemon", "isDaemon", "is_daemon"]) {
    for (const value of [true, 1, "true", "TRUE", "1"]) {
      const result = await runPayload(
        payload("schedule", { DurationSeconds: 30, Prompt: prompt, [key]: value }),
        env,
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.output.decision, "allow", JSON.stringify(result.output));
    }
    for (const value of [false, 0, "false", "0", "no"]) {
      await assertDenied(
        payload("schedule", { DurationSeconds: 30, Prompt: prompt, [key]: value }),
        env,
      );
    }
  }
  // A literal "false" on one alias must never mask a real flag on another.
  for (const args of [
    { IsDaemon: "false", isDaemon: true },
    { IsDaemon: false, is_daemon: 1 },
    { isDaemon: "0", is_daemon: "TRUE" },
  ]) {
    await assertAllowedExact(payload("schedule", { DurationSeconds: 30, Prompt: prompt, ...args }), env);
  }
  // The same poller prompt without any daemon flag is still rejected.
  await assertDenied(payload("schedule", { DurationSeconds: 30, Prompt: prompt }), env);
});

test("native board tools own focus for exactly their conversation", async () => {
  const boardId = "dddddddd-4444-4444-8444-444444444444";
  const otherId = "eeeeeeee-5555-4555-8555-555555555555";
  const freshId = "ffffffff-6666-4666-8666-666666666666";
  for (const tool of ["read_board", "swarm_wait", "post_board"]) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-native-board-"));
    const env = { PLUGIN_DATA: stateDir };

    // Another conversation currently owns the panel/wake focus.
    await assertAllowed(
      { hookEventName: "PreInvocation", conversationId: otherId, prompt: "hello" },
      env,
    );
    assert.equal(readBinding(stateDir), otherId);

    const board = await runPayload({ ...payload(tool, {}), conversationId: boardId }, env);
    assert.equal(board.status, 0, board.stderr);
    assert.equal(board.output.decision, "allow", JSON.stringify(board.output));
    assert.equal(readStopState(stateDir, boardId)?.native_board, true);

    // A later Stop write must merge, not erase, the persistent board flag.
    await assertAllowed(
      { hookEventName: "Stop", conversationId: boardId, fullyIdle: true },
      env,
    );
    assert.equal(readStopState(stateDir, boardId)?.native_board, true);
    assert.equal(readStopState(stateDir, boardId)?.fully_idle, true);

    // The exact same conversation must not move the focus on later prompts.
    await assertAllowed(
      { hookEventName: "PreInvocation", conversationId: boardId, prompt: "continue" },
      env,
    );
    assert.equal(readBinding(stateDir), otherId, `${tool} must protect the board focus`);

    // A conversation without the flag still claims focus normally.
    await assertAllowed(
      { hookEventName: "PreInvocation", conversationId: freshId, prompt: "new chat" },
      env,
    );
    assert.equal(readBinding(stateDir), freshId);
  }
});

test("normal conversation turn-1 strict delegation remains intact when active", async () => {
  const result = await runPayload(
    {
      ...payload("write_file", { Path: path.join(PROJECT_ROOT, "src", "flow.ts") }),
      conversationId: "abababab-7777-4777-8777-777777777777",
    },
    ACTIVE_MODE,
  );
  assert.equal(result.output.decision, "deny", JSON.stringify(result.output));
  assert.match(String(result.output.reason), /dispatch_task/);
});

test("host-neutral tool aliases stay guarded", async () => {
  await assertDenied(payload("read", { Path: JOBS_LOG }));
  await assertDenied(payload("view", { path: JOBS_LOG }));
  for (const tool of ["bash", "run_shell_command", "execute_command"]) {
    await assertDenied(payload(tool, { command: `cat ${JOBS_LOG}` }));
  }
  for (const tool of ["write", "edit"]) {
    await assertDenied(
      payload(tool, { path: path.join(PROJECT_ROOT, "src", "flow.ts") }),
      ACTIVE_MODE,
    );
  }
});

/* ------------------------------------------------------------------ *
 * Authoritative PreToolUse conversation_id injection
 * ------------------------------------------------------------------ */

const AUTHORITATIVE_CONVERSATION = "aaaaaaaa-1111-4111-8111-111111111111";
const FOREIGN_CONVERSATION = "bbbbbbbb-2222-4222-8222-222222222222";

function brawnWrapper(
  toolName: string,
  args: Record<string, unknown>,
  conversationId: string,
  serverName = "brawn_brawn_bridge",
): Record<string, unknown> {
  return {
    ...lockPayload("call_mcp_tool", {
      ServerName: serverName,
      ToolName: toolName,
      Arguments: args,
    }),
    conversationId,
  };
}

test("PreToolUse injects authoritative conversation_id into a wrapped dispatch", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-overwrite-"));
  const env = { PLUGIN_DATA: stateDir };
  const output = await assertAllowed(
    brawnWrapper(
      "dispatch_task",
      { executor: "codex", prompt: "do work", cwd: "/srv/work/example-project" },
      AUTHORITATIVE_CONVERSATION,
    ),
    env,
  );
  assert.equal(output.decision, "allow");
  assert.deepEqual(output.overwrite, {
    Arguments: {
      executor: "codex",
      prompt: "do work",
      cwd: "/srv/work/example-project",
      conversation_id: AUTHORITATIVE_CONVERSATION,
    },
  });
});

test("PreToolUse overwrites a mismatched conversation_id on dispatch, resume, and list", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-overwrite-"));
  const env = { PLUGIN_DATA: stateDir };
  for (const toolName of ["dispatch_task", "resume_task", "list_tasks"]) {
    const output = await assertAllowed(
      brawnWrapper(
        toolName,
        { conversation_id: FOREIGN_CONVERSATION, prompt: "continue", task_id: "job-1" },
        AUTHORITATIVE_CONVERSATION,
      ),
      env,
    );
    assert.equal(output.decision, "allow", toolName);
    assert.equal(
      output.overwrite?.Arguments?.conversation_id,
      AUTHORITATIVE_CONVERSATION,
      toolName,
    );
    assert.equal(output.overwrite.Arguments.prompt, "continue", toolName);
    assert.equal(output.overwrite.Arguments.task_id, "job-1", toolName);
  }
});

test("PreToolUse emits a plain allow when conversation_id already matches", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-overwrite-"));
  const env = { PLUGIN_DATA: stateDir };
  const output = await assertAllowed(
    brawnWrapper(
      "dispatch_task",
      { conversation_id: AUTHORITATIVE_CONVERSATION, prompt: "do work" },
      AUTHORITATIVE_CONVERSATION,
    ),
    env,
  );
  assert.deepEqual(output, { decision: "allow" });
});

test("PreToolUse injects a top-level conversation_id for a direct MCP dispatch", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-overwrite-"));
  const env = { PLUGIN_DATA: stateDir };
  const output = await assertAllowed(
    {
      ...payload("mcp__brawn_brawn_bridge__dispatch_task", {
        executor: "codex",
        prompt: "direct call",
      }),
      conversationId: AUTHORITATIVE_CONVERSATION,
    },
    env,
  );
  assert.equal(output.decision, "allow");
  assert.deepEqual(output.overwrite, {
    conversation_id: AUTHORITATIVE_CONVERSATION,
  });
});

test("list_tasks never overwrites the conversation binding", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-overwrite-"));
  const env = { PLUGIN_DATA: stateDir };
  await assertAllowed(
    brawnWrapper("dispatch_task", { prompt: "do work" }, AUTHORITATIVE_CONVERSATION),
    env,
  );
  assert.equal(readBinding(stateDir), AUTHORITATIVE_CONVERSATION);

  const output = await assertAllowed(
    brawnWrapper(
      "list_tasks",
      { conversation_id: FOREIGN_CONVERSATION },
      FOREIGN_CONVERSATION,
    ),
    env,
  );
  assert.deepEqual(output, { decision: "allow" });
  assert.equal(
    readBinding(stateDir),
    AUTHORITATIVE_CONVERSATION,
    "a read-only task list must not move the wake-routing binding",
  );
});

test("PreToolUse preserves string-encoded call_mcp_tool Arguments", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-overwrite-"));
  const env = { PLUGIN_DATA: stateDir };
  const output = await assertAllowed(
    {
      ...lockPayload("call_mcp_tool", {
        ServerName: "brawn_brawn_bridge",
        ToolName: "dispatch_task",
        Arguments: JSON.stringify({
          executor: "codex",
          prompt: "string wire",
          cwd: "/srv/work/example-project",
        }),
      }),
      conversationId: AUTHORITATIVE_CONVERSATION,
    },
    env,
  );
  assert.equal(output.decision, "allow");
  assert.equal(typeof output.overwrite?.Arguments, "string");
  assert.deepEqual(JSON.parse(output.overwrite.Arguments), {
    executor: "codex",
    prompt: "string wire",
    cwd: "/srv/work/example-project",
    conversation_id: AUTHORITATIVE_CONVERSATION,
  });
});

test("PreToolUse leaves malformed string Arguments untouched", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-overwrite-"));
  const env = { PLUGIN_DATA: stateDir };
  const output = await assertAllowed(
    {
      ...lockPayload("call_mcp_tool", {
        ServerName: "brawn_brawn_bridge",
        ToolName: "dispatch_task",
        Arguments: "{not json",
      }),
      conversationId: AUTHORITATIVE_CONVERSATION,
    },
    env,
  );
  assert.deepEqual(output, { decision: "allow" });
});

test("list_tasks gets conversation_id without moving wake routing", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-overwrite-"));
  const env = { PLUGIN_DATA: stateDir };
  await assertAllowed(
    brawnWrapper("dispatch_task", { prompt: "wake owner" }, AUTHORITATIVE_CONVERSATION),
    env,
  );
  assert.equal(readBinding(stateDir), AUTHORITATIVE_CONVERSATION);

  const output = await assertAllowed(
    brawnWrapper(
      "list_tasks",
      { project_root: "/srv/work/example-project" },
      FOREIGN_CONVERSATION,
    ),
    env,
  );
  assert.equal(output.decision, "allow");
  assert.equal(
    output.overwrite?.Arguments?.conversation_id,
    FOREIGN_CONVERSATION,
  );
  assert.equal(
    readBinding(stateDir),
    AUTHORITATIVE_CONVERSATION,
    "listing tasks must not move the wake-routing binding",
  );
});

test("resume_task without conversation_id is bound to the calling conversation", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-overwrite-"));
  const env = { PLUGIN_DATA: stateDir };
  const output = await assertAllowed(
    brawnWrapper(
      "resume_task",
      { task_id: "claude-010203-abcdef", prompt: "continue" },
      AUTHORITATIVE_CONVERSATION,
    ),
    env,
  );
  assert.equal(output.overwrite?.Arguments?.conversation_id, AUTHORITATIVE_CONVERSATION);
  assert.equal(output.overwrite.Arguments.task_id, "claude-010203-abcdef");
  assert.equal(output.overwrite.Arguments.prompt, "continue");
});

/* ------------------------------------------------------------------ *
 * Lifecycle hooks push to the Daemon and fail open when it is absent
 * ------------------------------------------------------------------ */

interface HookRun {
  status: number | null;
  output: Record<string, any>;
  stderr: string;
}

function runHookAsync(
  rawInput: string,
  envOverrides: Record<string, string>,
): Promise<HookRun> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...envOverrides };
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [GUARD],
      { encoding: "utf8", timeout: 20_000, env },
      (error, stdout, stderr) => {
        let output: Record<string, any>;
        try {
          output = JSON.parse(stdout || "{}");
        } catch {
          output = { _unparsable: stdout };
        }
        resolve({ status: error ? (error.code as number) ?? null : 0, output, stderr });
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(rawInput);
  });
}

async function withHookDaemon<T>(
  stateDir: string,
  fn: (requests: Array<{ auth: string; body: Record<string, any> }>) => Promise<T>,
): Promise<T> {
  const requests: Array<{ auth: string; body: Record<string, any> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      requests.push({
        auth: String(req.headers.authorization ?? ""),
        body: raw ? JSON.parse(raw) : {},
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  fs.writeFileSync(
    path.join(stateDir, "daemon.json"),
    JSON.stringify({
      pid: process.pid,
      port,
      token: "hook-token",
      mode: "standalone",
      version: "0.2.0-beta",
      started_at: new Date().toISOString(),
      host_adapter: "generic",
    }),
  );
  try {
    return await fn(requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("Stop and PreInvocation push bounded events to the Daemon", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-hook-push-"));
  const conversationId = "cccccccc-3333-4333-8333-333333333333";
  try {
    await withHookDaemon(stateDir, async (requests) => {
      const stop = await runHookAsync(
        JSON.stringify({
          hookEventName: "Stop",
          conversationId,
          fullyIdle: true,
          terminationReason: "NO_TOOL_CALL",
        }),
        { PLUGIN_DATA: stateDir },
      );
      assert.equal(stop.status, 0, stop.stderr);
      assert.deepEqual(stop.output, {});

      const pre = await runHookAsync(
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId,
          prompt: "continue the implementation",
        }),
        { PLUGIN_DATA: stateDir },
      );
      assert.equal(pre.status, 0, pre.stderr);
      assert.deepEqual(pre.output, {});

      const session = await runHookAsync(
        JSON.stringify({ hookEventName: "SessionStart", conversationId }),
        { PLUGIN_DATA: stateDir },
      );
      assert.equal(session.status, 0, session.stderr);
      assert.deepEqual(session.output, {});

      assert.equal(requests.length, 3);
      assert.equal(requests[0].auth, "Bearer hook-token");
      assert.equal(requests[0].body.event, "stop");
      assert.equal(requests[0].body.conversationId, conversationId);
      assert.equal(requests[1].body.event, "pre_invocation");
      assert.equal(requests[1].body.conversationId, conversationId);
      assert.equal(requests[2].body.event, "session_start");
      assert.equal(requests[2].body.conversationId, conversationId);
    });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("lifecycle hooks fall back silently when the Daemon is offline", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-hook-offline-"));
  const conversationId = "dddddddd-4444-4444-8444-444444444444";
  // Accept the connection but never respond: only the 400ms abort budget can
  // end this hook, so a regression to a longer timeout is visible here.
  const hanging = http.createServer(() => undefined);
  await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
  const address = hanging.address();
  const port = typeof address === "object" && address ? address.port : 1;
  try {
    fs.writeFileSync(
      path.join(stateDir, "daemon.json"),
      JSON.stringify({
        pid: process.pid,
        port,
        token: "offline-token",
        mode: "standalone",
        version: "0.2.0-beta",
        started_at: new Date().toISOString(),
        host_adapter: "generic",
      }),
    );
    const started = Date.now();
    const result = await runHookAsync(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId,
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
      }),
      { PLUGIN_DATA: stateDir },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.output, {});
    assert.ok(
      Date.now() - started < (process.platform === "win32" ? 4_000 : 1_500),
      "offline hook must respect the 400ms push ceiling",
    );
    const idle = readConversationState(conversationId, stateDir);
    assert.equal(idle.fully_idle, true);
  } finally {
    hanging.closeAllConnections();
    await new Promise<void>((resolve) => hanging.close(() => resolve()));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * Colon-prefixed MCP tool names
 * ------------------------------------------------------------------ */

test("colon-prefixed direct tools receive the authoritative conversation_id", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-colon-"));
  const env = { PLUGIN_DATA: stateDir };
  try {
    for (const [tool, args] of [
      ["brawn_brawn_bridge:dispatch_task", { prompt: "work" }],
      ["brawn_brawn_bridge:resume_task", { task_id: "job-1", prompt: "more" }],
      ["brawn_brawn_bridge:list_tasks", { batch_id: "batch-1" }],
    ] as const) {
      const output = await assertAllowed(
        {
          ...payload(tool, args),
          conversationId: AUTHORITATIVE_CONVERSATION,
        },
        env,
      );
      assert.equal(output.overwrite?.conversation_id, AUTHORITATIVE_CONVERSATION, tool);
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("colon-prefixed wrapper tools inject conversation_id too", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-colon-wrap-"));
  const env = { PLUGIN_DATA: stateDir };
  try {
    const output = await assertAllowed(
      brawnWrapper(
        "brawn_brawn_bridge:dispatch_task",
        { prompt: "work", task_id: "job-1" },
        AUTHORITATIVE_CONVERSATION,
      ),
      env,
    );
    assert.equal(
      output.overwrite?.Arguments?.conversation_id,
      AUTHORITATIVE_CONVERSATION,
    );
    assert.equal(output.overwrite.Arguments.task_id, "job-1");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("inspect_task repeat guard works for mcp__ and colon tool forms", async () => {
  for (const [prefix, jobId] of [
    ["mcp__brawn_brawn_bridge__", "codex-101010-dd44"],
    ["brawn_brawn_bridge:", "codex-101010-ee55"],
  ] as const) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-colon-inspect-"));
    const env = {
      PLUGIN_DATA: stateDir,
    };
    try {
      writeJobMeta(stateDir, jobId, "running");
      const call = () => payload(`${prefix}inspect_task`, { task_id: jobId });
      await assertAllowed(call(), env);
      const denied = await assertDenied(call(), env);
      assert.match(String(denied.reason), /still running/);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

/* ------------------------------------------------------------------ *
 * apply_patch strict delegation
 * ------------------------------------------------------------------ */

function applyPatchCall(text: string): Record<string, unknown> {
  return payload("apply_patch", { patch: text });
}

test("denies apply_patch that targets workspace source files", async () => {
  const output = await assertDenied(
    applyPatchCall(
      "*** Begin Patch\n" +
        `*** Update File: ${path.join(PROJECT_ROOT, "src", "app.ts")}\n` +
        "@@\n-old\n+new\n" +
        "*** End Patch",
    ),
    ACTIVE_MODE,
  );
  assert.match(String(output.reason), /strict delegation|dispatch_task/i);
});

test("allows apply_patch that only targets brain artifacts", async () => {
  await assertAllowed(
    applyPatchCall(
      "*** Begin Patch\n" +
        `*** Add File: ${ARTIFACT}\n` +
        "+artifact\n" +
        "*** End Patch",
    ),
    ACTIVE_MODE,
  );
});

test("denies apply_patch when no file path can be parsed", async () => {
  const output = await assertDenied(applyPatchCall("*** Begin Patch\n*** End Patch"), ACTIVE_MODE);
  assert.match(String(output.reason), /could not determine/i);
});

test("denies .. traversal that lexically mentions the brain root", async () => {
  const traversal =
    "/tmp/.gemini/antigravity/brain/../../../../project/src/app.ts";
  await assertDenied(payload("write_to_file", { Path: traversal }), ACTIVE_MODE);
  await assertDenied(
    applyPatchCall(
      "*** Begin Patch\n" +
        `*** Update File: ${traversal}\n` +
        "@@\n-old\n+new\n" +
        "*** End Patch",
    ),
    ACTIVE_MODE,
  );
});

test("denies apply_patch with a benign path field but no patch headers", async () => {
  const output = await assertDenied(
    payload("apply_patch", {
      Path: path.join(PROJECT_ROOT, "README.md"),
      patch: "this body has no authoritative *** file headers",
    }),
    ACTIVE_MODE,
  );
  assert.match(String(output.reason), /could not determine/i);
});

test("PreInvocation pushes hook event to Daemon BEFORE emitting stdout", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-push-order-"));
  const timeline: string[] = [];
  const received: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      timeline.push("daemon_post");
      received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      // Delay response slightly to prove stdout waits for the bounded push.
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      }, 40);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  fs.writeFileSync(
    path.join(stateDir, "daemon.json"),
    JSON.stringify({
      pid: process.pid,
      port: address.port,
      token: "test-token",
      mode: "standalone",
      version: "0.0.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    }),
  );

  try {
    const convId = "11111111-2222-4333-8444-555555555555";
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [GUARD],
        { env: { ...process.env, PLUGIN_DATA: stateDir } },
        (error) => {
          if (error) reject(error);
          else resolve();
        },
      );
      child.stdout?.on("data", (chunk) => {
        if (String(chunk).trim()) timeline.push("stdout");
      });
      child.stdin?.end(
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: convId,
        }),
      );
    });
    assert.deepEqual(timeline, ["daemon_post", "stdout"]);
    assert.equal(received.length, 1);
    assert.equal(received[0].event, "pre_invocation");
    assert.equal(received[0].conversationId, convId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("PreToolUse throttle-records brain running (2s) and pushes tool_use on transition or >5s", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-pretool-brain-"));
  const env = { PLUGIN_DATA: stateDir };
  const convId = "22222222-3333-4444-8555-666666666666";
  const toolPayload = {
    ...payload("read_file", { Path: "/tmp/demo.txt" }),
    conversationId: convId,
  };

  try {
    recordBrainIdle(stateDir, convId, 1000);
    // Transition idle -> running: writes and requests push.
    const first = syncPreToolUseBrain(toolPayload, env, 1001);
    assert.deepEqual(first, { wrote: true, shouldPush: true });
    assert.equal(readBrainHookState(stateDir, convId)?.status, "running");
    assert.equal(readBrainHookState(stateDir, convId)?.updated_at, 1001);

    // Within 2s: skips disk write and skips push.
    const second = syncPreToolUseBrain(toolPayload, env, 1002);
    assert.deepEqual(second, { wrote: false, shouldPush: false });
    assert.equal(readBrainHookState(stateDir, convId)?.updated_at, 1001);

    // Between 2s and 5s: refreshes disk stamp, does not push.
    const third = syncPreToolUseBrain(toolPayload, env, 1004);
    assert.deepEqual(third, { wrote: true, shouldPush: false });
    assert.equal(readBrainHookState(stateDir, convId)?.updated_at, 1004);

    // >5s after previous running stamp: refreshes disk and pushes tool_use.
    const fourth = syncPreToolUseBrain(toolPayload, env, 1010);
    assert.deepEqual(fourth, { wrote: true, shouldPush: true });
    assert.equal(readBrainHookState(stateDir, convId)?.updated_at, 1010);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("/brawn hook on 0 usable agents keeps session inactive and surfaces clear guidance", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-zero-agents-hook-"));
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-empty-path-"));
  const convId = "33333333-4444-4555-8666-777777777777";
  const env = {
    PLUGIN_DATA: stateDir,
    PATH: emptyDir,
    HOME: emptyDir,
    USERPROFILE: emptyDir,
    BRAWN_DISABLE_PATH_FALLBACKS: "1",
    BRAWN_DSH_BIN: "",
    DSH_BIN: "",
    BRAWN_AGY_BIN: "",
  };
  try {
    // First /brawn invocation with 0 installed local agents:
    // stays safely inactive (no deadlock) and injects clear guidance.
    const first = await runPayload(
      {
        hookEventName: "PreInvocation",
        conversationId: convId,
        prompt: "/brawn fix the build",
      },
      env,
    );
    assert.equal(first.status, 0, first.stderr);
    const firstText = String(first.output?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.match(firstText, /0 local agents/i);
    assert.match(firstText, /dispatch_task/);
    assert.match(firstText, /Re-check/i);

    // Direct code edit must remain allowed because orchestration stayed inactive.
    await assertAllowed(
      {
        ...payload("edit_file", { Path: path.join(PROJECT_ROOT, "src", "app.ts") }),
        conversationId: convId,
      },
      env,
    );

    // A repeat /brawn invocation after first-run onboarding was already stamped
    // still keeps orchestration inactive and repeats the guidance cleanly.
    const second = await runPayload(
      {
        hookEventName: "PreInvocation",
        conversationId: convId,
        prompt: "/brawn try again",
      },
      env,
    );
    assert.equal(second.status, 0, second.stderr);
    const secondText = String(second.output?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.match(secondText, /0 local agents/i);
    assert.match(secondText, /Re-check/i);
    await assertAllowed(
      {
        ...payload("edit_file", { Path: path.join(PROJECT_ROOT, "src", "app.ts") }),
        conversationId: convId,
      },
      env,
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("PreInvocation active brief exposes depends_on? and assignment_reason? in dispatch_task signature", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-preinvoke-brief-"));
  const convId = "44444444-5555-4666-8777-888888888888";
  try {
    setSessionOrchestrationMode(convId, stateDir, true);
    const result = await runPayload(
      {
        hookEventName: "PreInvocation",
        conversationId: convId,
        prompt: "implement the change",
      },
      { PLUGIN_DATA: stateDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const brief = String(result.output?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
    assert.match(brief, /dispatch_task\(\{[^}]*\bdepends_on\?[^}]*\}\)/);
    assert.match(brief, /dispatch_task\(\{[^}]*\bassignment_reason\?[^}]*\}\)/);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("PreInvocation deduplicated unresolved-failure reminder: reminds once, skips duplicates and 失败闭环 wakes, re-reminds after clear", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-preinvoke-unresolved-"));
  const convId = "55555555-6666-4777-8888-999999999999";
  const otherConv = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  const env = { PLUGIN_DATA: stateDir };
  const extractSystemMessage = (output: Record<string, any>): string =>
    String(output?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");

  try {
    // Seed 4 unresolved abnormal failures + excluded tasks (other conv, canceled, resolved, child-resumed, attention_dismissed, sidebar_acked).
    upsertJobMeta(stateDir, "dsh-100001-aa1111", {
      job_id: "dsh-100001-aa1111",
      origin_conversation_id: convId,
      task_title: "Fix auth token refresh",
      status: "failed",
    });
    upsertJobMeta(stateDir, "dsh-100002-bb2222", {
      job_id: "dsh-100002-bb2222",
      origin_conversation_id: convId,
      task_title: "Build sidebar polish",
      status: "timed_out",
    });
    upsertJobMeta(stateDir, "dsh-100003-cc3333", {
      job_id: "dsh-100003-cc3333",
      origin_conversation_id: convId,
      task_title: "Run smoke suite",
      status: "interrupted",
    });
    upsertJobMeta(stateDir, "dsh-100004-dd4444", {
      job_id: "dsh-100004-dd4444",
      origin_conversation_id: convId,
      task_title: "Fourth overflow task",
      status: "error",
    });
    // Excluded: canceled, resolved, legacy child-resumed, dismissed, sidebar-acked, other conversation.
    upsertJobMeta(stateDir, "dsh-100005-cancel", {
      job_id: "dsh-100005-cancel",
      origin_conversation_id: convId,
      task_title: "Canceled task",
      status: "canceled",
    });
    upsertJobMeta(stateDir, "dsh-100006-reslvd", {
      job_id: "dsh-100006-reslvd",
      origin_conversation_id: convId,
      task_title: "Resolved task",
      status: "failed",
      resolution: { kind: "dismissed", at: "2026-12-24T00:00:00.000Z" },
    });
    upsertJobMeta(stateDir, "dsh-100007-parent", {
      job_id: "dsh-100007-parent",
      origin_conversation_id: convId,
      task_title: "Legacy parent",
      status: "failed",
    });
    upsertJobMeta(stateDir, "dsh-100008-child", {
      job_id: "dsh-100008-child",
      origin_conversation_id: convId,
      parent_job_id: "dsh-100007-parent",
      status: "completed",
    });
    upsertJobMeta(stateDir, "dsh-100009-dismis", {
      job_id: "dsh-100009-dismis",
      origin_conversation_id: convId,
      task_title: "Dismissed task",
      status: "failed",
    });
    dismissAttention(stateDir, { jobId: "dsh-100009-dismis", conversationId: convId });
    upsertJobMeta(stateDir, "dsh-100010-acked1", {
      job_id: "dsh-100010-acked1",
      origin_conversation_id: convId,
      task_title: "Acked task",
      status: "failed",
    });
    mergeConversationState(convId, stateDir, {
      conversation_id: convId,
      sidebar_acked_failed_ids: ["dsh-100010-acked1"],
    });
    upsertJobMeta(stateDir, "dsh-100011-otherc", {
      job_id: "dsh-100011-otherc",
      origin_conversation_id: otherConv,
      task_title: "Other conversation failure",
      status: "failed",
    });

    // 1. Standby (inactive) session stays silent and does not persist reminded IDs.
    const standby = await runPayload(
      { hookEventName: "PreInvocation", conversationId: convId, prompt: "hello" },
      env,
    );
    assert.deepEqual(standby.output, {});
    assert.equal(readConversationState(convId, stateDir).unresolved_failure_reminded_ids, undefined);

    // Activate orchestration and consume the one-shot active brief cleanly first
    // via a wake turn carrying `失败闭环：`.
    setSessionOrchestrationMode(convId, stateDir, true);
    const wakeWithClosure = await runPayload(
      {
        hookEventName: "PreInvocation",
        conversationId: convId,
        prompt:
          "[Brawn] Fix auth token refresh 失败（dsh-100001-aa1111）\n失败闭环：请对异常或需修改任务明确闭环。",
      },
      env,
    );
    const wakeMsg = extractSystemMessage(wakeWithClosure.output);
    assert.doesNotMatch(wakeMsg, /\[Brawn Unresolved Failures\]/);
    assert.equal(
      readConversationState(convId, stateDir).unresolved_failure_reminded_ids,
      undefined,
      "a 失败闭环 wake turn must not consume the reminder state",
    );

    // 2. First regular turn reminds once: lists 3 tasks + overflow (+1 more), excludes dismissed/acked/resolved/canceled.
    const firstReminder = await runPayload(
      { hookEventName: "PreInvocation", conversationId: convId, prompt: "continue" },
      env,
    );
    const reminderText = extractSystemMessage(firstReminder.output);
    assert.match(reminderText, /\[Brawn Unresolved Failures\] 4 unresolved abnormal tasks:/);
    assert.match(reminderText, /Fix auth token refresh \(dsh-100001-aa1111, failed\)/);
    assert.match(reminderText, /Build sidebar polish \(dsh-100002-bb2222, timed_out\)/);
    assert.match(reminderText, /Run smoke suite \(dsh-100003-cc3333, interrupted\)/);
    assert.match(reminderText, /\(\+1 more\)/);
    assert.match(reminderText, /cancel_task/);
    assert.match(reminderText, /resume_task/);
    assert.match(reminderText, /supersedes/);
    assert.match(reminderText, /Main brain owns execution-level failures/);
    assert.match(reminderText, /genuine product\/human decision/);
    assert.doesNotMatch(reminderText, /Canceled task|Resolved task|Legacy parent|Dismissed task|Acked task|Other conversation/);
    assert.equal(reminderText.split("\n").length, 2);
    assert.deepEqual(readConversationState(convId, stateDir).unresolved_failure_reminded_ids, [
      "dsh-100001-aa1111",
      "dsh-100002-bb2222",
      "dsh-100003-cc3333",
      "dsh-100004-dd4444",
    ]);

    // 3. Subsequent turn with the exact same unresolved set skips duplicate reminder.
    const duplicate = await runPayload(
      { hookEventName: "PreInvocation", conversationId: convId, prompt: "next step" },
      env,
    );
    assert.deepEqual(duplicate.output, {});

    // 4. Resolve all 4 tasks -> unresolved drops to 0 -> clears persisted reminded IDs.
    for (const id of [
      "dsh-100001-aa1111",
      "dsh-100002-bb2222",
      "dsh-100003-cc3333",
      "dsh-100004-dd4444",
    ]) {
      upsertJobMeta(stateDir, id, {
        job_id: id,
        origin_conversation_id: convId,
        status: "canceled",
      });
    }
    const cleared = await runPayload(
      { hookEventName: "PreInvocation", conversationId: convId, prompt: "all clear" },
      env,
    );
    assert.deepEqual(cleared.output, {});
    assert.deepEqual(readConversationState(convId, stateDir).unresolved_failure_reminded_ids, []);

    // 5. A new failure after clear reminds again once.
    upsertJobMeta(stateDir, "dsh-100099-newerr", {
      job_id: "dsh-100099-newerr",
      origin_conversation_id: convId,
      task_title: "Fresh regression check",
      status: "loop_guard",
    });
    const newReminder = await runPayload(
      { hookEventName: "PreInvocation", conversationId: convId, prompt: "check again" },
      env,
    );
    const newText = extractSystemMessage(newReminder.output);
    assert.match(newText, /\[Brawn Unresolved Failures\] 1 unresolved abnormal task: Fresh regression check \(dsh-100099-newerr, loop_guard\)\./);
    assert.deepEqual(readConversationState(convId, stateDir).unresolved_failure_reminded_ids, [
      "dsh-100099-newerr",
    ]);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("unsupported Node simulation injects warning on PreInvocation and fails open on PreToolUse/Stop/SessionStart", async () => {
  const unsupportedEnv = {
    BRAWN_SIMULATE_UNSUPPORTED_NODE: "v20.11.0",
    BRAWN_SESSION_ACTIVATION_MODE: "always_on",
  };
  const convId = "99999999-aaaa-bbbb-cccc-ddddeeeeffff";

  // 1. In-process PreInvocation returns valid injectSteps with actionable Node warning.
  const preInv = await runPayload(
    { hookEventName: "PreInvocation", conversationId: convId, prompt: "hello" },
    unsupportedEnv,
  );
  assert.equal(preInv.status, 0);
  assert.ok(Array.isArray(preInv.output.injectSteps));
  const injectedMsg = String(preInv.output.injectSteps[0]?.systemMessage?.systemMessage ?? "");
  assert.match(injectedMsg, /^\[Brawn Warning\] Brawn requires Node\.js >= 22\.13\.0/);
  assert.match(injectedMsg, /Node v20\.11\.0/);

  // 2. CLI PreInvocation on dist/hook-guard.mjs emits valid protojson injectSteps and exits 0.
  const cliPreInv = runCli(
    JSON.stringify({ hookEventName: "PreInvocation", conversationId: convId, prompt: "hello" }),
    unsupportedEnv,
  );
  assert.equal(cliPreInv.status, 0);
  assert.ok(Array.isArray(cliPreInv.output.injectSteps));
  assert.match(
    String(cliPreInv.output.injectSteps[0]?.systemMessage?.systemMessage ?? ""),
    /\[Brawn Warning\].*Node v20\.11\.0/,
  );

  // 3. CLI PreToolUse (even strict-delegated edit_file) fails open with `{}` on stdout and warning on stderr.
  const cliPreTool = runCli(
    JSON.stringify({
      ...payload("edit_file", { Path: path.join(PROJECT_ROOT, "src", "app.ts") }),
      conversationId: convId,
    }),
    unsupportedEnv,
  );
  assert.equal(cliPreTool.status, 0);
  assert.deepEqual(cliPreTool.output, {});
  assert.match(cliPreTool.stderr, /\[Brawn Warning\].*Node v20\.11\.0/);

  // 4. PostToolUse, Stop, and SessionStart fail open with `{}` and exit 0.
  for (const hookEventName of ["PostToolUse", "Stop", "SessionStart"]) {
    const cliEvent = runCli(
      JSON.stringify({ hookEventName, conversationId: convId }),
      unsupportedEnv,
    );
    assert.equal(cliEvent.status, 0);
    assert.deepEqual(cliEvent.output, {});
    assert.match(cliEvent.stderr, /\[Brawn Warning\].*Node v20\.11\.0/);
  }
});
