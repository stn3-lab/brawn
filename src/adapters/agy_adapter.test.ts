import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  AGY_HOST_CAPABILITIES,
  AgyHostAdapter,
  BRAIN_STATE_DEFAULT_TTL_MS,
  resolveAgentApiCommand,
  type AgentApiExecOptions,
  type AgentApiResultLike,
  type ExecFileImpl,
  type FetchLike,
} from "./agy_adapter";
import {
  GENERIC_HOST_CAPABILITIES,
  GenericHostAdapter,
  genericHookProtocol,
} from "./generic_adapter";
import { agyHookProtocol, AGY_PANEL_PILL_MARKDOWN } from "./agy/hook_protocol";
import { getDoctorSnapshotAsync } from "../cockpit/doctor";
import { probeEnvironmentCapabilities } from "../jobs/capabilities";
import {
  CodexHostAdapter,
  createHostAdapter,
  DEFAULT_HOST_CAPABILITIES,
  getDefaultHostAdapter,
  getHostCapabilities,
  registerHostAdapterFactory,
  resolveHostKind,
} from "./index";
import type { HostAdapter } from "./types";
import {
  mergeConversationState,
  readConversationState,
} from "../shared/conversation_state";
import { JobManager } from "../jobs/manager";
import { ContextMonitor } from "../cockpit/context/monitor";
import { buildCockpitState } from "../cockpit/bridge/state_builder";
import { createDaemonServer } from "../daemon/server";
import { addPendingCompletion } from "../wake/pending_completions";
import { hookConversationId } from "../guard/config";
import { evaluateHook } from "../guard/hook_guard";
import { checkEdit, setGuardHostAdapter } from "../guard/path_rules";
import {
  isSessionOrchestrationActive,
  setSessionOrchestrationMode,
} from "../shared/session_orchestration";
import { rmWithRetry } from "../shared/utils";

interface RecordedExec {
  file: string;
  args: readonly string[];
  options: AgentApiExecOptions;
}

afterEach(() => {
  vi.useRealTimers();
});

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

function tmp(prefix = "brawn-adapter-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  rmWithRetry(dir);
}

function response(payload: unknown, status = 200): Awaited<ReturnType<FetchLike>> {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

test("AgentAPI invocation prefers ANTIGRAVITY_AGENTAPI_EXE and prefixes the subcommand", async () => {
  const calls: RecordedExec[] = [];
  const execFileImpl: ExecFileImpl = (file, args, options, callback) => {
    calls.push({ file, args, options: { env: options.env, timeoutMs: options.timeout } });
    callback(null, '{"ok":true}', "");
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_AGENTAPI_EXE: "/opt/antigravity/agentapi",
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9000",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    execFileImpl,
  });

  const result = await adapter.sendWakeMessage({
    conversationId: "conv-1",
    message: "hello",
    title: "Wake",
    projectId: "project-1",
  });

  assert.deepEqual(result, { ok: true, via: "agentapi" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "/opt/antigravity/agentapi");
  assert.deepEqual(calls[0].args, [
    "agentapi",
    "send-message",
    "--title=Wake",
    "--",
    "conv-1",
    "hello",
  ]);
  assert.equal(calls[0].options.env?.ANTIGRAVITY_PROJECT_ID, "project-1");
  assert.ok((calls[0].options.timeoutMs ?? 0) > 0);
});

test("AgentAPI falls back to PATH and the bundled executable", async () => {
  const home = tmp("brawn-home-");
  const calls: string[] = [];
  const execFileImpl: ExecFileImpl = (file, _args, _options, callback) => {
    calls.push(file);
    callback(null, "", "");
  };
  try {
    const pathAdapter = new AgyHostAdapter({
      env: {},
      homeDir: home,
      execFileImpl,
    });
    await pathAdapter.startConversation({ message: "hi" });
    assert.deepEqual(calls, ["agentapi"]);

    const bundled = path.join(home, ".gemini", "antigravity", "bin", "agentapi");
    fs.mkdirSync(path.dirname(bundled), { recursive: true });
    fs.writeFileSync(bundled, "#!/bin/sh\n", { mode: 0o755 });
    assert.deepEqual(
      resolveAgentApiCommand(["send-message", "c", "m"], {}, home),
      process.platform === "win32"
        ? { file: bundled, args: ["send-message", "c", "m"], windowsVerbatimArguments: false }
        : { file: bundled, args: ["send-message", "c", "m"] },
    );
    assert.deepEqual(
      resolveAgentApiCommand(["send-message"], { ANTIGRAVITY_AGENTAPI_EXE: "/x" }, home),
      { file: "/x", args: ["agentapi", "send-message"] },
    );
  } finally {
    cleanup(home);
  }
});

test("AgentAPI parses metadata and reports delivery failures without throwing", async () => {
  const seen: string[][] = [];
  const adapter = new AgyHostAdapter({
    env: {},
    execAgentApi: async (args): Promise<AgentApiResultLike> => {
      seen.push(args);
      if (args[0] === "get-conversation-metadata") {
        return JSON.stringify({ conversationMetadata: { metadata: { projectId: "p" } } });
      }
      throw new Error("language server unavailable");
    },
  });

  assert.deepEqual(await adapter.getConversationMetadata("c-1"), {
    conversationMetadata: { metadata: { projectId: "p" } },
  });
  assert.deepEqual(await adapter.getConversationMetadata(""), null);
  const failed = await adapter.sendWakeMessage({
    conversationId: "c-1",
    message: "m",
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.via, "agentapi");
  assert.match(failed.error ?? "", /unavailable/);
  assert.deepEqual(seen[0], ["get-conversation-metadata", "--", "c-1"]);
});

test("sidebar title applies running, attention, and idle prefixes once per transition", async () => {
  const titles: string[] = [];
  let currentTitle = "Base title";
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({
        conversation: {
          annotations: { title: currentTitle, pinned: true },
          state: { summary: "ignored" },
        },
      });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string; pinned?: boolean };
    };
    currentTitle = String(body.annotations?.title ?? "");
    titles.push(currentTitle);
    assert.equal(body.annotations?.pinned, true);
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9001",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    titleDebounceMs: 5,
  });
  try {
    await adapter.updateSidebarTitle("c-1", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.deepEqual(titles, ["⚡ Base title"]);

    await adapter.updateSidebarTitle("c-1", { runningCount: 0, failedCount: 2 });
    await adapter.flushSidebarTitles();
    assert.deepEqual(titles, ["⚡ Base title", "🔴 Base title"]);

    await adapter.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 0,
      needsAttention: false,
    });
    await adapter.flushSidebarTitles();
    assert.deepEqual(titles, ["⚡ Base title", "🔴 Base title", "Base title"]);
  } finally {
    adapter.dispose();
  }
});

