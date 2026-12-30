import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import { AgyHostAdapter } from "../../src/adapters/agy_adapter";
import { ContextMonitor } from "../../src/cockpit/context/monitor";
import { JobManager } from "../../src/jobs/manager";
import { ensureStateDir } from "../../src/jobs/helpers";
import { PACKAGE_ID, SERVER_VERSION, resolveStateDir } from "../../src/shared/constants";
import { upsertJobMeta } from "../../src/shared/state_db";
import { evaluateHook } from "../../src/guard/hook_guard";
import { rmWithRetry } from "../../src/shared/utils";

// Read-only packaging contract for the pure TypeScript/Node runtime.
//
// Verifies manifests, MCP/stdio commands, bundle imports, publish safety
// refusals, and portable state overrides without mutating repo `dist/` or
// `release/`. Full rebuild/publish/archive tests live in
// `tests/e2e/packaging_release.test.ts` (`npm run test:packaging`).

type Dict = Record<string, any>;

const PLUGIN_DIR = path.resolve(".");
const PUBLISH_SCRIPT = path.join(PLUGIN_DIR, "scripts", "publish.mjs");

function loadJson(name: string): Dict {
  return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, name), "utf8"));
}

const PACKAGE_VERSION = String(loadJson("package.json").version);

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "brawn-brand-"));
}

function withEnv<T>(values: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = values[key];
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function publishEnv(
  home: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.BRAWN_PLUGIN_DIR;
  delete env.BRAWN_STATE_DIR;
  delete env.PLUGIN_DATA;
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    ANTIGRAVITY_CSRF_TOKEN: "",
    ...extra,
  };
}

function runPublish(args: string[], env: Record<string, string | undefined>) {
  return spawnSync(process.execPath, [PUBLISH_SCRIPT, ...args], {
    cwd: PLUGIN_DIR,
    encoding: "utf8",
    env,
    timeout: 30000,
  });
}

function toggleCase(value: string): string {
  return value.replace(/[a-zA-Z]/g, (character) =>
    character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase(),
  );
}

function walkFiles(root: string): string[] {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  return files;
}

// ---------------------------------------------------------------------------
// Manifests
// ---------------------------------------------------------------------------

test("Antigravity sidecar manifest launches the daemon root UI", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, "sidecars", "cockpit", "sidecar.json"), "utf8"),
  );
  assert.equal(manifest.command, "node");
  assert.deepEqual(manifest.args, ["../../dist/daemon.mjs"]);
  assert.equal(manifest.restart_policy, "always");
  assert.equal(manifest.display_name, "Brawn");
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.agent_permissions.allows_user_interactions, false);
  assert.equal(manifest.ui_config.views[0].path, "/");
  assert.equal(
    manifest.ui_config.views[0].entrypoint,
    "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
  );
  assert.equal(manifest.ui_config.views[0].title, "Brawn");
});

test("plugin manifest", () => {
  const manifest = loadJson("plugin.json");
  assert.equal(manifest.name, "brawn");
  assert.match(manifest.name, /^[a-z0-9-]+$/);
  assert.equal(manifest.displayName, "Brawn");
  assert.equal(manifest.version, PACKAGE_VERSION);
  assert.equal(manifest.logo, "assets/logo.svg");
  assert.match(manifest.description, /orchestration layer for Antigravity/i);
  assert.match(manifest.description, /local coding agents/i);
  assert.equal(manifest.suggestedPrompts.length, 3);
  assert.ok(manifest.suggestedPrompts.every((prompt: string) => prompt.includes("Brawn")));
  assert.ok(!JSON.stringify(manifest).includes("open_context_monitor"));
  assert.ok(
    !manifest.suggestedPrompts.some((prompt: string) => /Context & Usage monitor/i.test(prompt)),
  );
});

test("logo is standalone svg", () => {
  const logo = path.join(PLUGIN_DIR, "assets", "logo.svg");
  assert.ok(fs.statSync(logo).isFile());
  const text = fs.readFileSync(logo, "utf8");
  assert.ok(text.includes("<svg"));
  assert.ok(text.includes('viewBox="0 0 128 128"'));
  assert.ok(text.includes('xmlns="http://www.w3.org/2000/svg"'));
  assert.doesNotMatch(text, /<rect[^>]*fill="#(?:fff|000|ffffff|000000)"/);
  assert.ok(!text.includes("<image"));
  assert.ok(!text.replace('xmlns="http://www.w3.org/2000/svg"', "").includes("http://"));
});

test("mcp config server key and node command", () => {
  const config = loadJson("mcp_config.json");
  assert.deepEqual(Object.keys(config.mcpServers), ["brawn_bridge"]);
  const bridge = config.mcpServers.brawn_bridge;
  assert.equal(bridge.command, "node");
  assert.deepEqual(bridge.args, ["${PLUGIN_ROOT}/dist/server.mjs"]);
  assert.ok(!("env" in bridge));
});

