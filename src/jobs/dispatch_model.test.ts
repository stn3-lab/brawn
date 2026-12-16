import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import * as jobs from "./jobs";
import { cleanup, initRepo, tmp, withEnvAsync } from "../../tests/helpers/serverHarness";

function managerFor(
  stateDir: string,
  codexHome: string,
  capture: (model: string | null) => void,
  env: Record<string, string | undefined> = { ...process.env, CODEX_HOME: codexHome },
): jobs.JobManager {
  return new jobs.JobManager(stateDir, {
    env,
    probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agentapi: true }),
    buildCliCommand: (_executor, _prompt, _cwd, _mode, _lastMsg, model) => {
      capture(model ?? null);
      return [[process.execPath, "-e", "process.exit(0)"], null];
    },
  });
}

test("codex dispatch persists the config model without pinning it on the CLI", async () => {
  const stateDir = tmp();
  const root = tmp();
  const codexHome = tmp();
  try {
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      'model = "auto/deepseek-v4.1-flash"\n',
      "utf8",
    );
    const repo = initRepo(root);
    let cliModel: string | null = "unset";
    const manager = managerFor(stateDir, codexHome, (model) => {
      cliModel = model;
    });
    const job = await manager.dispatchTask({ executor: "codex", prompt: "do it", cwd: repo });
    const meta = manager.loadMeta(job.job_id);
    assert.equal(meta.model, "auto/deepseek-v4.1-flash");
    assert.equal(meta.model_from_config, true);
    assert.equal(cliModel, null, "a config-resolved model must not be passed as -m");

    const dashboard = manager.getDashboardState({ projectRoot: repo, selectedJobId: job.job_id });
    const row = dashboard.jobs.find((item: Record<string, unknown>) => item.job_id === job.job_id);
    assert.ok(row);
    assert.equal(row.resolved_model, "deepseek-v4.1-flash");
    assert.equal(row.model_provider, "deepseek");
    await manager.waitOrPoll([job.job_id], 10, 25);
  } finally {
    cleanup(stateDir, root, codexHome);
  }
});

test("an explicit codex model still wins and reaches the CLI", async () => {
  const stateDir = tmp();
  const root = tmp();
  const codexHome = tmp();
  try {
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "config-model"\n', "utf8");
    const repo = initRepo(root);
    let cliModel: string | null = null;
    const manager = managerFor(stateDir, codexHome, (model) => {
      cliModel = model;
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "do it",
      cwd: repo,
      model: "gpt-5-codex",
    });
    const meta = manager.loadMeta(job.job_id);
    assert.equal(meta.model, "gpt-5-codex");
    assert.equal(meta.model_from_config, false);
    assert.equal(cliModel, "gpt-5-codex");
    await manager.waitOrPoll([job.job_id], 10, 25);
  } finally {
    cleanup(stateDir, root, codexHome);
  }
});

test("a codex config without a model leaves the provider unknown", async () => {
  const stateDir = tmp();
  const root = tmp();
  const codexHome = tmp();
  try {
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'model_provider = "magpie"\n', "utf8");
    const repo = initRepo(root);
    const manager = managerFor(stateDir, codexHome, () => {});
    const job = await manager.dispatchTask({ executor: "codex", prompt: "do it", cwd: repo });
    assert.equal(manager.loadMeta(job.job_id).model, null);
    const dashboard = manager.getDashboardState({ projectRoot: repo, selectedJobId: job.job_id });
    const row = dashboard.jobs.find((item: Record<string, unknown>) => item.job_id === job.job_id);
    assert.ok(row);
    assert.equal(row.resolved_model, null);
    assert.equal(row.model_provider, "");
    await manager.waitOrPoll([job.job_id], 10, 25);
  } finally {
    cleanup(stateDir, root, codexHome);
  }
});