test("sidebar title clears every applied prefix when status is disabled", async () => {
  const titles: string[] = [];
  let currentTitle = "Base title";
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({
        conversation: {
          annotations: { title: currentTitle, pinned: true },
          state: { summary: "ignored" },
        },
      });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string };
    };
    currentTitle = String(body.annotations?.title ?? "");
    titles.push(currentTitle);
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9002",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    titleDebounceMs: 5,
  });
  try {
    await adapter.updateSidebarTitle("c-1", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    await adapter.clearSidebarTitles();
    assert.deepEqual(titles, ["⚡ Base title", "Base title"]);
    await adapter.clearSidebarTitles();
    assert.deepEqual(titles, ["⚡ Base title", "Base title"], "already clean is a no-op");
  } finally {
    adapter.dispose();
  }
});

test("sidebar title debounces rapid updates into the latest state", async () => {
  let updates = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: "Base" } } });
    }
    updates += 1;
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9002",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    titleDebounceMs: 50,
  });
  try {
    await adapter.updateSidebarTitle("c-1", { runningCount: 0, failedCount: 1 });
    await adapter.updateSidebarTitle("c-1", { runningCount: 1, failedCount: 0 });
    await adapter.updateSidebarTitle("c-1", { runningCount: 1, failedCount: 2 });
    assert.equal(updates, 0);
    await adapter.flushSidebarTitles();
    assert.equal(updates, 1);
  } finally {
    adapter.dispose();
  }
});

test("sidebar title is a no-op without LS address or CSRF token", async () => {
  let calls = 0;
  const adapter = new AgyHostAdapter({
    env: {},
    lsResolver: () => null,
    fetchImpl: async () => {
      calls += 1;
      return response({});
    },
    titleDebounceMs: 0,
  });
  await adapter.updateSidebarTitle("c-1", { runningCount: 1, failedCount: 0 });
  await adapter.flushSidebarTitles();
  assert.equal(calls, 0);
  adapter.dispose();
});

test("brain state is cached and in-flight requests are deduplicated", async () => {
  vi.useFakeTimers();
  let requests = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (url.endsWith("GetConversation")) {
      requests += 1;
      return response({ state: { runState: "RUN_STATE_RUNNING" } });
    }
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9003",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    brainCacheTtlMs: 40,
  });
  const [first, second] = await Promise.all([
    adapter.getBrainState("c-1"),
    adapter.getBrainState("c-1"),
  ]);
  assert.equal(requests, 1);
  assert.equal(first?.brain_active, true);
  assert.equal(first?.source, "ls_rpc");
  assert.equal(second, first);
  assert.equal(await adapter.getBrainState("c-1"), first);
  assert.equal(requests, 1);
  await advance(60);
  await adapter.getBrainState("c-1");
  assert.equal(requests, 2);
  adapter.dispose();
});

test("hook events drive brain state without a live request", async () => {
  let requests = 0;
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9004",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl: async () => {
      requests += 1;
      return response({ state: { runState: "RUN_STATE_IDLE" } });
    },
  });
  await adapter.handleHookEvent({ event: "stop", conversationId: "c-1" });
  const snapshot = await adapter.getBrainState("c-1");
  assert.equal(snapshot?.brain_active, false);
  assert.equal(snapshot?.source, "hook");
  assert.equal(requests, 0);
  adapter.dispose();
});

test("idle decoration strips a stale prefix left by an earlier process", async () => {
  const titles: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: "🔴 Stale" } } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string };
    };
    titles.push(String(body.annotations?.title ?? ""));
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9005",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    titleDebounceMs: 0,
  });
  try {
    await adapter.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 0,
      needsAttention: false,
    });
    await adapter.flushSidebarTitles();
    assert.deepEqual(titles, ["Stale"]);
  } finally {
    adapter.dispose();
  }
});

test("generic adapter is inert and the factory selects by environment or override", async () => {
  const generic = new GenericHostAdapter();
  assert.equal(generic.name, "generic");
  assert.equal(generic.isAvailable(), true);
  assert.deepEqual(await generic.sendWakeMessage({ conversationId: "c", message: "m" }), {
    ok: false,
    via: "noop",
  });
  assert.equal(await generic.getBrainState("c"), null);
  await generic.updateSidebarTitle("c", { runningCount: 1, failedCount: 0 });
  await generic.handleHookEvent({ event: "stop" });
  generic.dispose();

  assert.equal(createHostAdapter({ env: {} }).name, "generic");
  assert.equal(
    createHostAdapter({ env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1" } }).name,
    "agy",
  );
  assert.equal(createHostAdapter({ env: {}, host: "agy" }).name, "agy");
  assert.equal(
    createHostAdapter({
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1" },
      host: "generic",
    }).name,
    "generic",
  );
  assert.equal(BRAIN_STATE_DEFAULT_TTL_MS, 2_000);
});

test("coalescing debounce is not starved by rapid updates", async () => {
  vi.useFakeTimers();
  const titles: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: "Base" } } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string };
    };
    titles.push(String(body.annotations?.title ?? ""));
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9010",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    titleDebounceMs: 100,
  });
  try {
    for (let index = 0; index < 8; index += 1) {
      await adapter.updateSidebarTitle("c-1", {
        runningCount: index % 2 === 0 ? 1 : 0,
        failedCount: index % 2 === 0 ? 0 : 1,
      });
      await advance(5);
    }
    assert.equal(titles.length, 0);
    await advance(130);
    assert.deepEqual(titles, ["🔴 Base"]);
  } finally {
    adapter.dispose();
  }
});

test("duplicate title states do not issue redundant RPCs", async () => {
  let updates = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: "Base" } } });
    }
    updates += 1;
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9011",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    titleDebounceMs: 0,
  });
  try {
    await adapter.updateSidebarTitle("c-1", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(updates, 1);
    await adapter.updateSidebarTitle("c-1", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(updates, 1);
  } finally {
    adapter.dispose();
  }
});

test("dispose flushes pending title decorations before clearing state", async () => {
  const titles: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: "Base" } } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string };
    };
    titles.push(String(body.annotations?.title ?? ""));
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9012",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    titleDebounceMs: 5_000,
  });
  await adapter.updateSidebarTitle("c-1", { runningCount: 1, failedCount: 0 });
  assert.equal(titles.length, 0);
  await adapter.dispose();
  assert.deepEqual(titles, ["⚡ Base"]);
});