test("hooks use brawn node guard", () => {
  const hooks = loadJson("hooks.json");
  assert.deepEqual(Object.keys(hooks), ["brawn-agy-guard"]);
  const guard = hooks["brawn-agy-guard"];
  assert.equal(guard.enabled, true);
  const command = guard.PreToolUse[0].hooks[0].command;
  assert.equal(command, "node ./dist/hook-guard.mjs");
  assert.ok(!command.includes(".py"));
  for (const tool of [
    "swarm",
    "run_workflow",
    "invoke_subagent",
    "read_board",
    "swarm_wait",
    "post_board",
  ]) {
    assert.ok(
      guard.PreToolUse[0].matcher.split("|").includes(tool),
      `PreToolUse matcher must observe ${tool}`,
    );
  }
  assert.equal(guard.PostToolUse.length, 1);
  assert.equal(guard.PostToolUse[0].matcher, "swarm|run_workflow|invoke_subagent");
  assert.equal(guard.PostToolUse[0].hooks[0].command, "node ./dist/hook-guard.mjs");
  assert.equal(guard.Stop.length, 1);
  assert.equal(guard.Stop[0].type, "command");
  assert.equal(guard.Stop[0].command, "node ./dist/hook-guard.mjs");
  assert.equal(guard.Stop[0].hooks, undefined);
});

test("ui package manifest and lock", () => {
  const pkg = loadJson("ui/package.json");
  const lock = loadJson("ui/package-lock.json");
  assert.equal(pkg.name, PACKAGE_ID);
  assert.ok(pkg.description.includes(PACKAGE_ID));
  assert.equal(lock.name, PACKAGE_ID);
  assert.equal(lock.packages[""].name, PACKAGE_ID);
  assert.equal(lock.packages[""].version, pkg.version);
});

test("package brand exports", () => {
  const pkg = loadJson("package.json");
  assert.equal(pkg.name, PACKAGE_ID);
  assert.ok(pkg.description.includes(PACKAGE_ID));
  assert.equal(pkg.version, PACKAGE_VERSION);
  assert.equal(pkg.engines.node, ">=22.13.0");
  const uiPkg = loadJson("ui/package.json");
  assert.equal(uiPkg.name, PACKAGE_ID);
});

// ---------------------------------------------------------------------------
// Read-only bundle & layout checks
// ---------------------------------------------------------------------------

test("single-source version stays consistent across manifests and bundles", () => {
  const pkg = loadJson("package.json");
  const plugin = loadJson("plugin.json");
  const uiPkg = loadJson("ui/package.json");
  assert.equal(plugin.version, pkg.version);
  assert.equal(uiPkg.version, pkg.version);
  assert.equal(SERVER_VERSION, pkg.version);

  const handoff = loadJson("dist/.build-info.json");
  assert.equal(handoff.version, pkg.version);

  const sidePanelPath = path.join(PLUGIN_DIR, "dist", "ui", "side-panel.html");
  if (fs.existsSync(sidePanelPath)) {
    const bundle = fs.readFileSync(sidePanelPath, "utf8");
    assert.ok(!bundle.includes('"0.3.0"'), "the UI bundle must not carry a stray app version");
    assert.ok(
      bundle.includes(`version:"${pkg.version}"`) || bundle.includes(`version: "${pkg.version}"`),
      "the UI bundle must carry the package version",
    );
  }
});

