import { afterEach, describe, test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { loadNodeSqlite } from "../shared/sqlite_loader";
import { sessionUsageFromSteps } from "../cockpit/context/helpers";
import { ContextMonitor } from "../cockpit/context/monitor";
import {
  CODEX_HOST_CAPABILITIES,
  CodexHostAdapter,
  createDefaultHostRegistry,
  createHostAdapter,
  hasCodexEnv,
  resolveCodexHome,
  resolveHostKind,
} from "./index";
import {
  MACOS_CHATGPT_CODEX_CLI_PATH,
  codexContextProvider,
  codexHookProtocol,
  probeCodexBinary,
  readCodexThreadMeta,
  resolveActiveThreadForCwd,
  resolveCodexPluginsDir,
  sanitizeCodexTitle,
  stableCodexProjectSessionId,
} from "./codex";
import { rmWithRetry } from "../shared/utils";

const tempDirs: string[] = [];

function makeTmp(prefix = "brawn-codex-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmWithRetry(dir);
  }
});

function writeJsonl(filePath: string, entries: Array<Record<string, unknown>>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    "utf8",
  );
}

describe("Codex platform discovery", () => {
  test("hasCodexEnv detects all Codex env keys and yields to Antigravity env", () => {
    assert.equal(hasCodexEnv({}), false);
    assert.equal(hasCodexEnv({ CODEX_THREAD_ID: "0195a000-0000-7000-8000-000000000001" }), true);
    assert.equal(hasCodexEnv({ CODEX_CLI_PATH: "/usr/local/bin/codex" }), true);
    assert.equal(hasCodexEnv({ CODEX_APP_RUNTIME_CLI_PATH: "/opt/codex" }), true);
    assert.equal(hasCodexEnv({ CODEX_MCP_PARENT_BINDING_ID: "binding-1" }), true);
    assert.equal(hasCodexEnv({ CODEX_HOME: "/tmp/codex-home" }), true);

    // When Antigravity env is present, AGY wins and hasCodexEnv returns false.
    assert.equal(
      hasCodexEnv({
        CODEX_HOME: "/tmp/codex-home",
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:4321",
      }),
      false,
    );
    assert.equal(
      resolveHostKind({
        CODEX_HOME: "/tmp/codex-home",
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:4321",
      }),
      "agy",
    );
    assert.equal(resolveHostKind({ CODEX_THREAD_ID: "thread-1" }), "codex");
    assert.equal(resolveHostKind({ BRAWN_HOST: "codex" }), "codex");
    assert.equal(createHostAdapter({ env: { CODEX_THREAD_ID: "thread-1" } }).name, "codex");
  });

  test("resolveCodexHome and resolveCodexPluginsDir work across platforms", () => {
    assert.equal(
      resolveCodexHome({ env: {}, homeDir: "/Users/alice", platform: "darwin" }),
      "/Users/alice/.codex",
    );
    assert.equal(
      resolveCodexHome({
        env: { CODEX_HOME: "~/custom-codex" },
        homeDir: "/home/bob",
        platform: "linux",
      }),
      "/home/bob/custom-codex",
    );
    assert.equal(
      resolveCodexHome({
        env: {},
        homeDir: "C:\\Users\\carol",
        platform: "win32",
      }),
      "C:\\Users\\carol\\.codex",
    );
    assert.equal(
      resolveCodexPluginsDir({
        env: { CODEX_HOME: "/opt/codex-home" },
        platform: "linux",
      }),
      "/opt/codex-home/plugins",
    );
  });

  test("probeCodexBinary checks explicit env, PATH, and macOS ChatGPT.app fallback", () => {
    assert.equal(
      probeCodexBinary({
        env: { CODEX_CLI_PATH: "/custom/bin/codex", PATH: "" },
        platform: "darwin",
        fallbacks: false,
        isExecutable: (candidate) => candidate === "/custom/bin/codex",
      }),
      "/custom/bin/codex",
    );

    assert.equal(
      probeCodexBinary({
        env: { PATH: "/opt/tools/bin" },
        platform: "linux",
        fallbacks: false,
        isExecutable: (candidate) => candidate === "/opt/tools/bin/codex",
      }),
      "/opt/tools/bin/codex",
    );

    assert.equal(
      probeCodexBinary({
        env: { PATH: "" },
        platform: "darwin",
        fallbacks: false,
        isExecutable: (candidate) => candidate === MACOS_CHATGPT_CODEX_CLI_PATH,
      }),
      MACOS_CHATGPT_CODEX_CLI_PATH,
    );

    assert.equal(
      probeCodexBinary({
        env: { PATH: "" },
        platform: "linux",
        fallbacks: false,
        isExecutable: () => false,
      }),
      null,
    );
  });
});

