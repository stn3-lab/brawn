import { beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PLUGIN_ROOT } from "../../tests/helpers/pluginRoot";
import { evaluateHookPayload } from "../../src/guard/hook_guard";
import { clearCapabilityCache } from "../../src/jobs/capabilities";
import {
  PANEL_PILL_MARKDOWN,
  writePanelPresence,
} from "../../src/shared/panel_pill";
import { updateUnifiedSettings } from "../../src/shared/settings";

const GUARD = path.join(PLUGIN_ROOT, "dist", "hook-guard.mjs");
const PILL = PANEL_PILL_MARKDOWN;
const CONVERSATION = "aaaaaaaa-1111-4111-8111-111111111111";
const OTHER = "bbbbbbbb-2222-4222-8222-222222222222";

beforeAll(() => {
  if (!fs.existsSync(GUARD)) {
    const result = spawnSync(
      process.execPath,
      [path.join(PLUGIN_ROOT, "scripts", "build.mjs")],
      { cwd: PLUGIN_ROOT, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  }
});

function tmp(prefix = "brawn-panel-pill-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

async function run(
  value: Record<string, unknown>,
  envOverrides: Record<string, string> = {},
): Promise<Record<string, any>> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BRAWN_DAEMON_MODE;
  delete env.BRAWN_AUTO_OPEN_PANEL;
  Object.assign(env, envOverrides);
  return evaluateHookPayload(value, env);
}

function runAsync(
  value: Record<string, unknown>,
  envOverrides: Record<string, string> = {},
): Promise<Record<string, any>> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BRAWN_DAEMON_MODE;
  delete env.BRAWN_AUTO_OPEN_PANEL;
  Object.assign(env, envOverrides);
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [GUARD],
      { encoding: "utf8", timeout: 20000, env },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`hook failed: ${error.message}\n${stderr}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout || "{}") as Record<string, any>);
        } catch {
          reject(new Error(`unparsable hook output: ${stdout}`));
        }
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify(value));
  });
}

function writeDeadDaemon(stateDir: string, mode: "sidecar" | "standalone"): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "daemon.json"),
    `${JSON.stringify({
      pid: process.pid + 1_000_000,
      port: 12345,
      token: "dead-daemon-token",
      mode,
      version: "0.2.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    })}\n`,
  );
}

function writeDaemonMode(stateDir: string, mode: "sidecar" | "standalone"): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "daemon.json"),
    `${JSON.stringify({
      pid: process.pid,
      port: 12345,
      token: "panel-pill-token",
      mode,
      version: "0.2.0",
      started_at: new Date().toISOString(),
      host_adapter: "agy",
    })}\n`,
  );
}

function writeConfig(stateDir: string, config: Record<string, unknown>): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    `${JSON.stringify(config)}\n`,
  );
}

function writeJob(
  stateDir: string,
  jobId: string,
  status: string,
  conversationId: string,
): void {
  const dir = path.join(stateDir, "jobs", jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "meta.json"),
    `${JSON.stringify({
      job_id: jobId,
      status,
      origin_conversation_id: conversationId,
    })}\n`,
  );
}

function preInvocation(
  conversationId: string,
  prompt = "continue",
): Record<string, any> {
  return {
    hookEventName: "PreInvocation",
    conversationId,
    prompt,
  };
}

function expectedPill(): Record<string, unknown> {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: { user_markdown: PILL },
        },
      },
    ],
  };
}

function makeFakeExecutable(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, process.platform === "win32" ? `${name}.cmd` : name);
  const script =
    process.platform === "win32"
      ? "@echo off\r\necho 1.0.0\r\n"
      : "#!/bin/sh\necho 1.0.0\n";
  fs.writeFileSync(target, script, { mode: 0o755 });
}