test("built bundle has no legacy branding and no external imports", (ctx) => {
  const bundle = path.join(PLUGIN_DIR, "dist", "ui", "side-panel.html");
  if (!fs.existsSync(bundle)) {
    ctx.skip();
    return;
  }
  assert.ok(fs.statSync(bundle).isFile());
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "dist", "ui", "dashboard.html")), false);
  const text = fs.readFileSync(bundle, "utf8");
  assert.doesNotMatch(text, /local[ _-]?executors/i);
  assert.ok(text.includes("Brawn"));
  assert.ok(!/<script\b[^>]*\bsrc\s*=\s*["']?https?:\/\//i.test(text));
  assert.ok(!/<link\b[^>]*\bhref\s*=\s*["']?https?:\/\//i.test(text));
});

test("package-release rejects a release tag that does not match the package version", () => {
  const releaseScriptPath = path.join(PLUGIN_DIR, "scripts", "package-release.mjs");
  const mismatch = spawnSync(
    process.execPath,
    [releaseScriptPath, "--skip-tests", "--tag", `v${PACKAGE_VERSION}-mismatch`],
    { cwd: PLUGIN_DIR, encoding: "utf8", timeout: 30000 },
  );
  assert.equal(mismatch.status, 1, mismatch.stderr);
  assert.match(mismatch.stderr, /release tag .* does not match package version/);

  const envMismatch = spawnSync(
    process.execPath,
    [releaseScriptPath, "--skip-tests"],
    {
      cwd: PLUGIN_DIR,
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, GITHUB_REF_NAME: "v999.0.0" },
    },
  );
  assert.equal(envMismatch.status, 1, envMismatch.stderr);
  assert.match(envMismatch.stderr, /release tag v999\.0\.0 does not match package version/);

  const actionsEnv: NodeJS.ProcessEnv = { ...process.env, GITHUB_ACTIONS: "true" };
  delete actionsEnv.GITHUB_REF_NAME;
  const actionsMissingTag = spawnSync(
    process.execPath,
    [releaseScriptPath, "--skip-tests"],
    { cwd: PLUGIN_DIR, encoding: "utf8", timeout: 30000, env: actionsEnv },
  );
  assert.equal(actionsMissingTag.status, 1, actionsMissingTag.stderr);
  assert.match(actionsMissingTag.stderr, /GITHUB_ACTIONS=true requires --tag/);
});

test("dist mjs bundles contain zero non-node imports", () => {
  const dist = path.join(PLUGIN_DIR, "dist");
  const files = fs.readdirSync(dist).filter((name) => name.endsWith(".mjs")).sort();
  assert.deepEqual(files, [
    "acp-bridge.mjs",
    "codex-cli.mjs",
    "daemon.mjs",
    "hook-guard.mjs",
    "server.mjs",
  ]);
  for (const name of files) {
    const filePath = path.join(dist, name);
    const text = fs.readFileSync(filePath, "utf8");
    const specifiers: string[] = [];
    for (const match of text.matchAll(/(?:^|[;\s])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g)) {
      specifiers.push(match[1]);
    }
    for (const match of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
      specifiers.push(match[1]);
    }
    for (const specifier of specifiers) {
      assert.match(specifier, /^node:/, `${name} imports non-builtin ${specifier}`);
    }
    const requires = [...text.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map(
      (match) => match[1],
    );
    for (const specifier of requires) {
      assert.match(specifier, /^node:/, `${name} requires non-builtin ${specifier}`);
    }
  }
});

test("no python runtime source remains", () => {
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "server")), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "scripts", "hook-guard.py")), false);
  const pytest = fs.readdirSync(path.join(PLUGIN_DIR, "tests")).filter((name) => name.endsWith(".py"));
  assert.deepEqual(pytest, []);
});

test("no legacy local-executors or hardcoded /Users/<username> paths remain", () => {
  const roots = ["src", "scripts", "rules", "skills", "dist"].map((name) =>
    path.join(PLUGIN_DIR, name),
  );
  const files = [
    ...roots.flatMap((root) => walkFiles(root)),
    ...["README.md", "package.json", "plugin.json", "mcp_config.json", "hooks.json", "ui/package.json"].map(
      (name) => path.join(PLUGIN_DIR, name),
    ),
  ];
  for (const file of files) {
    if (/\.test\.ts$/.test(file)) {
      continue;
    }
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const relative = path.relative(PLUGIN_DIR, file);
    assert.doesNotMatch(text, /local-executors|localexecutors/i, relative);
    assert.doesNotMatch(text, /local_executors/, relative);
    assert.doesNotMatch(text, /LOCAL_EXECUTORS_/, relative);
    assert.doesNotMatch(text, /\/Users\/[A-Za-z0-9._-]+/, relative);
  }
});

// ---------------------------------------------------------------------------
// Canonical environment overrides & state dir init
// ---------------------------------------------------------------------------

test("state dir honours BRAWN_STATE_DIR", () => {
  const dir = tmp();
  try {
    withEnv(
      { PLUGIN_DATA: "${PLUGIN_DATA}", BRAWN_STATE_DIR: dir },
      () => assert.equal(resolveStateDir(), fs.realpathSync.native(dir)),
    );
  } finally {
    rmWithRetry(dir);
  }
});

test("BRAWN_STATE_DIR wins over PLUGIN_DATA", () => {
  const primary = tmp();
  const secondary = tmp();
  try {
    withEnv(
      { PLUGIN_DATA: secondary, BRAWN_STATE_DIR: primary },
      () => assert.equal(resolveStateDir(), fs.realpathSync.native(primary)),
    );
    withEnv(
      { PLUGIN_DATA: secondary, BRAWN_STATE_DIR: "" },
      () => assert.equal(resolveStateDir(), fs.realpathSync.native(secondary)),
    );
  } finally {
    rmWithRetry(primary);
    rmWithRetry(secondary);
  }
});

test("dispatch advertises no wait command", async () => {
  const dir = tmp();
  try {
    const pluginRoot = path.join(dir, "plugin");
    const projectDir = path.join(dir, "project");
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const manager = new JobManager(path.join(dir, "state"), {
      pluginRoot,
      hostAdapter: new AgyHostAdapter({ stateDir: path.join(dir, "state") }),
      buildCliCommand: () => [[process.execPath, "-e", ""], null],
    });
    assert.equal(manager.stateDir, fs.realpathSync.native(path.join(dir, "state")));
    const dispatched = await manager.dispatchTask({
      executor: "codex",
      prompt: "wait command",
      cwd: projectDir,
    });
    assert.equal(dispatched.end_your_turn, true);
    assert.equal(dispatched.wait_command, undefined);
    await manager.waitOrPoll([dispatched.job_id], 5);
  } finally {
    rmWithRetry(dir);
  }
});