test("resume re-reads a config-derived model instead of pinning the old one", async () => {
  const stateDir = tmp();
  const root = tmp();
  const codexHome = tmp();
  try {
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "config-model-a"\n', "utf8");
    const repo = initRepo(root);
    const cliModels: Array<string | null> = [];
    const manager = managerFor(stateDir, codexHome, (model) => {
      cliModels.push(model);
    });
    const first = await manager.dispatchTask({ executor: "codex", prompt: "first", cwd: repo });
    await manager.waitOrPoll([first.job_id], 10, 25);
    const firstMeta = manager.loadMeta(first.job_id);
    assert.equal(firstMeta.model, "config-model-a");
    assert.equal(firstMeta.model_from_config, true);
    firstMeta.session_id = "session-config";
    manager.saveMeta(firstMeta);

    fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "config-model-b"\n', "utf8");
    const resumed = await manager.resumeTask(first.job_id, "continue");
    const resumedMeta = manager.loadMeta(resumed.job_id);
    assert.equal(resumedMeta.model, "config-model-b");
    assert.equal(resumedMeta.model_from_config, true);
    assert.equal(cliModels[0], null);
    assert.equal(cliModels[1], null, "a resumed config-derived model must not become -m");
    await manager.waitOrPoll([resumed.job_id], 10, 25);
  } finally {
    cleanup(stateDir, root, codexHome);
  }
});

test("resume preserves an explicit model as -m", async () => {
  const stateDir = tmp();
  const root = tmp();
  const codexHome = tmp();
  try {
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "config-model"\n', "utf8");
    const repo = initRepo(root);
    const cliModels: Array<string | null> = [];
    const manager = managerFor(stateDir, codexHome, (model) => {
      cliModels.push(model);
    });
    const first = await manager.dispatchTask({
      executor: "codex",
      prompt: "first",
      cwd: repo,
      model: "gpt-5-codex",
    });
    await manager.waitOrPoll([first.job_id], 10, 25);
    const firstMeta = manager.loadMeta(first.job_id);
    firstMeta.session_id = "session-explicit";
    manager.saveMeta(firstMeta);

    const resumed = await manager.resumeTask(first.job_id, "continue");
    const resumedMeta = manager.loadMeta(resumed.job_id);
    assert.equal(resumedMeta.model, "gpt-5-codex");
    assert.equal(resumedMeta.model_from_config, false);
    assert.equal(cliModels[0], "gpt-5-codex");
    assert.equal(cliModels[1], "gpt-5-codex");
    await manager.waitOrPoll([resumed.job_id], 10, 25);
  } finally {
    cleanup(stateDir, root, codexHome);
  }
});

test("config resolution inherits CODEX_HOME through childEnv for a partial host env", async () => {
  const stateDir = tmp();
  const root = tmp();
  const codexHome = tmp();
  try {
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "inherited-model"\n', "utf8");
    const repo = initRepo(root);
    await withEnvAsync({ CODEX_HOME: codexHome }, async () => {
      const manager = managerFor(stateDir, codexHome, () => {}, { PATH: process.env.PATH });
      const job = await manager.dispatchTask({ executor: "codex", prompt: "do it", cwd: repo });
      assert.equal(manager.loadMeta(job.job_id).model, "inherited-model");
      await manager.waitOrPoll([job.job_id], 10, 25);
    });
  } finally {
    cleanup(stateDir, root, codexHome);
  }
});

test("agy subagent resolves and persists default model from antigravity-cli transcript when stream-json omits it", async () => {
  const stateDir = tmp();
  const root = tmp();
  const fakeHome = tmp();
  try {
    const repo = initRepo(root);
    const sessionId = "d850528b-cef6-4982-9f14-a2650a28f97c";
    const transcriptPath = path.join(
      fakeHome,
      ".gemini",
      "antigravity-cli",
      "brain",
      sessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "do work" }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-3-pro", content: "done" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const manager = new jobs.JobManager(stateDir, {
      env: { ...process.env, HOME: fakeHome },
      probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agy: true, agentapi: true }),
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    const job = await manager.dispatchTask({ executor: "agy", prompt: "do work", cwd: repo });
    await manager.waitOrPoll([job.job_id], 10, 25);

    // Simulate agy stream-json init/result without a `model` field.
    const meta = manager.loadMeta(job.job_id);
    fs.writeFileSync(
      meta.stdout_path,
      [
        JSON.stringify({ event: "init", conversation_id: sessionId, init: { cwd: repo } }),
        JSON.stringify({ event: "result", result: { conversation_id: sessionId, status: "SUCCESS", response: "Done." } }),
      ].join("\n") + "\n",
      "utf8",
    );
    meta.session_id = sessionId;
    meta.model = null;
    delete meta.resolved_model;
    manager.saveMeta(meta);

    const dashboard = manager.getDashboardState({ projectRoot: repo, selectedJobId: job.job_id });
    const row = dashboard.jobs.find((item: Record<string, unknown>) => item.job_id === job.job_id);
    assert.ok(row);
    assert.equal(row.resolved_model, "gemini-3-pro");
    assert.equal(row.model_provider, "google");
    assert.equal(manager.loadMeta(job.job_id).resolved_model, "gemini-3-pro");
  } finally {
    cleanup(stateDir, root, fakeHome);
  }
});