test("sidecar PreInvocation injects the pill whenever an active job exists and the panel is closed", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-aa11", "running", CONVERSATION);
    const env = { PLUGIN_DATA: stateDir };

    // Panel not open -> injects zero-token pill.
    const first = await run(preInvocation(CONVERSATION), env);
    assert.deepEqual(Object.keys(first), ["injectSteps"]);
    assert.deepEqual(first, expectedPill());

    // No one-shot lockout: if the panel is still closed on the next turn, pill still injects.
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), expectedPill());

    // Once panel_presence.json reports this conversation open, stay silent.
    writePanelPresence(stateDir, {
      clients: { [CONVERSATION]: 1 },
      total_clients: 1,
    });
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), {});

    // When the user closes the panel while the job is still running, pill resumes.
    writePanelPresence(stateDir, { clients: {}, total_clients: 0 });
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), expectedPill());

    // Once the job reaches a terminal state, stay silent even with panel closed.
    writeJob(stateDir, "dsh-101010-aa11", "completed", CONVERSATION);
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), {});
  } finally {
    cleanup(stateDir);
  }
});

test("CLI PreInvocation emits the sidecar pill when active job exists and panel is closed", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-cli1", "queued", CONVERSATION);
    const output = await runAsync(preInvocation(CONVERSATION), {
      PLUGIN_DATA: stateDir,
      BRAWN_DAEMON_MODE: "sidecar",
    });
    assert.deepEqual(output, expectedPill());
  } finally {
    cleanup(stateDir);
  }
});

test("stale panel_presence.json from a dead daemon_pid is ignored", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-dead", "running", CONVERSATION);
    writePanelPresence(
      stateDir,
      { clients: { [CONVERSATION]: 1 }, total_clients: 1 },
      { daemonPid: process.pid + 1_000_000 },
    );

    assert.deepEqual(
      await run(preInvocation(CONVERSATION), { PLUGIN_DATA: stateDir }),
      expectedPill(),
    );
  } finally {
    cleanup(stateDir);
  }
});

test("presence and running jobs are scoped per conversation", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-conv", "running", CONVERSATION);
    // Panel is open for OTHER, not for CONVERSATION.
    writePanelPresence(stateDir, {
      clients: { [OTHER]: 1 },
      total_clients: 1,
    });
    const env = { PLUGIN_DATA: stateDir };

    // OTHER has no active job -> silent.
    assert.deepEqual(await run(preInvocation(OTHER), env), {});
    // CONVERSATION has an active job and is NOT open -> injects pill.
    assert.deepEqual(await run(preInvocation(CONVERSATION), env), expectedPill());
  } finally {
    cleanup(stateDir);
  }
});

test("BRAWN_AUTO_OPEN_PANEL=0 and standalone mode suppress the sidecar pill", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-off1", "running", CONVERSATION);

    assert.deepEqual(
      await run(preInvocation(CONVERSATION), {
        PLUGIN_DATA: stateDir,
        BRAWN_AUTO_OPEN_PANEL: "0",
      }),
      {},
    );

    writeDaemonMode(stateDir, "standalone");
    assert.deepEqual(
      await run(preInvocation(CONVERSATION), { PLUGIN_DATA: stateDir }),
      {},
    );
  } finally {
    cleanup(stateDir);
  }
});

test("legacy auto_open_panel=false in config.json does not suppress the presence-aware sidecar pill", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    writeConfig(stateDir, { auto_open_panel: false });
    writeJob(stateDir, "dsh-101010-cfg1", "running", CONVERSATION);

    assert.deepEqual(
      await run(preInvocation(CONVERSATION), { PLUGIN_DATA: stateDir }),
      expectedPill(),
    );
  } finally {
    cleanup(stateDir);
  }
});

test("safe non-UUID conversation ids work and unsafe ids never inject", async () => {
  const stateDir = tmp();
  try {
    writeDaemonMode(stateDir, "sidecar");
    const safeId = "session_42";
    writeJob(stateDir, "dsh-101010-safe", "running", safeId);
    const env = { PLUGIN_DATA: stateDir };

    assert.deepEqual(await run(preInvocation(safeId), env), expectedPill());
    assert.deepEqual(await run(preInvocation("../escape"), env), {});
  } finally {
    cleanup(stateDir);
  }
});

test("a stale daemon.json from a dead PID never injects unless BRAWN_DAEMON_MODE overrides it", async () => {
  const stateDir = tmp();
  try {
    writeDeadDaemon(stateDir, "sidecar");
    writeJob(stateDir, "dsh-101010-stale", "running", CONVERSATION);

    assert.deepEqual(
      await run(preInvocation(CONVERSATION), { PLUGIN_DATA: stateDir }),
      {},
    );
    assert.deepEqual(
      await run(preInvocation(CONVERSATION), {
        PLUGIN_DATA: stateDir,
        BRAWN_DAEMON_MODE: "sidecar",
      }),
      expectedPill(),
    );
  } finally {
    cleanup(stateDir);
  }
});