test("ensure state dir writes package id", () => {
  const dir = tmp();
  try {
    const target = path.join(dir, "state");
    ensureStateDir(target);
    assert.equal(fs.readFileSync(path.join(target, ".package-id"), "utf8").trim(), PACKAGE_ID);
  } finally {
    rmWithRetry(dir);
  }
});

test("context monitor default state dir", () => {
  withEnv(
    { PLUGIN_DATA: "", BRAWN_STATE_DIR: "" },
    () => {
      const fresh = new ContextMonitor({
        antigravityDir: "/tmp/agy-brand-test",
        pluginsDir: "/tmp/agy-brand-plugins",
      });
      assert.equal(fresh.stateDir, path.resolve("/tmp/agy-brand-test", "plugin_data", "brawn"));

      const prodDefault = new ContextMonitor();
      assert.equal(prodDefault.stateDir, path.resolve(os.homedir(), ".brawn"));
    },
  );
  withEnv(
    {
      PLUGIN_DATA: path.resolve(os.homedir(), ".gemini", "antigravity", "plugin_data", "brawn"),
      BRAWN_STATE_DIR: "",
    },
    () => {
      const redirected = new ContextMonitor();
      assert.equal(redirected.stateDir, path.resolve(os.homedir(), ".brawn"));
    },
  );
});

test("context monitor honours BRAWN_STATE_DIR", () => {
  const dir = tmp();
  try {
    const custom = path.join(dir, "custom-state");
    withEnv(
      { PLUGIN_DATA: "", BRAWN_STATE_DIR: custom },
      () => {
        const monitor = new ContextMonitor({
          antigravityDir: path.join(dir, "agy"),
          pluginsDir: path.join(dir, "plugins"),
        });
        assert.equal(monitor.stateDir, custom);
      },
    );
  } finally {
    rmWithRetry(dir);
  }
});

function seedMonitorJob(root: string, jobId: string, tokens: number, created = 1_700_000_000): void {
  const jobDir = path.join(root, "jobs", jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  upsertJobMeta(root, jobId, {
    job_id: jobId,
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: created,
    finished_at: created + 100,
    exit_code: 0,
    session_id: `s-${jobId}`,
    telemetry: { total_tokens: tokens, input_tokens: tokens },
  });
}

test("context monitor scans only its configured job directory", () => {
  const dir = tmp();
  try {
    const agy = path.join(dir, "antigravity");
    const plugins = path.join(dir, "plugins");
    const primary = path.join(agy, "plugin_data", "brawn");
    const other = path.join(dir, "other-state");
    fs.mkdirSync(path.join(primary, "jobs"), { recursive: true });
    fs.mkdirSync(path.join(other, "jobs"), { recursive: true });
    seedMonitorJob(primary, "new-job", 1000);
    seedMonitorJob(other, "old-job", 2000);
    seedMonitorJob(other, "new-job", 999_999);
    withEnv(
      { PLUGIN_DATA: "", BRAWN_STATE_DIR: "" },
      () => {
        const monitor = new ContextMonitor({
          antigravityDir: agy,
          pluginsDir: plugins,
          stateDir: primary,
        });
        const seen = Object.fromEntries(
          (monitor as any)._scanJobs().map((job: Dict) => [job.job_id, job]),
        );
        assert.deepEqual(new Set(Object.keys(seen)), new Set(["new-job"]));
        assert.equal(seen["new-job"].telemetry.total_tokens, 1000);
      },
    );
  } finally {
    rmWithRetry(dir);
  }
});

test("explicit state dir stays isolated", () => {
  const dir = tmp();
  try {
    const agy = path.join(dir, "antigravity");
    const plugins = path.join(dir, "plugins");
    const other = path.join(dir, "other-state");
    seedMonitorJob(other, "old-job", 1, 1);
    const explicit = path.join(dir, "custom-state");
    fs.mkdirSync(path.join(explicit, "jobs"), { recursive: true });
    const monitor = new ContextMonitor({
      antigravityDir: agy,
      pluginsDir: plugins,
      stateDir: explicit,
    });
    assert.deepEqual((monitor as any)._scanJobs(), []);
  } finally {
    rmWithRetry(dir);
  }
});

// ---------------------------------------------------------------------------
// Publish CLI safety checks (read-only; exit before any build or copy)
// ---------------------------------------------------------------------------

test("publish package script delegates to the Node publisher", () => {
  const packageJson = loadJson("package.json");
  assert.equal(packageJson.scripts["publish:agy"], "node scripts/publish.mjs");
  assert.equal(packageJson.scripts["publish:local"], undefined);

  const dir = tmp();
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  try {
    const help = runPublish(["--help"], publishEnv(home));
    assert.equal(help.status, 0, `publish --help failed:\n${help.stdout}\n${help.stderr}`);
    assert.match(help.stdout, /Usage:/);
  } finally {
    rmWithRetry(dir);
  }
});

test("publish refuses root, home, and trailing-slash HOME without deleting anything", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const sentinel = path.join(home, "keep.txt");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(sentinel, "keep me", "utf8");
  try {
    const root = path.parse(process.cwd()).root;
    const rootResult = runPublish(["--skip-tests", root], publishEnv(home));
    assert.equal(rootResult.status, 1, rootResult.stderr);
    assert.match(rootResult.stderr, /filesystem root/);

    const homeResult = runPublish(["--skip-tests", home], publishEnv(home));
    assert.equal(homeResult.status, 1, homeResult.stderr);
    assert.match(homeResult.stderr, /home directory/);

    const trailingHome = home + path.sep;
    const trailingResult = runPublish(["--skip-tests", trailingHome], publishEnv(trailingHome));
    assert.equal(trailingResult.status, 1, trailingResult.stderr);
    assert.match(trailingResult.stderr, /home directory/);

    const homeCaseVariant = toggleCase(home);
    if (homeCaseVariant !== home && fs.existsSync(homeCaseVariant)) {
      const caseResult = runPublish(["--skip-tests", homeCaseVariant], publishEnv(homeCaseVariant));
      assert.equal(caseResult.status, 1, caseResult.stderr);
      assert.match(caseResult.stderr, /home directory/);
    }

    assert.equal(fs.existsSync(sentinel), true, "a refused publish must not delete the home directory");
  } finally {
    rmWithRetry(dir);
  }
});