test("hook timestamps accept both Unix seconds and milliseconds", async () => {
  const nowMs = 1_700_000_000_000;
  const adapter = new AgyHostAdapter({
    env: {},
    lsResolver: () => null,
    now: () => nowMs,
  });
  await adapter.handleHookEvent({
    event: "stop",
    conversationId: "seconds",
    timestamp: Math.floor(nowMs / 1000),
  });
  const seconds = await adapter.getBrainState("seconds");
  assert.equal(seconds?.source, "hook");
  assert.equal(seconds?.brain_active, false);

  await adapter.handleHookEvent({
    event: "pre_invocation",
    conversationId: "millis",
    timestamp: nowMs,
  });
  const millis = await adapter.getBrainState("millis");
  assert.equal(millis?.source, "hook");
  assert.equal(millis?.brain_active, true);
  await adapter.dispose();
});

test("rotated LS credentials are injected into agentapi and RPC calls", async () => {
  const agentEnvs: Array<Record<string, string | undefined>> = [];
  const rpc: Array<{ url: string; token: string }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    rpc.push({
      url,
      token: String(init?.headers?.["x-antigravity-csrf-token"] ?? ""),
    });
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: "Base" } } });
    }
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1111",
      ANTIGRAVITY_CSRF_TOKEN: "stale-token",
    },
    lsResolver: () => ({ address: "127.0.0.1:7777", token: "rotated-token" }),
    execAgentApi: async (_args, options) => {
      agentEnvs.push({ ...(options?.env ?? {}) });
      return "{}";
    },
    fetchImpl,
    titleDebounceMs: 0,
  });
  try {
    await adapter.sendWakeMessage({ conversationId: "c-1", message: "hello" });
    assert.equal(agentEnvs[0].ANTIGRAVITY_LS_ADDRESS, "http://127.0.0.1:7777");
    assert.equal(agentEnvs[0].ANTIGRAVITY_CSRF_TOKEN, "rotated-token");

    await adapter.updateSidebarTitle("c-1", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(rpc[0].url, "http://127.0.0.1:7777/product.v1.ConversationService/GetConversation");
    assert.equal(rpc[0].token, "rotated-token");
    assert.equal(
      rpc[1].url,
      "http://127.0.0.1:7777/product.v1.ConversationService/UpdateConversation",
    );
    assert.equal(rpc[1].token, "rotated-token");
  } finally {
    await adapter.dispose();
  }
});

test("agentapi flags use equals form and -- guard dash-prefixed positionals", async () => {
  const calls: string[][] = [];
  const adapter = new AgyHostAdapter({
    env: {},
    lsResolver: () => null,
    execAgentApi: async (args) => {
      calls.push(args);
      return "{}";
    },
  });
  try {
    await adapter.sendWakeMessage({
      conversationId: "-conversation",
      message: "-please do not parse this",
      title: "Wake",
    });
    assert.deepEqual(calls[0], [
      "send-message",
      "--title=Wake",
      "--",
      "-conversation",
      "-please do not parse this",
    ]);

    await adapter.startConversation({
      message: "--help",
      model: "pro",
      title: "Start",
    });
    assert.deepEqual(calls[1], [
      "new-conversation",
      "--model=pro",
      "--title=Start",
      "--",
      "--help",
    ]);
  } finally {
    await adapter.dispose();
  }
});

test("sidebar title precedence: running > unresolved failure > pending bell > clean", async () => {
  const titles: string[] = [];
  let currentTitle = "Base title";
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: currentTitle } } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string };
    };
    currentTitle = String(body.annotations?.title ?? "");
    titles.push(currentTitle);
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9002",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    titleDebounceMs: 0,
  });
  try {
    // Running wins even when a failure and a pending notification coexist.
    await adapter.updateSidebarTitle("c-1", {
      runningCount: 1,
      failedCount: 1,
      pendingCount: 1,
    });
    await adapter.flushSidebarTitles();
    assert.deepEqual(titles, ["⚡ Base title"]);

    // No active work: the unresolved failure is the louder badge.
    await adapter.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 1,
      pendingCount: 1,
    });
    await adapter.flushSidebarTitles();
    assert.deepEqual(titles, ["⚡ Base title", "🔴 Base title"]);

    // No live failure: pending completion shows the calm bell.
    await adapter.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 0,
      pendingCount: 1,
    });
    await adapter.flushSidebarTitles();
    assert.deepEqual(titles, ["⚡ Base title", "🔴 Base title", "🔔 Base title"]);

    // Everything settled: the original title is restored.
    await adapter.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 0,
      pendingCount: 0,
    });
    await adapter.flushSidebarTitles();
    assert.deepEqual(titles, [
      "⚡ Base title",
      "🔴 Base title",
      "🔔 Base title",
      "Base title",
    ]);
  } finally {
    adapter.dispose();
  }
});

test("clearSidebarTitles cancels a queued update so it cannot re-add a prefix", async () => {
  vi.useFakeTimers();
  const titles: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: "Base title" } } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string };
    };
    titles.push(String(body.annotations?.title ?? ""));
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9003",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    titleDebounceMs: 40,
  });
  try {
    await adapter.updateSidebarTitle("c-1", { runningCount: 1, failedCount: 0 });
    await adapter.clearSidebarTitles(["c-1"]);
    await advance(120);
    assert.deepEqual(titles, [], "the canceled timer must not write a stale prefix");
  } finally {
    adapter.dispose();
  }
});

test("legacy symbols prefix hydrates cleanly into single emoji prefix set and clears to bare title", async () => {
  const titles: string[] = [];
  let currentTitle = "◉ Base title";
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: currentTitle } } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string };
    };
    currentTitle = String(body.annotations?.title ?? "");
    titles.push(currentTitle);
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9015",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    fetchImpl,
    titleDebounceMs: 0,
  });
  try {
    // Hydrates from legacy ◉ prefix and transitions to failed (🔴) without stacking.
    await adapter.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 1,
    });
    await adapter.flushSidebarTitles();
    // Pending keeps the bell prefix (🔔).
    await adapter.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 0,
      pendingCount: 1,
    });
    await adapter.flushSidebarTitles();
    // Running uses ⚡ then settling restores bare base title.
    await adapter.updateSidebarTitle("c-1", {
      runningCount: 1,
      failedCount: 0,
    });
    await adapter.flushSidebarTitles();
    await adapter.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 0,
      pendingCount: 0,
    });
    await adapter.flushSidebarTitles();

    assert.deepEqual(titles, [
      "🔴 Base title",
      "🔔 Base title",
      "⚡ Base title",
      "Base title",
    ]);
  } finally {
    adapter.dispose();
  }
});

