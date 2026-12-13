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
    const job = manager.dispatchTask({ executor: "codex", prompt: "do it", cwd: repo });
    const meta = manager.loadMeta(job.job_id);
    assert.equal(meta.model, "auto/deepseek-v4.1-flash");
    assert.equal(meta.model_from_config, true);
    assert.equal(cliModel, null, "a config-resolved model must not be passed as -m");

    const dashboard = manager.getDashboardState({ projectRoot: repo, selectedJobId: job.job_id });
    const row = dashboard.jobs.find((item: Record<string, unknown>) => item.job_id === job.job_id);
    assert.ok(row);
    assert.equal(row.resolved_model, "deepseek-v4.1-flash");
    assert.equal(row.model_provider, "deepseek");
    await manager.waitOrPoll([job.job_id], 10);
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
    const job = manager.dispatchTask({
      executor: "codex",
      prompt: "do it",
      cwd: repo,
      model: "gpt-5-codex",
    });
    const meta = manager.loadMeta(job.job_id);
    assert.equal(meta.model, "gpt-5-codex");
    assert.equal(meta.model_from_config, false);
    assert.equal(cliModel, "gpt-5-codex");
    await manager.waitOrPoll([job.job_id], 10);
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
    const job = manager.dispatchTask({ executor: "codex", prompt: "do it", cwd: repo });
    assert.equal(manager.loadMeta(job.job_id).model, null);
    const dashboard = manager.getDashboardState({ projectRoot: repo, selectedJobId: job.job_id });
    const row = dashboard.jobs.find((item: Record<string, unknown>) => item.job_id === job.job_id);
    assert.ok(row);
    assert.equal(row.resolved_model, null);
    assert.equal(row.model_provider, "");
    await manager.waitOrPoll([job.job_id], 10);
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
    const first = manager.dispatchTask({ executor: "codex", prompt: "first", cwd: repo });
    await manager.waitOrPoll([first.job_id], 10);
    const firstMeta = manager.loadMeta(first.job_id);
    assert.equal(firstMeta.model, "config-model-a");
    assert.equal(firstMeta.model_from_config, true);
    firstMeta.session_id = "session-config";
    manager._save_meta(firstMeta);

    fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "config-model-b"\n', "utf8");
    const resumed = manager.resumeTask(first.job_id, "continue");
    const resumedMeta = manager.loadMeta(resumed.job_id);
    assert.equal(resumedMeta.model, "config-model-b");
    assert.equal(resumedMeta.model_from_config, true);
    assert.equal(cliModels[0], null);
    assert.equal(cliModels[1], null, "a resumed config-derived model must not become -m");
    await manager.waitOrPoll([resumed.job_id], 10);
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
    const first = manager.dispatchTask({
      executor: "codex",
      prompt: "first",
      cwd: repo,
      model: "gpt-5-codex",
    });
    await manager.waitOrPoll([first.job_id], 10);
    const firstMeta = manager.loadMeta(first.job_id);
    firstMeta.session_id = "session-explicit";
    manager._save_meta(firstMeta);

    const resumed = manager.resumeTask(first.job_id, "continue");
    const resumedMeta = manager.loadMeta(resumed.job_id);
    assert.equal(resumedMeta.model, "gpt-5-codex");
    assert.equal(resumedMeta.model_from_config, false);
    assert.equal(cliModels[0], "gpt-5-codex");
    assert.equal(cliModels[1], "gpt-5-codex");
    await manager.waitOrPoll([resumed.job_id], 10);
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
      const job = manager.dispatchTask({ executor: "codex", prompt: "do it", cwd: repo });
      assert.equal(manager.loadMeta(job.job_id).model, "inherited-model");
      await manager.waitOrPoll([job.job_id], 10);
    });
  } finally {
    cleanup(stateDir, root, codexHome);
  }
});