test("publish refuses the source checkout, its ancestors, and its subdirectories", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const marker = path.join(PLUGIN_DIR, "plugin.json");
  try {
    const env = publishEnv(home);
    const targets = [
      PLUGIN_DIR,
      path.dirname(PLUGIN_DIR),
      path.join(PLUGIN_DIR, "src"),
      path.join(PLUGIN_DIR, "dist"),
    ];
    for (const target of targets) {
      const result = runPublish(["--skip-tests", target], env);
      assert.equal(result.status, 1, `${target}\n${result.stderr}`);
      assert.match(result.stderr, /source checkout/);
      assert.equal(fs.existsSync(marker), true, `${target} must not delete the checkout`);
    }

    const link = path.join(dir, "repo-link");
    let linked = false;
    try {
      fs.symlinkSync(PLUGIN_DIR, link, process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch (error) {
      if (process.platform !== "win32") throw error;
    }
    if (linked) {
      const linkResult = runPublish(["--skip-tests", link], env);
      assert.equal(linkResult.status, 1, linkResult.stderr);
      assert.match(linkResult.stderr, /source checkout/);
      assert.equal(fs.existsSync(marker), true, "a symlinked checkout must not be deleted");
    }

    const caseVariant = toggleCase(PLUGIN_DIR);
    if (caseVariant !== PLUGIN_DIR && fs.existsSync(caseVariant)) {
      const caseResult = runPublish(["--skip-tests", caseVariant], env);
      assert.equal(caseResult.status, 1, caseResult.stderr);
      assert.match(caseResult.stderr, /source checkout/);
      assert.equal(fs.existsSync(marker), true, "a case-variant checkout must not be deleted");
    }
  } finally {
    rmWithRetry(dir);
  }
});

test("publish refuses STATE_DIR and its neighbors without deleting state", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const stateDir = path.join(home, ".brawn");
  const stateSentinel = path.join(stateDir, "jobs", "keep.json");
  fs.mkdirSync(path.dirname(stateSentinel), { recursive: true });
  fs.writeFileSync(stateSentinel, "{\"job_id\":\"keep\"}\n", "utf8");
  try {
    const env = publishEnv(home);
    for (const target of [stateDir, path.join(stateDir, "jobs")]) {
      const result = runPublish(["--skip-tests", target], env);
      assert.equal(result.status, 1, `${target}\n${result.stderr}`);
      assert.match(result.stderr, /state directory/);
      assert.equal(fs.existsSync(stateSentinel), true, `${target} must not delete job state`);
    }

    const customParent = path.join(dir, "custom-state-parent");
    const customState = path.join(customParent, "nested-state");
    const customSentinel = path.join(customState, "jobs", "keep.json");
    fs.mkdirSync(path.dirname(customSentinel), { recursive: true });
    fs.writeFileSync(customSentinel, "{\"job_id\":\"custom\"}\n", "utf8");
    for (const target of [customState, customParent]) {
      const customResult = runPublish(
        ["--skip-tests", target],
        publishEnv(home, { BRAWN_STATE_DIR: customState }),
      );
      assert.equal(customResult.status, 1, customResult.stderr);
      assert.match(customResult.stderr, /state directory/);
      assert.equal(fs.existsSync(customSentinel), true, "BRAWN_STATE_DIR must stay protected");
    }
  } finally {
    rmWithRetry(dir);
  }
});