test("bare /brawn injects brief first-run guidance + sidecar pill, while /brawn <task> skips onboarding chatter", async () => {
  const stateDirTask = tmp("brawn-slash-task-");
  const stateDirBare = tmp("brawn-slash-bare-");
  const binDir = tmp("brawn-slash-bin-");
  const emptyHome = tmp("brawn-slash-home-");
  try {
    clearCapabilityCache();
    makeFakeExecutable(binDir, "codex");

    for (const dir of [stateDirTask, stateDirBare]) {
      writeDaemonMode(dir, "sidecar");
      updateUnifiedSettings(
        dir,
        { default_executor: "codex", disabled_executors: ["dsh", "claude", "agy"] },
        { env: {} },
      );
    }

    const baseEnv = {
      PATH: binDir,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    };

    // `/brawn fix tests` (task attached) must NOT inject chat onboarding chatter.
    const withTask = await run(preInvocation(CONVERSATION, "/brawn fix tests"), {
      ...baseEnv,
      PLUGIN_DATA: stateDirTask,
    });
    const taskTexts = (withTask.injectSteps ?? []).map(
      (step: any) => step.systemMessage?.systemMessage ?? "",
    );
    assert.ok(
      taskTexts.every((text: string) => !text.includes("[Brawn First-Run Onboarding]")),
      `task-attached /brawn must not inject onboarding chatter: ${JSON.stringify(withTask)}`,
    );

    // Bare `/brawn` gets brief first-run guidance + clickable sidecar pill when panel is closed.
    const bare = await run(preInvocation(CONVERSATION, "/brawn"), {
      ...baseEnv,
      PLUGIN_DATA: stateDirBare,
    });
    const bareSteps = bare.injectSteps ?? [];
    const combinedText = bareSteps
      .map((step: any) => step.systemMessage?.systemMessage ?? "")
      .join("\n");
    assert.match(combinedText, /\[Brawn First-Run Onboarding\]/);
    assert.ok(
      bareSteps.some((step: any) => step.systemMessage?.metadata?.user_markdown === PILL),
      `bare /brawn should include sidecar pill when panel is closed: ${JSON.stringify(bare)}`,
    );

    // Bare `/brawn` when panel IS open does not duplicate the pill.
    writePanelPresence(stateDirBare, {
      clients: { [CONVERSATION]: 1 },
      total_clients: 1,
    });
    const bareOpen = await run(preInvocation(CONVERSATION, "/brawn"), {
      ...baseEnv,
      PLUGIN_DATA: stateDirBare,
    });
    assert.equal(
      (bareOpen.injectSteps ?? []).some(
        (step: any) => step.systemMessage?.metadata?.user_markdown === PILL,
      ),
      false,
    );
  } finally {
    clearCapabilityCache();
    cleanup(stateDirTask);
    cleanup(stateDirBare);
    cleanup(binDir);
    cleanup(emptyHome);
  }
});

test("0-agent /brawn guidance includes the sidecar cockpit link and pill in sidecar mode", async () => {
  const stateDir = tmp("brawn-zero-sidecar-");
  const emptyDir = tmp("brawn-zero-empty-");
  try {
    clearCapabilityCache();
    writeDaemonMode(stateDir, "sidecar");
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

    const result = await run(preInvocation(CONVERSATION, "/brawn"), env);
    const steps = result.injectSteps ?? [];
    assert.ok(steps.length >= 2, JSON.stringify(result));
    const guidance = String(steps[0]?.systemMessage?.systemMessage ?? "");
    assert.match(guidance, /No Local Agents Available/);
    assert.ok(guidance.includes(PILL), `guidance must include sidecar link: ${guidance}`);
    assert.ok(
      steps.some((step: any) => step.systemMessage?.metadata?.user_markdown === PILL),
      "should also attach zero-token pill step when sidecar panel is not open",
    );
  } finally {
    clearCapabilityCache();
    cleanup(stateDir);
    cleanup(emptyDir);
  }
});