describe("Codex thread_store (SQLite + pure-FS fallback)", () => {
  test("resolveActiveThreadForCwd uses state_5.sqlite, prefers non-exec over exec, excludes worker IDs, and matches git-root subdirs", () => {
    const sqlite = loadNodeSqlite();
    if (!sqlite) return;

    const root = makeTmp();
    const codexHome = path.join(root, ".codex");
    const repoRoot = path.join(root, "repo");
    const repoSubdir = path.join(repoRoot, "packages", "app");
    const otherRepo = path.join(root, "other-repo");
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(repoSubdir, { recursive: true });
    fs.mkdirSync(otherRepo, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });

    const desktopId = "0195a111-1111-7000-8000-000000000001";
    const execWorkerId = "0195a222-2222-7000-8000-000000000002";
    const archivedId = "0195a333-3333-7000-8000-000000000003";
    const otherId = "0195a444-4444-7000-8000-000000000004";

    const desktopRollout = path.join(
      codexHome,
      "sessions",
      "2026",
      "12",
      "27",
      `rollout-2026-12-27T10-00-00-${desktopId}.jsonl`,
    );
    writeJsonl(desktopRollout, [
      {
        timestamp: "2026-12-27T10:00:00Z",
        type: "session_meta",
        payload: {
          id: desktopId,
          cwd: repoRoot,
          originator: "Codex Desktop",
          source: "vscode",
        },
      },
      {
        timestamp: "2026-12-27T10:00:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.3-codex", effort: "medium" },
      },
    ]);

    const dbPath = path.join(codexHome, "state_5.sqlite");
    const db = new sqlite.DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          rollout_path TEXT,
          title TEXT,
          model TEXT,
          model_provider TEXT,
          cwd TEXT,
          source TEXT,
          originator TEXT,
          tokens_used INTEGER,
          updated_at INTEGER,
          archived INTEGER DEFAULT 0
        );
      `);
      const insert = db.prepare(`
        INSERT INTO threads
          (id, rollout_path, title, model, model_provider, cwd, source, originator, tokens_used, updated_at, archived)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      // Desktop thread updated at t=1000
      insert.run(
        desktopId,
        desktopRollout,
        "Refactor adapters",
        "gpt-5.3-codex",
        "openai",
        repoRoot,
        "vscode",
        "Codex Desktop",
        42000,
        1_700_001_000,
        0,
      );
      // Newer Brawn worker exec thread updated at t=1100
      insert.run(
        execWorkerId,
        null,
        "Brawn worker run",
        "gpt-5.3-codex",
        "openai",
        repoRoot,
        "exec",
        "codex_exec",
        15000,
        1_700_001_100,
        0,
      );
      // Even newer archived thread must be ignored
      insert.run(
        archivedId,
        null,
        "Archived",
        "gpt-5.3-codex",
        "openai",
        repoRoot,
        "cli",
        "codex_cli_rs",
        1000,
        1_700_001_200,
        1,
      );
      // Other repo thread
      insert.run(
        otherId,
        null,
        "Other repo",
        "gpt-5.4",
        "openai",
        otherRepo,
        "cli",
        "codex_cli_rs",
        9000,
        1_700_001_300,
        0,
      );
    } finally {
      db.close();
    }

    // Non-exec Desktop thread wins over newer codex_exec worker thread, even from a git subdir.
    assert.equal(
      resolveActiveThreadForCwd(repoSubdir, {
        codexHome,
        nowMs: 1_700_001_500_000,
        maxAgeSec: 3600,
      }),
      desktopId,
    );

    // Excluding both desktopId and execWorkerId returns null (worker never hijacks).
    assert.equal(
      resolveActiveThreadForCwd(repoRoot, {
        codexHome,
        excludeThreadIds: [desktopId, execWorkerId],
        nowMs: 1_700_001_500_000,
      }),
      null,
    );

    // Excluding desktopId alone falls back to execWorkerId unless excluded.
    assert.equal(
      resolveActiveThreadForCwd(repoRoot, {
        codexHome,
        excludeThreadIds: new Set([desktopId]),
        nowMs: 1_700_001_500_000,
      }),
      execWorkerId,
    );

    // maxAgeSec filters stale threads.
    assert.equal(
      resolveActiveThreadForCwd(repoRoot, {
        codexHome,
        nowMs: 1_700_010_000_000,
        maxAgeSec: 60,
      }),
      null,
    );

    // readCodexThreadMeta returns full metadata from SQLite.
    const meta = readCodexThreadMeta(desktopId, { codexHome });
    assert.ok(meta);
    assert.equal(meta.id, desktopId);
    assert.equal(meta.title, "Refactor adapters");
    assert.equal(meta.model, "gpt-5.3-codex");
    assert.equal(meta.modelProvider, "openai");
    assert.equal(meta.originator, "Codex Desktop");
    assert.equal(meta.tokensUsed, 42000);
    assert.equal(meta.updatedAtMs, 1_700_001_000_000);
  });

  test("falls back cleanly to pure-FS session_index.jsonl and rollout files when state_5.sqlite is absent or corrupt", () => {
    const root = makeTmp();
    const codexHome = path.join(root, ".codex");
    const repoRoot = path.join(root, "workspace");
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });

    // Write a corrupt state_5.sqlite to verify try/catch never throws.
    fs.writeFileSync(path.join(codexHome, "state_5.sqlite"), "not-a-sqlite-db", "utf8");

    const cliId = "0195b111-1111-7000-8000-000000000010";
    const workerId = "0195b222-2222-7000-8000-000000000020";

    const cliRollout = path.join(
      codexHome,
      "sessions",
      "2026",
      "12",
      "27",
      `rollout-2026-12-27T11-00-00-${cliId}.jsonl`,
    );
    const workerRollout = path.join(
      codexHome,
      "sessions",
      "2026",
      "12",
      "27",
      `rollout-2026-12-27T11-05-00-${workerId}.jsonl`,
    );

    writeJsonl(cliRollout, [
      {
        timestamp: "2026-12-27T11:00:00Z",
        type: "session_meta",
        payload: {
          id: cliId,
          cwd: repoRoot,
          originator: "codex_cli_rs",
          source: "cli",
          model_provider: "openai",
        },
      },
      {
        timestamp: "2026-12-27T11:00:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.4" },
      },
    ]);
    writeJsonl(workerRollout, [
      {
        timestamp: "2026-12-27T11:05:00Z",
        type: "session_meta",
        payload: {
          id: workerId,
          cwd: repoRoot,
          originator: "codex_exec",
          source: "exec",
        },
      },
    ]);
    writeJsonl(path.join(codexHome, "session_index.jsonl"), [
      { id: cliId, thread_name: "CLI coding session", updated_at: "2026-12-27T11:00:10Z" },
    ]);

    assert.equal(resolveActiveThreadForCwd(repoRoot, { codexHome }), cliId);
    assert.equal(
      resolveActiveThreadForCwd(repoRoot, { codexHome, excludeThreadIds: [cliId, workerId] }),
      null,
    );

    const meta = readCodexThreadMeta(cliId, { codexHome, disableNodeSqlite: true });
    assert.ok(meta);
    assert.equal(meta.title, "CLI coding session");
    assert.equal(meta.model, "gpt-5.4");
    assert.equal(meta.originator, "codex_cli_rs");

    const fallbackId = stableCodexProjectSessionId(repoRoot);
    assert.match(fallbackId, /^codex-[0-9a-f]{12}$/);
    assert.equal(stableCodexProjectSessionId(repoRoot), fallbackId);
  });
});