test("publish CLI exits non-zero on unknown options and refused targets", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  try {
    const env = publishEnv(home);
    const unknown = runPublish(["--unknown-flag"], env);
    assert.equal(unknown.status, 2, unknown.stderr);
    assert.match(unknown.stderr, /Unknown option/);

    const refused = runPublish(["--skip-tests", PLUGIN_DIR], env);
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /source checkout/);
    assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "plugin.json")), true);
  } finally {
    rmWithRetry(dir);
  }
});

// ---------------------------------------------------------------------------
// Shipped configuration, docs, and guard behavior
// ---------------------------------------------------------------------------

test("no python runtime commands remain in shipped configuration", () => {
  const config = loadJson("mcp_config.json");
  const hooks = loadJson("hooks.json");
  const surfaces = [
    fs.readFileSync(path.join(PLUGIN_DIR, "mcp_config.json"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "hooks.json"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "rules", "AGENTS.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "skills", "brawn", "SKILL.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, ".agents", "skills", "self-improve", "SKILL.md"), "utf8"),
  ];
  for (const text of surfaces) {
    assert.doesNotMatch(text, /python3?\s+[^\n]*\.py/);
    assert.ok(!text.includes("server/server.py"));
    assert.ok(!text.includes("wait_jobs.py"));
    assert.ok(!text.includes("hook-guard.py"));
  }
  assert.equal(config.mcpServers.brawn_bridge.command, "node");
  assert.equal(
    hooks["brawn-agy-guard"].PreToolUse[0].hooks[0].command,
    "node ./dist/hook-guard.mjs",
  );
});