test("in-memory hook idle expires after 2s and falls back to LS RPC without spoofing source", async () => {
  let currentNow = 1_700_000_000_000;
  let rpcCalls = 0;
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9015",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    now: () => currentNow,
    brainCacheTtlMs: 2_000,
    fetchImpl: async () => {
      rpcCalls += 1;
      return response({ state: { runState: "RUN_STATE_RUNNING" } });
    },
  });
  try {
    await adapter.handleHookEvent({
      event: "stop",
      conversationId: "c-idle-expire",
      timestamp: currentNow,
    });
    const immediate = await adapter.getBrainState("c-idle-expire");
    assert.equal(immediate?.brain_active, false);
    assert.equal(immediate?.source, "hook");
    assert.equal(rpcCalls, 0);

    // After 2.5s the short-lived hook:idle window expires and LS RPC is queried.
    currentNow += 2_500;
    const afterExpiry = await adapter.getBrainState("c-idle-expire");
    assert.equal(rpcCalls, 1);
    assert.equal(afterExpiry?.brain_active, true);
    assert.equal(afterExpiry?.source, "ls_rpc");
  } finally {
    await adapter.dispose();
  }
});

test("declarative HostCapabilities reflect agy, generic, and fallback adapters", () => {
  const agy = new AgyHostAdapter({ env: {} });
  const generic = new GenericHostAdapter();

  assert.deepEqual(agy.capabilities, {
    supportsSidecar: true,
    supportsNativeWake: true,
    supportsContextTelemetry: true,
    supportsSidebarTitle: true,
    supportsHookInjection: true,
  });
  assert.equal(agy.capabilities, AGY_HOST_CAPABILITIES);
  assert.deepEqual(getHostCapabilities(agy), AGY_HOST_CAPABILITIES);

  assert.deepEqual(generic.capabilities, {
    supportsSidecar: false,
    supportsNativeWake: false,
    supportsContextTelemetry: false,
    supportsSidebarTitle: false,
    supportsHookInjection: false,
  });
  assert.equal(generic.capabilities, GENERIC_HOST_CAPABILITIES);
  assert.deepEqual(getHostCapabilities(generic), DEFAULT_HOST_CAPABILITIES);

  // Minimal mock adapter omitting `capabilities` remains valid and defaults to false.
  const minimalMock: HostAdapter = {
    name: "generic",
    isAvailable: () => true,
    sendWakeMessage: async () => ({ ok: false, via: "noop" }),
    updateSidebarTitle: async () => {},
    getBrainState: async () => null,
    handleHookEvent: async () => {},
    dispose: () => {},
  };
  assert.deepEqual(getHostCapabilities(minimalMock), DEFAULT_HOST_CAPABILITIES);
  assert.deepEqual(getHostCapabilities(null), DEFAULT_HOST_CAPABILITIES);
  assert.deepEqual(getHostCapabilities(undefined), DEFAULT_HOST_CAPABILITIES);

  assert.deepEqual(
    createHostAdapter({ env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1" } }).capabilities,
    AGY_HOST_CAPABILITIES,
  );
  assert.deepEqual(
    createHostAdapter({ env: {} }).capabilities,
    GENERIC_HOST_CAPABILITIES,
  );

  agy.dispose();
  generic.dispose();
});

test("manual removal of 🔴 persists across Daemon restarts and only a brand-new failure re-lights 🔴", async () => {
  const stateDir = tmp("brawn-sidebar-ack-");
  let currentTitle = "Base title";
  const updates: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: currentTitle } } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string };
    };
    currentTitle = String(body.annotations?.title ?? "");
    updates.push(currentTitle);
    return response({});
  };
  const env = {
    ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9020",
    ANTIGRAVITY_CSRF_TOKEN: "csrf",
  };
  const adapter1 = new AgyHostAdapter({
    env,
    stateDir,
    fetchImpl,
    titleDebounceMs: 0,
  });
  let adapter2: AgyHostAdapter | null = null;
  try {
    // Brawn stamps 🔴 for job-1.
    await adapter1.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 1,
      failedJobIds: ["job-1"],
      needsAttention: true,
    });
    await adapter1.flushSidebarTitles();
    assert.equal(currentTitle, "🔴 Base title");
    assert.equal(readConversationState("c-1", stateDir).sidebar_last_prefix, "🔴 ");

    // User manually strips 🔴 from the conversation title.
    currentTitle = "Base title";
    await adapter1.dispose();

    // Fresh adapter (simulating Daemon restart) detects manual removal and does NOT re-stamp 🔴.
    adapter2 = new AgyHostAdapter({
      env,
      stateDir,
      fetchImpl,
      titleDebounceMs: 0,
    });
    await adapter2.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 1,
      failedJobIds: ["job-1"],
      needsAttention: true,
    });
    await adapter2.flushSidebarTitles();
    assert.equal(currentTitle, "Base title");
    assert.deepEqual(updates, ["🔴 Base title"]);
    const persisted = readConversationState("c-1", stateDir);
    assert.equal(persisted.sidebar_last_prefix, "");
    assert.deepEqual(persisted.sidebar_acked_failed_ids, ["job-1"]);

    // Brand-new failure job-2 lights 🔴 again.
    await adapter2.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 2,
      failedJobIds: ["job-1", "job-2"],
      needsAttention: true,
    });
    await adapter2.flushSidebarTitles();
    assert.equal(currentTitle, "🔴 Base title");
    assert.deepEqual(updates, ["🔴 Base title", "🔴 Base title"]);
  } finally {
    await adapter1.dispose();
    if (adapter2) await adapter2.dispose();
    cleanup(stateDir);
  }
});