describe("codexContextProvider", () => {
  test("parses rollout JSONL with last_token_usage, cumulative fallback, deduping, and feeds ContextMonitor", () => {
    const root = makeTmp();
    const codexHome = path.join(root, ".codex");
    const repoRoot = path.join(root, "my-app");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(path.join(codexHome, "skills", "custom-skill"), { recursive: true });
    fs.mkdirSync(path.join(codexHome, "plugins", "brawn", "skills", "brawn"), { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, "skills", "custom-skill", "SKILL.md"),
      "---\nname: custom-skill\ndescription: Custom helper\n---\nBody\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(codexHome, "plugins", "brawn", "skills", "brawn", "SKILL.md"),
      "---\nname: brawn\ndescription: Orchestration\n---\nBody\n",
      "utf8",
    );
    fs.writeFileSync(path.join(codexHome, "AGENTS.md"), "# Global Codex rules\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "AGENTS.md"), "# Project rules\n", "utf8");

    const threadId = "0195c111-1111-7000-8000-000000000099";
    const rolloutPath = path.join(
      codexHome,
      "sessions",
      "2026",
      "12",
      "27",
      `rollout-2026-12-27T12-00-00-${threadId}.jsonl`,
    );

    writeJsonl(path.join(codexHome, "session_index.jsonl"), [
      { id: threadId, thread_name: "Codex telemetry test" },
    ]);

    writeJsonl(rolloutPath, [
      {
        timestamp: "2026-12-27T12:00:00Z",
        type: "session_meta",
        payload: {
          id: threadId,
          cwd: repoRoot,
          originator: "Codex Desktop",
          source: "vscode",
          cli_version: "0.99.0",
        },
      },
      {
        timestamp: "2026-12-27T12:00:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.3-codex", effort: "high" },
      },
      {
        timestamp: "2026-12-27T12:00:02Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<environment_context>ctx</environment_context>\nImplement feature X" }],
        },
      },
      {
        timestamp: "2026-12-27T12:00:05Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Implemented feature X." }],
        },
      },
      // Turn 1 usage with last_token_usage + total_token_usage
      {
        timestamp: "2026-12-27T12:00:06Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 6_000,
              output_tokens: 500,
              reasoning_output_tokens: 120,
              total_tokens: 10_500,
            },
            total_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 6_000,
              output_tokens: 500,
              reasoning_output_tokens: 120,
              total_tokens: 10_500,
            },
            model_context_window: 258_400,
          },
        },
      },
      // Duplicate token_count with same total_token_usage must be deduped!
      {
        timestamp: "2026-12-27T12:00:06.500Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 6_000,
              output_tokens: 500,
              reasoning_output_tokens: 120,
              total_tokens: 10_500,
            },
            total_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 6_000,
              output_tokens: 500,
              reasoning_output_tokens: 120,
              total_tokens: 10_500,
            },
            model_context_window: 258_400,
          },
        },
      },
      // Turn 2: cumulative-only total_token_usage (no last_token_usage)
      {
        timestamp: "2026-12-27T12:01:00Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Add unit tests" }],
        },
      },
      {
        timestamp: "2026-12-27T12:01:10Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 25_000,
              cached_input_tokens: 18_000,
              output_tokens: 900,
              reasoning_output_tokens: 220,
              total_tokens: 25_900,
            },
            model_context_window: 258_400,
          },
        },
      },
      {
        timestamp: "2026-12-27T12:01:11Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Tests added." }],
        },
      },
    ]);

    const paths = codexContextProvider.listTranscriptPaths(codexHome);
    assert.deepEqual(paths, [rolloutPath]);
    assert.equal(codexContextProvider.conversationIdFromTranscriptPath(rolloutPath), threadId);
    assert.equal(
      codexContextProvider.conversationIdFromTranscriptPath("/tmp/custom-rollout.jsonl"),
      "custom-rollout",
    );
    assert.equal(codexContextProvider.readAnnotationTitle?.(codexHome, threadId), "Codex telemetry test");

    const steps = codexContextProvider.parseTranscript(rolloutPath);
    const modelTurns = steps.filter((s) => codexContextProvider.isModelTurnStep(s));
    assert.equal(modelTurns.length, 2);

    // Turn 1: 10k total input (6k cached, 4k uncached), 500 output, 120 reasoning
    assert.equal(modelTurns[0].input_tokens, 4_000);
    assert.equal(modelTurns[0].cache_read_tokens, 6_000);
    assert.equal(modelTurns[0].output_tokens, 500);
    assert.equal(modelTurns[0].inputTokens, 10_000);
    assert.equal(modelTurns[0].cachedInputTokens, 6_000);
    assert.equal(modelTurns[0].outputTokens, 500);
    assert.equal(modelTurns[0].reasoningOutputTokens, 120);
    assert.equal(modelTurns[0].contextWindow, 258_400);
    assert.equal(modelTurns[0].model, "gpt-5.3-codex");
    assert.equal(modelTurns[0].host_id, "codex");
    assert.equal(modelTurns[0].is_brawn_worker_exec, false);
    assert.equal(modelTurns[0].content, "Implemented feature X.");

    // Turn 2 delta from cumulative: 15k input (12k cached, 3k uncached), 400 output, 100 reasoning
    assert.equal(modelTurns[1].input_tokens, 3_000);
    assert.equal(modelTurns[1].cache_read_tokens, 12_000);
    assert.equal(modelTurns[1].output_tokens, 400);
    assert.equal(modelTurns[1].reasoningOutputTokens, 100);
    assert.equal(modelTurns[1].content, "Tests added.");

    const usage = sessionUsageFromSteps(steps, codexContextProvider);
    assert.equal(usage.calls, 2);
    assert.equal(usage.input_total_tokens, 25_000);
    assert.equal(usage.cached_tokens, 18_000);
    assert.equal(usage.uncached_input_tokens, 7_000);
    assert.equal(usage.output_tokens, 900);
    assert.equal(usage.total_tokens, 25_900);

    // Verify end-to-end ContextMonitor integration with CodexHostAdapter!
    const adapter = new CodexHostAdapter({ env: { CODEX_HOME: codexHome } });
    const monitor = new ContextMonitor({
      stateDir,
      env: { CODEX_HOME: codexHome },
      hostAdapter: adapter,
      clock: () => new Date("2026-12-27T12:02:00Z"),
    });
    const snap = monitor.snapshot(threadId);
    assert.equal(snap.active_conversation_id, threadId);
    assert.equal(snap.context.title, "Codex telemetry test");
    assert.equal(snap.context.model, "gpt-5.3-codex");
    assert.equal(snap.context.total_used_tokens, 15_000);
    assert.equal(snap.context.project_name, "my-app");
    assert.equal(snap.conversations[0]?.project_root, repoRoot);
    assert.equal(snap.context.turns.length, 2);
    assert.equal(snap.context.turns[0].label, "Implement feature X");

    // Skills & memory paths
    const skills = codexContextProvider.listSkillPaths?.(codexHome, path.join(codexHome, "plugins")) ?? [];
    assert.equal(skills.length, 2);
    const memories = codexContextProvider.listMemoryPaths?.(codexHome, "", repoRoot) ?? [];
    assert.equal(memories.length, 2);

    // Worker exec flag & pending evaluation
    const workerPath = path.join(codexHome, "sessions", "rollout-worker.jsonl");
    writeJsonl(workerPath, [
      {
        timestamp: "2026-12-27T12:05:00Z",
        type: "session_meta",
        payload: { id: "worker-1", cwd: repoRoot, originator: "codex_exec", source: "exec" },
      },
      {
        timestamp: "2026-12-27T12:05:01Z",
        type: "event_msg",
        payload: { type: "context_compacted", message: "compacted" },
      },
    ]);
    const workerSteps = codexContextProvider.parseTranscript(workerPath);
    assert.equal(workerSteps[0].is_brawn_worker_exec, true);
    assert.equal(codexContextProvider.isCheckpointStep?.(workerSteps[1]), true);
    assert.equal(codexContextProvider.isUsageStep(workerSteps[1]), true);

    assert.deepEqual(
      codexContextProvider.evaluateTranscriptEntryPending?.({
        type: "response_item",
        payload: { type: "message", role: "user" },
      }),
      { pending: true, reason: "USER_INPUT" },
    );
    assert.deepEqual(
      codexContextProvider.evaluateTranscriptEntryPending?.({
        type: "event_msg",
        payload: { type: "task_complete" },
      }),
      { pending: false, reason: null },
    );
  });
});