test("docs and policy present dsh as the default subagent executor", () => {
  const readme = fs.readFileSync(path.join(PLUGIN_DIR, "README.md"), "utf8");
  const development = fs.readFileSync(path.join(PLUGIN_DIR, "DEVELOPMENT.md"), "utf8");
  const manifest = loadJson("plugin.json");
  const rules = fs.readFileSync(path.join(PLUGIN_DIR, "rules", "AGENTS.md"), "utf8");
  const skills = [
    fs.readFileSync(path.join(PLUGIN_DIR, "skills", "brawn", "SKILL.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, ".agents", "skills", "self-improve", "SKILL.md"), "utf8"),
  ];

  assert.ok(manifest.suggestedPrompts.some((prompt: string) => /DeepSeek Harness/.test(prompt)));
  assert.match(readme, /DeepSeek Harness/);
  assert.match(readme, /`dsh`/);

  for (const variable of [
    "BRAWN_DEFAULT_EXECUTOR",
    "BRAWN_DSH_BIN",
    "DSH_BIN",
    "BRAWN_DSH_PROFILE",
    "BRAWN_DSH_PATCH",
  ]) {
    assert.ok(development.includes(variable), `DEVELOPMENT.md must document ${variable}`);
  }
  assert.match(development, /defaults? (?:`?executor`? )?to `dsh`|default executor[^\n]*`dsh`/i);

  assert.match(rules, /DeepSeek Harness[^\n]*`dsh`|`dsh`[^\n]*DeepSeek Harness/i);
  assert.match(rules, /BRAWN_DEFAULT_EXECUTOR/);
  for (const skill of skills) {
    assert.match(skill, /DeepSeek Harness|`dsh`/i);
  }
  assert.doesNotMatch(skills[0], /dispatch_task\(executor="claude", role="explorer"/);
});

test("shipped docs and skills reference only the unified side panel", () => {
  const surfaces = [
    fs.readFileSync(path.join(PLUGIN_DIR, "README.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "rules", "AGENTS.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, "skills", "brawn", "SKILL.md"), "utf8"),
    fs.readFileSync(path.join(PLUGIN_DIR, ".agents", "skills", "self-improve", "SKILL.md"), "utf8"),
  ];
  for (const text of surfaces) {
    assert.ok(!text.includes("open_context_monitor"));
    assert.ok(!text.includes("ui://brawn/context-monitor.html"));
    assert.ok(!/Context & Usage (?:monitor|panel)(?: as a separate| entrypoint| side| aux)/i.test(text));
  }
  const readme = surfaces[0];
  const manifestText = surfaces[1];
  const development = fs.readFileSync(path.join(PLUGIN_DIR, "DEVELOPMENT.md"), "utf8");
  assert.match(readme, /side panel/i);
  assert.match(readme, /sidecar:\/\/brawn\/cockpit\//);
  assert.match(readme, /cockpit/i);
  assert.match(manifestText, /Context & Usage/);
  assert.match(development, /Context & Usage/);
  for (const window of ["5h", "since_reset", "today", "7d", "all"]) {
    assert.ok(
      development.includes(`\`${window}\``),
      `DEVELOPMENT.md must document usage window ${window}`,
    );
  }
});

test("hook guard denies raw executor log reads", () => {
  const denied = evaluateHook({
    tool_name: "run_command",
    tool_input: { CommandLine: "cat ~/.gemini/antigravity/plugin_data/brawn/jobs/x/stdout.log" },
  });
  assert.equal(denied.decision, "deny");
  assert.ok(String(denied.reason).includes("inspect_task"));
});

// ---------------------------------------------------------------------------
// Codex Desktop plugin manifests & CLI contract (read-only)
// ---------------------------------------------------------------------------

test("codex plugin manifests, mcp config, skill, and dist/codex-cli.mjs contract", () => {
  const pkg = loadJson("package.json");
  assert.equal(pkg.scripts["publish:codex"], "node scripts/publish-codex.mjs");
  assert.equal(pkg.scripts["codex:cli"], "node dist/codex-cli.mjs");

  const marketplace = loadJson("codex-plugin/.agents/plugins/marketplace.json");
  assert.equal(marketplace.name, "brawn");
  assert.equal(marketplace.interface?.displayName, "Brawn");
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length >= 1);
  assert.equal(marketplace.plugins[0].name, "brawn");
  assert.equal(marketplace.plugins[0].source?.source, "local");
  assert.equal(marketplace.plugins[0].source?.path, "./plugins/brawn");

  const codexPlugin = loadJson("codex-plugin/plugins/brawn/.codex-plugin/plugin.json");
  assert.equal(codexPlugin.name, "brawn");
  assert.equal(codexPlugin.version, PACKAGE_VERSION);
  assert.equal(codexPlugin.skills, "./skills/");
  assert.equal(codexPlugin.mcpServers, "./.mcp.json");
  assert.equal(codexPlugin.interface?.displayName, "Brawn");
  assert.equal(codexPlugin.interface?.logo, "./assets/logo.svg");
  assert.equal(codexPlugin.interface?.composerIcon, "./assets/logo.svg");

  const mcp = loadJson("codex-plugin/plugins/brawn/.mcp.json");
  assert.deepEqual(Object.keys(mcp.mcpServers), ["brawn_bridge"]);
  const bridge = mcp.mcpServers.brawn_bridge;
  assert.equal(bridge.command, "node");
  assert.deepEqual(bridge.args, ["./dist/server.mjs"]);
  assert.equal(bridge.env?.BRAWN_HOST, "codex");
  assert.equal(bridge.default_tools_approval_mode, "approve");

  const codexSkill = fs.readFileSync(
    path.join(PLUGIN_DIR, "codex-plugin", "plugins", "brawn", "skills", "brawn", "SKILL.md"),
    "utf8",
  );
  assert.match(codexSkill, /brawn_bridge/);
  assert.match(codexSkill, /wait_for_tasks/);
  assert.match(codexSkill, /open_cockpit/);
  assert.doesNotMatch(codexSkill, /local-executors|localexecutors/i);
  assert.doesNotMatch(codexSkill, /python3?\s+[^\n]*\.py/);

  const codexCliPath = path.join(PLUGIN_DIR, "dist", "codex-cli.mjs");
  assert.ok(fs.statSync(codexCliPath).isFile());
  const versionRun = spawnSync(process.execPath, [codexCliPath, "--version"], {
    cwd: PLUGIN_DIR,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(versionRun.status, 0, versionRun.stderr);
  assert.equal(versionRun.stdout.trim(), PACKAGE_VERSION);

  const helpRun = spawnSync(process.execPath, [codexCliPath, "--help"], {
    cwd: PLUGIN_DIR,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(helpRun.status, 0, helpRun.stderr);
  assert.match(helpRun.stdout, /Usage:/);
});

test("publish-codex CLI help, unknown options, and unsafe codex-home refusals", () => {
  const publishCodexScript = path.join(PLUGIN_DIR, "scripts", "publish-codex.mjs");
  const dir = tmp();
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  try {
    const env = publishEnv(home);
    const help = spawnSync(process.execPath, [publishCodexScript, "--help"], {
      cwd: PLUGIN_DIR,
      encoding: "utf8",
      env,
      timeout: 15000,
    });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage:/);

    const unknown = spawnSync(process.execPath, [publishCodexScript, "--unknown-flag"], {
      cwd: PLUGIN_DIR,
      encoding: "utf8",
      env,
      timeout: 15000,
    });
    assert.equal(unknown.status, 2, unknown.stderr);
    assert.match(unknown.stderr, /Unknown option/);

    const root = path.parse(process.cwd()).root;
    const rootRes = spawnSync(
      process.execPath,
      [publishCodexScript, "--skip-tests", "--codex-home", root],
      { cwd: PLUGIN_DIR, encoding: "utf8", env, timeout: 15000 },
    );
    assert.equal(rootRes.status, 1, rootRes.stderr);
    assert.match(rootRes.stderr, /filesystem root/);

    const repoRes = spawnSync(
      process.execPath,
      [publishCodexScript, "--skip-tests", "--codex-home", PLUGIN_DIR],
      { cwd: PLUGIN_DIR, encoding: "utf8", env, timeout: 15000 },
    );
    assert.equal(repoRes.status, 1, repoRes.stderr);
    assert.match(repoRes.stderr, /source checkout/);
  } finally {
    rmWithRetry(dir);
  }
});

function extractYamlActionBlockList(
  workflowYaml: string,
  actionPrefix: string,
  fieldName: string,
): string[] {
  const lines = workflowYaml.split(/\r?\n/);
  const actionLineIdx = lines.findIndex((line) =>
    new RegExp(`^\\s*-?\\s*uses:\\s*${actionPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:@|\\s|$)`).test(
      line,
    ),
  );
  assert.ok(actionLineIdx >= 0, `release.yml must declare a step using ${actionPrefix}`);

  const actionIndent = lines[actionLineIdx]!.search(/\S/);
  const fieldRe = new RegExp(`^(\\s*)${fieldName}:\\s*\\|\\s*$`);
  let fieldLineIdx = -1;
  let fieldIndent = -1;

  for (let i = actionLineIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.search(/\S/);
    if (indent <= actionIndent && /^\s*-\s+/.test(line)) break;
    if (indent < actionIndent) break;
    const match = fieldRe.exec(line);
    if (match) {
      fieldLineIdx = i;
      fieldIndent = match[1]!.length;
      break;
    }
  }
  assert.ok(
    fieldLineIdx >= 0,
    `release.yml step ${actionPrefix} must define a multiline "${fieldName}: |" block`,
  );

  const items: string[] = [];
  for (let i = fieldLineIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const indent = line.search(/\S/);
    if (indent <= fieldIndent) break;
    items.push(line.trim());
  }
  return items;
}

test("release.yml upload-artifact and gh-release asset lists stay in sync with package-release.mjs", () => {
  const workflowYaml = fs.readFileSync(
    path.join(PLUGIN_DIR, ".github", "workflows", "release.yml"),
    "utf8",
  );
  const packageScript = fs.readFileSync(
    path.join(PLUGIN_DIR, "scripts", "package-release.mjs"),
    "utf8",
  );
  const smokeScript = fs.readFileSync(
    path.join(PLUGIN_DIR, "scripts", "smoke-release-archive.mjs"),
    "utf8",
  );

  // Confirm package-release.mjs emits all expected archive and metadata filenames.
  assert.match(packageScript, /archiveBase\s*=\s*`brawn-v\$\{version\}`/);
  assert.match(packageScript, /codexArchiveBase\s*=\s*`brawn-codex-v\$\{version\}`/);
  assert.match(packageScript, /`\$\{archiveBase\}\.tar\.gz`/);
  assert.match(packageScript, /`\$\{archiveBase\}\.zip`/);
  assert.match(packageScript, /`\$\{codexArchiveBase\}\.tar\.gz`/);
  assert.match(packageScript, /`\$\{codexArchiveBase\}\.zip`/);
  assert.match(packageScript, /["']SHA256SUMS\.txt["']/);
  assert.match(packageScript, /["']update-manifest\.json["']/);

  // Confirm smoke-release-archive.mjs exercises both AGY and Codex archives + checksums.
  assert.match(smokeScript, /findMatchingArchive\(releaseDir,\s*["']brawn["']\)/);
  assert.match(smokeScript, /findMatchingArchive\(releaseDir,\s*["']brawn-codex["']\)/);
  assert.match(smokeScript, /["']SHA256SUMS\.txt["']/);

  const expectedAssets = [
    "release/brawn-v*.tar.gz",
    "release/brawn-v*.zip",
    "release/brawn-codex-v*.tar.gz",
    "release/brawn-codex-v*.zip",
    "release/SHA256SUMS.txt",
    "release/update-manifest.json",
  ];

  const uploadArtifactPaths = extractYamlActionBlockList(
    workflowYaml,
    "actions/upload-artifact",
    "path",
  );
  const ghReleaseFiles = extractYamlActionBlockList(
    workflowYaml,
    "softprops/action-gh-release",
    "files",
  );

  for (const asset of expectedAssets) {
    assert.ok(
      uploadArtifactPaths.includes(asset),
      `release.yml actions/upload-artifact path is missing ${asset}`,
    );
    assert.ok(
      ghReleaseFiles.includes(asset),
      `release.yml softprops/action-gh-release files is missing ${asset}`,
    );
  }
  assert.deepEqual(
    [...uploadArtifactPaths].sort(),
    [...ghReleaseFiles].sort(),
    "actions/upload-artifact path and softprops/action-gh-release files must list the exact same release assets",
  );
});