test("stateful sidebar ownership preserves user emoji and only strips Brawn's recorded prefix", async () => {
  const stateDir = tmp("brawn-sidebar-ownership-");
  let currentTitle = "🔴 紧急修复";
  const updates: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: currentTitle } } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string };
    };
    currentTitle = String(body.annotations?.title ?? "");
    updates.push(currentTitle);
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9022",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    stateDir,
    fetchImpl,
    titleDebounceMs: 0,
  });
  try {
    await adapter.updateSidebarTitle("c-ownership", { runningCount: 0, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(currentTitle, "🔴 紧急修复");
    assert.deepEqual(updates, []);

    await adapter.updateSidebarTitle("c-ownership", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(currentTitle, "⚡ 🔴 紧急修复");

    await adapter.updateSidebarTitle("c-ownership", { runningCount: 0, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(currentTitle, "🔴 紧急修复");

    await adapter.updateSidebarTitle("c-ownership", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    currentTitle = "🔴 紧急修复";
    await adapter.updateSidebarTitle("c-ownership", { runningCount: 0, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(currentTitle, "🔴 紧急修复");
    assert.deepEqual(updates, [
      "⚡ 🔴 紧急修复",
      "🔴 紧急修复",
      "⚡ 🔴 紧急修复",
    ]);
  } finally {
    await adapter.dispose();
    cleanup(stateDir);
  }
});

test("fresh stateful adapter discovers persisted Brawn-owned decorations", () => {
  const stateDir = tmp("brawn-sidebar-discovery-");
  try {
    mergeConversationState("c-stale", stateDir, {
      conversation_id: "c-stale",
      sidebar_last_prefix: "🔴 ",
    });
    mergeConversationState("c-clean", stateDir, {
      conversation_id: "c-clean",
      sidebar_last_prefix: "",
    });
    const adapter = new AgyHostAdapter({ env: {}, stateDir });
    try {
      assert.deepEqual(adapter.listDecoratedConversations(), ["c-stale"]);
    } finally {
      adapter.dispose();
    }
  } finally {
    cleanup(stateDir);
  }
});

test("clearSidebarTitles persists clean prefix and does not falsely ack unresolved failures", async () => {
  const stateDir = tmp("brawn-sidebar-clear-");
  let currentTitle = "Base title";
  const updates: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      return response({ conversation: { annotations: { title: currentTitle } } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: { title?: string };
    };
    currentTitle = String(body.annotations?.title ?? "");
    updates.push(currentTitle);
    return response({});
  };
  const env = {
    ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9021",
    ANTIGRAVITY_CSRF_TOKEN: "csrf",
  };
  const adapter1 = new AgyHostAdapter({
    env,
    stateDir,
    fetchImpl,
    titleDebounceMs: 0,
  });
  let adapter2: AgyHostAdapter | null = null;
  try {
    await adapter1.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 1,
      failedJobIds: ["job-1"],
      needsAttention: true,
    });
    await adapter1.flushSidebarTitles();
    assert.equal(currentTitle, "🔴 Base title");

    // Intentionally clearing titles (e.g., setting disabled) must not ack job-1.
    await adapter1.clearSidebarTitles(["c-1"]);
    assert.equal(currentTitle, "Base title");
    const afterClear = readConversationState("c-1", stateDir);
    assert.equal(afterClear.sidebar_last_prefix, "");
    assert.equal(afterClear.sidebar_acked_failed_ids, undefined);
    await adapter1.dispose();

    // Re-enabling on a fresh adapter still lights 🔴 for job-1.
    adapter2 = new AgyHostAdapter({
      env,
      stateDir,
      fetchImpl,
      titleDebounceMs: 0,
    });
    await adapter2.updateSidebarTitle("c-1", {
      runningCount: 0,
      failedCount: 1,
      failedJobIds: ["job-1"],
      needsAttention: true,
    });
    await adapter2.flushSidebarTitles();
    assert.equal(currentTitle, "🔴 Base title");
    assert.deepEqual(updates, ["🔴 Base title", "Base title", "🔴 Base title"]);
  } finally {
    await adapter1.dispose();
    if (adapter2) await adapter2.dispose();
    cleanup(stateDir);
  }
});

test("HostAdapter injection decouples JobManager, dispatch, path_rules, and ContextMonitor, and createHostAdapter supports future hosts", async () => {
  const root = tmp("brawn-host-adapter-decouple-");
  const stateDir = path.join(root, "state");
  const projectDir = path.join(root, "project");
  const hostDataDir = path.join(root, "codex-host-data");
  const customArtifactDir = path.join(hostDataDir, "artifacts");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(customArtifactDir, { recursive: true });

  let originCalls = 0;
  let transcriptCalls = 0;
  const customAdapter: HostAdapter = {
    name: "codex",
    isAvailable: () => true,
    resolveDataDir: () => hostDataDir,
    getTranscriptPath: (conversationId, dataDir) => {
      transcriptCalls += 1;
      return path.join(dataDir ?? hostDataDir, "transcripts", `${conversationId}.jsonl`);
    },
    isHostArtifactPath: (candidatePath) =>
      candidatePath.replace(/\\/g, "/").startsWith(customArtifactDir.replace(/\\/g, "/")),
    resolveArtifactRoots: () => [customArtifactDir],
    captureOriginContext: (opts) => {
      originCalls += 1;
      return {
        pid: 4242,
        http_port: 19999,
        https_port: null,
        hub_file: null,
        ls_version: "codex-host",
        project_id: String(opts?.projectRoot ?? ""),
        workspace: String(opts?.projectRoot ?? ""),
        captured_at: 123,
      };
    },
    sendWakeMessage: async () => ({ ok: true, via: "codex" }),
    updateSidebarTitle: async () => {},
    getBrainState: async () => null,
    handleHookEvent: async () => {},
    dispose: () => {},
  };

  try {
    // 1. Extensible createHostAdapter: unregistered future host falls back cleanly, registered host resolves.
    assert.equal(createHostAdapter({ host: "unknown-future-host", env: {} }).name, "generic");
    registerHostAdapterFactory("codex", () => customAdapter);
    assert.equal(createHostAdapter({ host: "codex", env: {} }), customAdapter);

    // 2. JobManager + dispatch route dataDir & origin capture through injected HostAdapter.
    const manager = new JobManager(stateDir, {
      hostAdapter: customAdapter,
      env: { ...process.env },
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    assert.equal(manager.appDataDir, hostDataDir);
    const dispatched = await manager.dispatchTask({
      executor: "codex",
      prompt: "noop",
      cwd: projectDir,
      useWorktree: false,
    });
    await manager.waitOrPoll([String(dispatched.job_id)], 5, 20);
    const meta = manager.loadMeta(String(dispatched.job_id));
    assert.equal(originCalls, 1);
    assert.equal(meta.origin_ls?.ls_version, "codex-host");
    assert.equal(meta.origin_ls?.pid, 4242);

    // 3. ContextMonitor routes dataDir & transcript path through injected HostAdapter,
    //    and reuses JobManager's index without populating _jobMetaCache.
    const monitor = new ContextMonitor({
      stateDir,
      jobManager: manager,
      hostAdapter: customAdapter,
    });
    assert.equal(monitor.antigravityDir, hostDataDir);
    monitor.sessionUsage("conv-codex-1");
    assert.equal(transcriptCalls, 1);
    monitor.snapshot();
    assert.equal(monitor.state._jobMetaCache.size, 0);

    // 4. guard/path_rules routes artifact allowlist through injected HostAdapter.
    setSessionOrchestrationMode("conv-guard-1", stateDir, true);
    setGuardHostAdapter(customAdapter);
    const guardEnv = { BRAWN_STATE_DIR: stateDir, BRAWN_STRICT_DELEGATE: "1" };
    const allowedCustom = checkEdit(
      { Path: path.join(customArtifactDir, "note.ts") },
      { conversationId: "conv-guard-1" },
      guardEnv,
      "write_file",
    );
    assert.equal(allowedCustom, null);
    const deniedAgyBrain = checkEdit(
      { Path: "/home/tester/.gemini/antigravity/brain/abc/fix.ts" },
      { conversationId: "conv-guard-1" },
      guardEnv,
      "write_file",
    );
    assert.equal(deniedAgyBrain?.decision, "deny");
    manager.dispose();
  } finally {
    setGuardHostAdapter(null);
    registerHostAdapterFactory("codex", (opts) => new CodexHostAdapter(opts));
    cleanup(root);
  }
});

test("getDefaultHostAdapter respects BRAWN_HOST and env switching without stale AGY caching", () => {
  assert.equal(resolveHostKind({ BRAWN_HOST: "generic", ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:4321" }), "generic");
  assert.equal(resolveHostKind({}), "generic");
  assert.equal(resolveHostKind({ ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:4321" }), "agy");
  assert.equal(resolveHostKind({ BRAWN_HOST: "agy" }), "agy");

  const agy = getDefaultHostAdapter({ BRAWN_HOST: "agy" });
  assert.equal(agy.name, "agy");
  assert.ok(agy instanceof AgyHostAdapter);

  const genericExplicit = getDefaultHostAdapter({
    BRAWN_HOST: "generic",
    ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:4321",
  });
  assert.equal(genericExplicit.name, "generic");
  assert.ok(genericExplicit instanceof GenericHostAdapter);

  const genericEmpty = getDefaultHostAdapter({});
  assert.equal(genericEmpty.name, "generic");
  assert.ok(genericEmpty instanceof GenericHostAdapter);

  const agyDetected = getDefaultHostAdapter({ ANTIGRAVITY_SIDECAR_WEB_PORT: "62044" });
  assert.equal(agyDetected.name, "agy");
  assert.ok(agyDetected instanceof AgyHostAdapter);

  // (a) registerHostAdapterFactory("generic", ...) takes effect immediately on getDefaultHostAdapter().
  const customGeneric = new GenericHostAdapter();
  try {
    registerHostAdapterFactory("generic", () => customGeneric);
    assert.equal(getDefaultHostAdapter({ BRAWN_HOST: "generic" }), customGeneric);
    assert.equal(getDefaultHostAdapter({}), customGeneric);
  } finally {
    registerHostAdapterFactory("generic", () => new GenericHostAdapter());
  }

  // (b) Live process.env mutations are reflected on subsequent getDefaultHostAdapter() calls.
  const prevBrawnHost = process.env.BRAWN_HOST;
  const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevSidecarPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  const prevAgentApiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const prevConvId = process.env.ANTIGRAVITY_CONVERSATION_ID;
  try {
    delete process.env.BRAWN_HOST;
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
    delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
    delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    assert.equal(getDefaultHostAdapter().name, "generic");

    process.env.ANTIGRAVITY_LS_ADDRESS = "127.0.0.1:44444";
    const agyFromEnv = getDefaultHostAdapter();
    assert.equal(agyFromEnv.name, "agy");
    assert.equal(agyFromEnv.isAvailable(), true);

    process.env.BRAWN_HOST = "generic";
    assert.equal(getDefaultHostAdapter().name, "generic");
  } finally {
    if (prevBrawnHost === undefined) delete process.env.BRAWN_HOST;
    else process.env.BRAWN_HOST = prevBrawnHost;
    if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
    if (prevSidecarPort === undefined) delete process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
    else process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = prevSidecarPort;
    if (prevAgentApiExe === undefined) delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
    else process.env.ANTIGRAVITY_AGENTAPI_EXE = prevAgentApiExe;
    if (prevConvId === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevConvId;
  }
});

test("buildCockpitState and /api/actions/report-pending isolate GenericHostAdapter from AGY paths and hubs", async () => {
  const root = tmp();
  const stateDir = path.join(root, "state");
  const agyDir = path.join(root, "agy");
  const conversationId = "cccccccc-3333-4333-8333-333333333333";
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    // Seed an AGY-shaped pending transcript AND a live AGY hub descriptor under agyDir.
    const transcriptPath = path.join(
      agyDir,
      "brain",
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "working" })}\n`,
      "utf8",
    );
    fs.mkdirSync(path.join(agyDir, "daemon"), { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, "daemon", "hub_55555.json"),
      JSON.stringify({ pid: process.pid, httpPort: 55555, csrfToken: "leak-csrf" }),
      "utf8",
    );

    const generic = new GenericHostAdapter();
    const manager = new JobManager(stateDir, {
      env: { BRAWN_HOST: "generic" },
      hostAdapter: generic,
      appDataDir: agyDir,
    });
    const monitor = new ContextMonitor({
      stateDir,
      jobManager: manager,
      hostAdapter: generic,
      antigravityDir: agyDir,
      supportsContextTelemetry: true,
    });

    // 1. Even with supportsContextTelemetry forced true, GenericHostAdapter must not read AGY transcripts.
    const cockpit = buildCockpitState(manager, monitor, {
      conversationId,
      supportsContextTelemetry: true,
      hostAdapter: generic,
    });
    assert.equal(cockpit.brain.brain_active, false);
    assert.equal(cockpit.brain.source, "none");

    // 2. POST /api/actions/report-pending routes through deps.adapter (GenericHostAdapter) and never discovers AGY hubs.
    addPendingCompletion(stateDir, {
      id: "pend-generic-1",
      job_id: "job-generic-1",
      conversation_id: conversationId,
      batch_id: null,
      task_title: "Generic pending",
      status: "completed",
      summary: "done",
      message: "[Brawn] done",
      created_at: nowSec - 10,
      wake_deferred_at: nowSec - 5,
      wake_deferred_reason: "user_moved_on",
      confirmed_at: null,
      confirmed_by: null,
      hold_manual: false,
      hold_reason: null,
      auto_return_at: null,
    });
    const srv = createDaemonServer({
      manager,
      monitor,
      adapter: generic,
      mode: "standalone",
      token: "generic-route-token",
    });
    const bound = await srv.start(0);
    try {
      const response = await fetch(`${bound.url}/api/actions/report-pending`, {
        method: "POST",
        headers: {
          Authorization: "Bearer generic-route-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ conversation_id: conversationId, pending_id: "pend-generic-1" }),
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as { ok: boolean; detail: string };
      assert.equal(body.ok, false);
      assert.match(body.detail, /no_live_hub/);
    } finally {
      await srv.stop();
      manager.dispose();
    }
  } finally {
    cleanup(root);
  }
});

test("GenericHostAdapter context monitor, doctor, and capabilities never probe AGY dirs or agentapi", async () => {
  const root = tmp("brawn-generic-isolation-");
  const homeDir = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const agyDir = path.join(homeDir, ".gemini", "antigravity");
  const conversationId = "dddddddd-4444-4444-8444-444444444444";
  try {
    // Seed every AGY artifact surface under homeDir: transcript, annotation pbtxt,
    // knowledge, MCP schema, hub_*.json, and bundled agentapi binary.
    const transcriptPath = path.join(
      agyDir,
      "brain",
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 0,
        type: "PLANNER_RESPONSE",
        model: "gemini-3-pro",
        input_tokens: 5000,
        cache_read_tokens: 2000,
        output_tokens: 400,
        content: "hello",
      })}\n`,
      "utf8",
    );
    fs.mkdirSync(path.join(agyDir, "annotations"), { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, "annotations", `${conversationId}.pbtxt`),
      'title: "Should Not Be Read"\n',
      "utf8",
    );
    fs.mkdirSync(path.join(agyDir, "knowledge"), { recursive: true });
    fs.writeFileSync(path.join(agyDir, "knowledge", "secret.md"), "# Secret\n", "utf8");
    fs.mkdirSync(path.join(agyDir, "mcp", "srv"), { recursive: true });
    fs.writeFileSync(path.join(agyDir, "mcp", "srv", "tool.json"), '{"name":"tool"}', "utf8");
    fs.mkdirSync(path.join(agyDir, "daemon"), { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, "daemon", "hub_61234.json"),
      JSON.stringify({ pid: process.pid, httpPort: 61234, csrfToken: "csrf-leak" }),
      "utf8",
    );
    fs.mkdirSync(path.join(agyDir, "bin"), { recursive: true });
    fs.writeFileSync(path.join(agyDir, "bin", "agentapi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.mkdirSync(stateDir, { recursive: true });

    const generic = new GenericHostAdapter();
    const env = {
      HOME: homeDir,
      PATH: path.join(root, "empty-bin"),
      BRAWN_HOST: "generic",
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    };

    // 1. Capabilities probe never touches bundled agentapi.
    const caps = await probeEnvironmentCapabilities({
      env,
      homeDir,
      stateDir,
      hostAdapter: generic,
      cache: new Map(),
      forceRefresh: true,
    });
    assert.equal(caps.agentapi, false);

    // 2. Doctor never probes AGY daemon/hub_*.json.
    const doctor = await getDoctorSnapshotAsync({
      forceRefresh: true,
      stateDir,
      env,
      homeDir,
      hostAdapter: generic,
      cache: new Map(),
      getCapabilities: () => caps,
      getGitVersion: () => "git version 2.43.0",
      getSqliteMode: () => "node:sqlite",
      getStorage: () => ({ totalBytes: 0, jobsCount: 0, orphanWorktreesCount: 0 }),
      isDataDirWritable: () => true,
    });
    assert.equal(doctor.wake_status, "unavailable");
    assert.match(doctor.wake_detail, /unsupported/i);

    // 3. ContextMonitor never scans AGY transcripts, pbtxt annotations, MCP schemas, or knowledge.
    const monitor = new ContextMonitor({
      stateDir,
      hostAdapter: generic,
      antigravityDir: agyDir,
      supportsContextTelemetry: true,
      env,
    });
    const snapshot = monitor.snapshot(conversationId);
    assert.deepEqual(snapshot.conversations, []);
    assert.equal(snapshot.active_conversation_id, null);
    assert.equal(snapshot.context.total_used_tokens, 0);
    assert.equal(snapshot.context.details.mcp_tools.total_count, 0);
    assert.equal(snapshot.context.details.memory_files.total_count, 0);
    assert.equal(monitor.sessionUsage(conversationId).has_data, false);
  } finally {
    cleanup(root);
  }
});

test("AGY hook protocol codec round-trips cascadeId, USER_REQUEST, injectSteps, and sidecar:// pill cleanly", () => {
  const preInv = agyHookProtocol.decodeEvent({
    hookEventName: "PreInvocation",
    cascadeId: "eeeeeeee-5555-4555-8555-555555555555",
    invocationNum: 0,
    prompt: "<USER_REQUEST>\n  /brawn fix tests\n</USER_REQUEST>",
    artifactDirectoryPath: "/tmp/agy/brain/eeeeeeee-5555-4555-8555-555555555555",
  });
  assert.equal(preInv.kind, "pre_invocation");
  assert.equal(preInv.conversationId, "eeeeeeee-5555-4555-8555-555555555555");
  assert.equal(agyHookProtocol.unwrapUserPrompt(preInv.promptTexts[0] ?? ""), "/brawn fix tests");
  assert.equal(agyHookProtocol.panelPillMarkdown(), AGY_PANEL_PILL_MARKDOWN);
  assert.match(agyHookProtocol.panelPillMarkdown() ?? "", /sidecar:\/\/brawn\/cockpit\//);

  const encodedInject = agyHookProtocol.encodeDecision({
    kind: "inject",
    steps: [
      { systemMessage: "Brief" },
      { systemMessage: "", userMarkdown: AGY_PANEL_PILL_MARKDOWN },
    ],
  });
  assert.deepEqual(encodedInject, {
    injectSteps: [
      { systemMessage: { systemMessage: "Brief" } },
      {
        systemMessage: {
          systemMessage: "",
          metadata: { user_markdown: AGY_PANEL_PILL_MARKDOWN },
        },
      },
    ],
  });

  const stopEvent = agyHookProtocol.decodeEvent({
    hookEventName: "Stop",
    cascade_id: "ffffffff-6666-4666-8666-666666666666",
    fullyIdle: true,
    terminationReason: "end_turn",
  });
  assert.equal(stopEvent.kind, "stop");
  assert.equal(stopEvent.conversationId, "ffffffff-6666-4666-8666-666666666666");
  assert.equal(stopEvent.fullyIdle, true);
  assert.deepEqual(agyHookProtocol.encodeDecision({ kind: "empty" }), {});
  assert.deepEqual(
    agyHookProtocol.encodeDecision({ kind: "deny", reason: "blocked" }),
    { decision: "deny", reason: "blocked" },
  );

  // Generic hook protocol stays host-neutral: ignores AGY cascadeId, does not expose sidecar:// pill.
  const genericEvent = genericHookProtocol.decodeEvent({
    hookEventName: "PreInvocation",
    cascadeId: "eeeeeeee-5555-4555-8555-555555555555",
    prompt: "<USER_REQUEST>/brawn</USER_REQUEST>",
  });
  assert.equal(genericEvent.conversationId, "");
  assert.equal(genericHookProtocol.panelPillMarkdown(), null);
  assert.equal(genericHookProtocol.resolveTranscriptPath?.(genericEvent, {}), null);
});

test("setGuardHostAdapter(GenericHostAdapter) keeps hookConversationId and guard rules isolated from AGY cascadeId", () => {
  const stateDir = tmp("brawn-guard-generic-cascade-");
  const cascadeId = "12121212-3434-4567-89ab-121212121212";
  try {
    setSessionOrchestrationMode(cascadeId, stateDir, true);
    setGuardHostAdapter(new GenericHostAdapter());
    const env = { BRAWN_STATE_DIR: stateDir, BRAWN_STRICT_DELEGATE: "1" };
    const cascadePayload = {
      hookEventName: "PreToolUse",
      cascadeId,
      toolCall: { name: "write_file", args: { Path: "/repo/src/app.ts" } },
    };

    // hookConversationId honors injected GenericHostAdapter and ignores AGY-only cascadeId.
    assert.equal(hookConversationId(cascadePayload, env), "");
    // checkEdit sees no active conversation for AGY-only cascadeId under GenericHostAdapter.
    assert.equal(
      checkEdit({ Path: "/repo/src/app.ts" }, cascadePayload, env, "write_file"),
      null,
    );
    // dispatch_task with AGY-only cascadeId must not activate orchestration under GenericHostAdapter.
    const freshCascadeId = "34343434-5656-4789-89ab-343434343434";
    evaluateHook(
      {
        hookEventName: "PreToolUse",
        cascadeId: freshCascadeId,
        toolCall: { name: "dispatch_task", args: { prompt: "noop" } },
      },
      env,
    );
    assert.equal(isSessionOrchestrationActive(freshCascadeId, stateDir, env), false);
  } finally {
    setGuardHostAdapter(null);
    cleanup(stateDir);
  }
});

test("sidebar title refresh preserves manual user renames and annotation edits across transitions and clearSidebarTitles", async () => {
  const stateDir = tmp("brawn-sidebar-rename-");
  let liveAnnotations: Record<string, unknown> = {
    title: "Initial title",
    pinned: false,
    tags: ["alpha"],
  };
  let getCalls = 0;
  const writes: Array<Record<string, unknown>> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("GetConversation")) {
      getCalls += 1;
      return response({ conversation: { annotations: { ...liveAnnotations } } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      annotations?: Record<string, unknown>;
    };
    liveAnnotations = { ...(body.annotations ?? {}) };
    writes.push({ ...liveAnnotations });
    return response({});
  };
  const adapter = new AgyHostAdapter({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9025",
      ANTIGRAVITY_CSRF_TOKEN: "csrf",
    },
    stateDir,
    fetchImpl,
    titleDebounceMs: 0,
  });
  try {
    // 1. Stamp running prefix (⚡ ).
    await adapter.updateSidebarTitle("c-rename", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(liveAnnotations.title, "⚡ Initial title");
    assert.equal(getCalls, 1);

    // Steady-state no-op tick must NOT trigger an extra GetConversation call.
    await adapter.updateSidebarTitle("c-rename", { runningCount: 2, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(getCalls, 1);
    assert.equal(writes.length, 1);

    // 2. User manually renames + pins + edits tags while keeping ⚡ ; transitioning ⚡ -> idle preserves all live edits.
    liveAnnotations = { title: "⚡ Renamed during run", pinned: true, tags: ["alpha", "vip"] };
    await adapter.updateSidebarTitle("c-rename", { runningCount: 0, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.deepEqual(liveAnnotations, {
      title: "Renamed during run",
      pinned: true,
      tags: ["alpha", "vip"],
    });
    assert.equal(readConversationState("c-rename", stateDir).sidebar_last_prefix, "");

    // 3. Re-enter running, then user manually renames AND strips ⚡ ; transitioning ⚡ -> idle skips UpdateConversation and syncs persisted prefix.
    await adapter.updateSidebarTitle("c-rename", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(liveAnnotations.title, "⚡ Renamed during run");
    assert.equal(readConversationState("c-rename", stateDir).sidebar_last_prefix, "⚡ ");
    const writesBeforeManualStrip = writes.length;

    liveAnnotations = { title: "User stripped bolt", pinned: false, tags: ["manual"] };
    await adapter.updateSidebarTitle("c-rename", { runningCount: 0, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(writes.length, writesBeforeManualStrip, "skip redundant UpdateConversation when livePrefix === prefix");
    assert.equal(readConversationState("c-rename", stateDir).sidebar_last_prefix, "");

    // 4. Transition ⚡ -> 🔴 after manual rename + tag edit preserves live title and annotations.
    await adapter.updateSidebarTitle("c-rename", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(liveAnnotations.title, "⚡ User stripped bolt");

    liveAnnotations = { title: "⚡ Renamed before failure", pinned: true, tags: ["prod"] };
    await adapter.updateSidebarTitle("c-rename", {
      runningCount: 0,
      failedCount: 1,
      failedJobIds: ["job-fail-1"],
      needsAttention: true,
    });
    await adapter.flushSidebarTitles();
    assert.deepEqual(liveAnnotations, {
      title: "🔴 Renamed before failure",
      pinned: true,
      tags: ["prod"],
    });

    // 5. User manually removes 🔴 and renames; transitioning 🔴 -> ⚡ persists manual red ack and never re-stamps 🔴 for job-fail-1.
    liveAnnotations = { title: "Manually cleared red", pinned: true, tags: ["prod", "acked"] };
    await adapter.updateSidebarTitle("c-rename", {
      runningCount: 1,
      failedCount: 1,
      failedJobIds: ["job-fail-1"],
      needsAttention: true,
    });
    await adapter.flushSidebarTitles();
    assert.deepEqual(liveAnnotations, {
      title: "⚡ Manually cleared red",
      pinned: true,
      tags: ["prod", "acked"],
    });
    assert.deepEqual(readConversationState("c-rename", stateDir).sidebar_acked_failed_ids, [
      "job-fail-1",
    ]);

    // When running finishes with only acked job-fail-1 remaining, 🔴 is NOT re-stamped.
    await adapter.updateSidebarTitle("c-rename", {
      runningCount: 0,
      failedCount: 1,
      failedJobIds: ["job-fail-1"],
      needsAttention: true,
    });
    await adapter.flushSidebarTitles();
    assert.equal(liveAnnotations.title, "Manually cleared red");

    // 6. clearSidebarTitles refreshes live rename + annotations before stripping prefix.
    await adapter.updateSidebarTitle("c-rename", { runningCount: 1, failedCount: 0 });
    await adapter.flushSidebarTitles();
    assert.equal(liveAnnotations.title, "⚡ Manually cleared red");

    liveAnnotations = { title: "⚡ Renamed before clear", pinned: false, tags: ["final"] };
    await adapter.clearSidebarTitles(["c-rename"]);
    assert.deepEqual(liveAnnotations, {
      title: "Renamed before clear",
      pinned: false,
      tags: ["final"],
    });
    assert.equal(readConversationState("c-rename", stateDir).sidebar_last_prefix, "");
  } finally {
    await adapter.dispose();
    cleanup(stateDir);
  }
});