test("dsh resolves and persists resolved_model and model_provider from cordis.patch.yml and respects overrides", async () => {
  const stateDir = tmp();
  const root = tmp();
  const fakeHome = tmp();
  try {
    const repo = initRepo(root);
    const profileDir = path.join(fakeHome, ".dsh", "profiles", "headless");
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, "cordis.patch.yml"),
      [
        "- id: agent-default-model # magpie",
        "  config:",
        "    provider: magpie",
        '    model: "auto/deepseek-v4.1-flash"',
        "",
      ].join("\n"),
      "utf8",
    );

    const manager = new jobs.JobManager(stateDir, {
      env: { ...process.env, HOME: fakeHome, DSH_HOME: undefined, BRAWN_DSH_PROFILE: undefined, BRAWN_DSH_PATCH: undefined },
      probeCapabilities: () => ({ dsh: true, claude: true, codex: true, agy: true, agentapi: true }),
      buildCliCommand: () => [
        [
          process.execPath,
          "-e",
          "console.log(JSON.stringify({type:'session',sessionId:'session-dsh-1'}));console.log(JSON.stringify({type:'final',reason:{kind:'completed'},text:'Done.'}));",
        ],
        null,
      ],
    });

    // 1. Default dsh job without stream model resolves & persists from cordis.patch.yml.
    const defaultJob = await manager.dispatchTask({ executor: "dsh", prompt: "do work", cwd: repo });
    await manager.waitOrPoll([defaultJob.job_id], 10, 25);
    assert.equal(manager.loadMeta(defaultJob.job_id).resolved_model, "deepseek-v4.1-flash");

    // Also verify backfill on a legacy meta missing resolved_model.
    const meta = manager.loadMeta(defaultJob.job_id);
    delete meta.resolved_model;
    manager.saveMeta(meta);
    const dashboard = manager.getDashboardState({ projectRoot: repo, selectedJobId: defaultJob.job_id });
    const row = dashboard.jobs.find((item: Record<string, unknown>) => item.job_id === defaultJob.job_id);
    assert.ok(row);
    assert.equal(row.resolved_model, "deepseek-v4.1-flash");
    assert.equal(row.model_provider, "deepseek");
    assert.equal(manager.loadMeta(defaultJob.job_id).resolved_model, "deepseek-v4.1-flash");

    // 2. Explicit model override takes precedence over profile config.
    const explicitJob = await manager.dispatchTask({
      executor: "dsh",
      prompt: "override",
      cwd: repo,
      model: "anthropic::claude-sonnet-4-5",
    });
    await manager.waitOrPoll([explicitJob.job_id], 10, 25);
    const explicitDash = manager.getDashboardState({ projectRoot: repo, selectedJobId: explicitJob.job_id });
    const explicitRow = explicitDash.jobs.find((item: Record<string, unknown>) => item.job_id === explicitJob.job_id);
    assert.ok(explicitRow);
    assert.equal(explicitRow.resolved_model, "claude-sonnet-4-5");
    assert.equal(explicitRow.model_provider, "anthropic");
    assert.equal(manager.loadMeta(explicitJob.job_id).resolved_model, "claude-sonnet-4-5");
  } finally {
    cleanup(stateDir, root, fakeHome);
  }
});