describe("codexHookProtocol and CodexHostAdapter", () => {
  test("decodes Codex hooks.json events and encodes hookSpecificOutput decisions", () => {
    const preTool = codexHookProtocol.decodeEvent({
      hook_event_name: "PreToolUse",
      session_id: "0195d000-0000-7000-8000-000000000001",
      cwd: "/repo",
      transcript_path: "/tmp/rollout.jsonl",
      tool_name: "Edit",
      tool_input: { file_path: "/repo/a.ts" },
    });
    assert.equal(preTool.kind, "pre_tool_use");
    assert.equal(preTool.conversationId, "0195d000-0000-7000-8000-000000000001");
    assert.equal(codexHookProtocol.resolveTranscriptPath?.(preTool, {}), "/tmp/rollout.jsonl");

    const promptEvent = codexHookProtocol.decodeEvent({
      hook_event_name: "UserPromptSubmit",
      session_id: "sess-2",
      prompt: "<environment_context>meta</environment_context>\nShip it",
    });
    assert.equal(promptEvent.kind, "pre_invocation");
    assert.equal(codexHookProtocol.unwrapUserPrompt(promptEvent.promptTexts[0]), "Ship it");

    const stopEvent = codexHookProtocol.decodeEvent({
      hook_event_name: "Stop",
      session_id: "sess-2",
    });
    assert.equal(stopEvent.kind, "stop");
    assert.equal(stopEvent.fullyIdle, true);

    assert.deepEqual(codexHookProtocol.encodeDecision({ kind: "empty" }), {});
    assert.deepEqual(codexHookProtocol.encodeDecision({ kind: "allow" }), {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
      },
    });
    assert.deepEqual(codexHookProtocol.encodeDecision({ kind: "deny", reason: "delegate edits" }), {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "delegate edits",
      },
    });
    assert.deepEqual(codexHookProtocol.encodeDecision({ kind: "ask", reason: "confirm" }), {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: "confirm",
      },
    });
    assert.deepEqual(
      codexHookProtocol.encodeDecision({
        kind: "inject",
        steps: [{ systemMessage: "Context A" }, { systemMessage: "Context B" }],
      }),
      {
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: "Context A\n\nContext B",
        },
      },
    );
    assert.equal(codexHookProtocol.panelPillMarkdown(), null);
  });

  test("CodexHostAdapter exposes honest capabilities, wake readiness, and registry wiring", async () => {
    const adapter = new CodexHostAdapter({
      env: { CODEX_THREAD_ID: "thread-xyz", CODEX_HOME: "/tmp/codex-test" },
    });
    assert.equal(adapter.name, "codex");
    assert.deepEqual(adapter.capabilities, CODEX_HOST_CAPABILITIES);
    assert.equal(adapter.capabilities.supportsContextTelemetry, true);
    assert.equal(adapter.capabilities.supportsNativeWake, false);
    assert.equal(adapter.capabilities.supportsSidecar, false);
    assert.equal(adapter.isAvailable(), true);
    assert.equal(adapter.resolveConversationId(), "thread-xyz");
    assert.equal(adapter.resolveDataDir(), "/tmp/codex-test");
    assert.equal(adapter.resolveWindowIdentity().scopeKey, "codex:thread-xyz");

    const readiness = await adapter.probeWakeReadiness();
    assert.equal(readiness.status, "unavailable");
    assert.match(readiness.detail, /wait_for_tasks/i);

    const registry = createDefaultHostRegistry({
      env: { CODEX_THREAD_ID: "thread-xyz" },
    });
    assert.equal(registry.resolve().name, "codex");
    assert.equal(registry.resolve("agy").name, "agy");
    assert.equal(registry.resolve("codex").name, "codex");
    assert.equal(registry.resolve("generic").name, "generic");
  });

  test("sanitizeCodexTitle turns multi-line 1000-char prompts into crisp <=72-char single-line titles", () => {
    const longFirstLine = `   Fix   multi-host   cockpit   binding   ${"detail ".repeat(140)}`;
    const multiLine = `\n\n${longFirstLine}\n\nSecond line with huge stack trace\nThird line`;
    assert.ok(multiLine.length > 1000);

    const sanitized = sanitizeCodexTitle(multiLine);
    assert.ok(sanitized.length <= 72, `expected <=72 chars, got ${sanitized.length}`);
    assert.equal(sanitized.includes("\n"), false);
    assert.equal(sanitized.includes("\r"), false);
    assert.equal(sanitized.includes("  "), false);
    assert.ok(sanitized.endsWith("…"));
    assert.ok(sanitized.startsWith("Fix multi-host cockpit binding "));

    // Also verified through readAnnotationTitle and formatUserTurnLabel.
    const codexHome = makeTmp("brawn-codex-title-");
    const threadId = "0195d000-0000-7000-8000-000000000888";
    writeJsonl(path.join(codexHome, "session_index.jsonl"), [
      { id: threadId, thread_name: multiLine, updated_at: "2026-12-28T00:00:00Z" },
    ]);
    const fromIndex = codexContextProvider.readAnnotationTitle?.(codexHome, threadId) ?? "";
    assert.equal(fromIndex, sanitized);

    const wrappedTurn = `<environment_context>cwd=/repo</environment_context>\n\n${multiLine}`;
    const turnLabel = codexContextProvider.formatUserTurnLabel?.(wrappedTurn) ?? "";
    assert.equal(turnLabel, sanitized);
  });
});
