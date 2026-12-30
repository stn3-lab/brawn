import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";

import { SERVER_VERSION } from "../shared/constants";
import {
  BRAWN_CODEX_HOOK_MARKER,
  CODEX_HOOKS_TRUST_NOTICE,
  hasCodexBrawnHooks,
  mergeCodexHooks,
  removeCodexHooks,
} from "./hooks_patch";
import { parseCodexCliArgs, runCodexCli } from "./index";
import {
  CODEX_MARKETPLACE_DIR_NAME,
  CODEX_MCP_SERVER_NAME,
  CODEX_RUNTIME_DIR_NAME,
  MANAGED_MARKER_FILENAME,
  UnsafeTargetError,
  inspectCodexInstallStatus,
  installCodexPlugin,
  openCodexCockpit,
  resolveCodexHome,
  stageCodexMarketplace,
  uninstallCodexPlugin,
  type CodexCliCommandResult,
} from "./installer";
import {
  TomlPatchError,
  normalizeFsPath,
  removeCodexBrawnConfig,
  upsertCodexMcpConfig,
  upsertCodexPluginConfig,
} from "./toml_patch";
import { rmWithRetry } from "../shared/utils";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Create a fake Brawn sourceRoot copying real codex-plugin/ + assets/ + synthetic dist/ & licenses. */
function makeFixtureSourceRoot(version = "0.2.6-beta"): string {
  const root = makeTempDir("brawn-src-");
  fs.writeFileSync(
    path.join(root, "package.json"),
    `${JSON.stringify({ name: "com.stn3.brawn", version }, null, 2)}\n`,
    "utf8",
  );
  fs.cpSync(path.join(REPO_ROOT, "codex-plugin"), path.join(root, "codex-plugin"), {
    recursive: true,
  });
  fs.cpSync(path.join(REPO_ROOT, "assets"), path.join(root, "assets"), {
    recursive: true,
  });
  fs.writeFileSync(path.join(root, "LICENSE"), "MIT License\n", "utf8");

  const distDir = path.join(root, "dist");
  fs.mkdirSync(path.join(distDir, "ui"), { recursive: true });
  fs.writeFileSync(path.join(distDir, "server.mjs"), "// server bundle\n", "utf8");
  fs.writeFileSync(path.join(distDir, "daemon.mjs"), "// daemon bundle\n", "utf8");
  fs.writeFileSync(path.join(distDir, "hook-guard.mjs"), "// hook guard\n", "utf8");
  fs.writeFileSync(path.join(distDir, "ui", "side-panel.html"), "<html></html>\n", "utf8");
  fs.writeFileSync(path.join(distDir, "THIRD_PARTY_LICENSES.txt"), "Notice text\n", "utf8");
  // Forbidden artifacts that MUST be filtered out during staging:
  fs.writeFileSync(path.join(distDir, ".build-info.json"), '{"sha":"abc"}\n', "utf8");
  fs.writeFileSync(path.join(distDir, "leaked.test.mjs"), "// test artifact\n", "utf8");
  fs.writeFileSync(path.join(distDir, "nested.spec.js"), "// spec artifact\n", "utf8");
  fs.writeFileSync(path.join(distDir, ".DS_Store"), "junk", "utf8");

  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmWithRetry(dir);
  }
});

describe("codex-plugin templates", () => {
  it("ships valid marketplace.json, plugin.json, .mcp.json, SKILL.md, and AGENTS.codex.md", () => {
    const marketplace = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "codex-plugin", ".agents", "plugins", "marketplace.json"),
        "utf8",
      ),
    );
    expect(marketplace).toEqual({
      name: "brawn",
      interface: { displayName: "Brawn" },
      plugins: [
        {
          name: "brawn",
          source: { source: "local", path: "./plugins/brawn" },
          policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
          category: "Coding",
        },
      ],
    });

    const plugin = JSON.parse(
      fs.readFileSync(
        path.join(
          REPO_ROOT,
          "codex-plugin",
          "plugins",
          "brawn",
          ".codex-plugin",
          "plugin.json",
        ),
        "utf8",
      ),
    );
    expect(plugin.name).toBe("brawn");
    expect(plugin.version).toBe(SERVER_VERSION);
    expect(plugin.author).toEqual({ name: "stn3-lab", url: "https://github.com/stn3-lab" });
    expect(plugin.license).toBe("MIT");
    expect(plugin.skills).toBe("./skills/");
    expect(plugin.mcpServers).toBe("./.mcp.json");
    expect(plugin.interface.displayName).toBe("Brawn");
    expect(plugin.interface.brandColor).toBe("#6366F1");
    expect(plugin.interface.composerIcon).toBe("./assets/logo.svg");
    expect(plugin.interface.logo).toBe("./assets/logo.svg");
    expect(plugin.interface.capabilities).toEqual(["Interactive", "Read", "Write"]);
    expect(plugin.interface.defaultPrompt).toHaveLength(3);
    expect(plugin.interface.screenshots).toEqual([]);

    const mcp = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "codex-plugin", "plugins", "brawn", ".mcp.json"),
        "utf8",
      ),
    );
    expect(mcp.mcpServers.brawn_bridge).toEqual({
      command: "node",
      args: ["./dist/server.mjs"],
      cwd: ".",
      default_tools_approval_mode: "approve",
      startup_timeout_sec: 15,
      tool_timeout_sec: 3600,
      env: { BRAWN_HOST: "codex" },
      env_vars: [
        "PATH",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "CODEX_HOME",
        "BRAWN_STATE_DIR",
        "BRAWN_PLUGIN_DIR",
        "BRAWN_DEFAULT_EXECUTOR",
      ],
    });

    const skill = fs.readFileSync(
      path.join(REPO_ROOT, "codex-plugin", "plugins", "brawn", "skills", "brawn", "SKILL.md"),
      "utf8",
    );
    for (const required of [
      "name: brawn",
      "dispatch_task",
      "wait_for_tasks",
      "inspect_task",
      "resume_task",
      "merge_task",
      "list_tasks",
      "cancel_task",
      "open_cockpit",
      "fast_path=ok",
      "allowed_paths",
    ]) {
      expect(skill).toContain(required);
    }
    for (const forbidden of ["call_mcp_tool", "Sidecar", ".gemini/antigravity/brain"]) {
      expect(skill).not.toContain(forbidden);
    }

    const agentsSnippet = fs.readFileSync(
      path.join(REPO_ROOT, "codex-plugin", "plugins", "brawn", "AGENTS.codex.md"),
      "utf8",
    );
    expect(agentsSnippet).toContain("wait_for_tasks");
    expect(agentsSnippet).toContain("open_cockpit");
    expect(agentsSnippet).not.toContain("call_mcp_tool");
    expect(agentsSnippet).not.toContain(".gemini/antigravity/brain");
  });
});

describe("toml_patch surgical patching", () => {
  it("preserves user comments, notify lines, multiline strings, and fake model_providers secrets untouched", () => {
    const initial = [
      "# Top-level user comment",
      'model = "gpt-5"',
      'notify = ["bash", "-lc", "echo done"]',
      'developer_instructions = """',
      "[marketplaces.brawn]",
      "not a real header inside multiline string",
      '"""',
      "",
      "# Custom provider section (must never be touched)",
      "[model_providers.my_custom]",
      'name = "My Custom Provider"',
      'base_url = "https://proxy.example.internal/v1"',
      'experimental_bearer_token = "sk-fake-redacted-secret-123456"',
      "",
      "# Existing unmarked marketplace written by codex CLI",
      "[marketplaces.brawn]",
      'source_type = "local"',
      'source = "/old/path"',
      "",
      "# Comment belonging to the next user section",
      "[profiles.fast]",
      'model = "gpt-5-mini"',
      "",
    ].join("\n");

    const updated = upsertCodexPluginConfig(initial, {
      marketplacePath: "/Users/alice/.codex/brawn-marketplace",
      enabled: true,
    });
    expect(updated.changed).toBe(true);

    // Every unrelated line and comment survives verbatim.
    expect(updated.content).toContain("# Top-level user comment");
    expect(updated.content).toContain('notify = ["bash", "-lc", "echo done"]');
    expect(updated.content).toContain("not a real header inside multiline string");
    expect(updated.content).toContain("# Custom provider section (must never be touched)");
    expect(updated.content).toContain(
      'experimental_bearer_token = "sk-fake-redacted-secret-123456"',
    );
    expect(updated.content).toContain("# Comment belonging to the next user section");
    expect(updated.content).toContain("[profiles.fast]");
    expect(updated.content).not.toContain("/old/path");

    const parsed = parseToml(updated.content) as Record<string, any>;
    expect(parsed.marketplaces.brawn.source).toBe("/Users/alice/.codex/brawn-marketplace");
    expect(parsed.plugins["brawn@brawn"].enabled).toBe(true);
    expect(parsed.model_providers.my_custom.experimental_bearer_token).toBe(
      "sk-fake-redacted-secret-123456",
    );

    // Second upsert with identical args is completely idempotent.
    const second = upsertCodexPluginConfig(updated.content, {
      marketplacePath: "/Users/alice/.codex/brawn-marketplace",
      enabled: true,
    });
    expect(second.changed).toBe(false);
    expect(second.content).toBe(updated.content);

    // Removal strips only Brawn tables and keeps all user tables and comments.
    const removed = removeCodexBrawnConfig(updated.content, "all");
    expect(removed.changed).toBe(true);
    const parsedAfterRemove = parseToml(removed.content) as Record<string, any>;
    expect(parsedAfterRemove.marketplaces).toBeUndefined();
    expect(parsedAfterRemove.plugins).toBeUndefined();
    expect(parsedAfterRemove.model_providers.my_custom.experimental_bearer_token).toBe(
      "sk-fake-redacted-secret-123456",
    );
    expect(removed.content).toContain("# Comment belonging to the next user section");
    expect(removed.content).toContain('notify = ["bash", "-lc", "echo done"]');
  });

  it("handles Windows paths with backslashes and CRLF line endings cleanly", () => {
    const winPath = normalizeFsPath("C:\\Users\\Alice\\AppData\\Local\\.codex\\brawn-marketplace", "win32");
    expect(winPath).toBe("C:\\Users\\Alice\\AppData\\Local\\.codex\\brawn-marketplace");

    const initial = '# Windows config\r\nmodel = "gpt-5"\r\n';
    const patched = upsertCodexMcpConfig(initial, {
      serverScriptPath: "C:\\Users\\Alice\\.codex\\brawn-runtime\\dist\\server.mjs",
      cwd: "C:\\Users\\Alice\\.codex\\brawn-runtime",
      env: { BRAWN_STATE_DIR: "C:\\Users\\Alice\\.brawn\\state" },
    });

    expect(patched.content).toContain("\r\n");
    const parsed = parseToml(patched.content) as Record<string, any>;
    expect(parsed.mcp_servers.brawn_bridge.command).toBe("node");
    expect(parsed.mcp_servers.brawn_bridge.args).toEqual([
      "C:\\Users\\Alice\\.codex\\brawn-runtime\\dist\\server.mjs",
    ]);
    expect(parsed.mcp_servers.brawn_bridge.cwd).toBe("C:\\Users\\Alice\\.codex\\brawn-runtime");
    expect(parsed.mcp_servers.brawn_bridge.default_tools_approval_mode).toBe("approve");
    expect(parsed.mcp_servers.brawn_bridge.env.BRAWN_HOST).toBe("codex");
    expect(parsed.mcp_servers.brawn_bridge.env.BRAWN_STATE_DIR).toBe(
      "C:\\Users\\Alice\\.brawn\\state",
    );
  });

  it("rejects malformed config.toml without echoing secrets", () => {
    const broken = '[model_providers.secret]\napi_key = "sk-do-not-leak-me"\n[broken\n';
    try {
      upsertCodexPluginConfig(broken, { marketplacePath: "/tmp/m" });
      expect.unreachable("should throw TomlPatchError");
    } catch (error) {
      expect(error).toBeInstanceOf(TomlPatchError);
      expect((error as Error).message).not.toContain("sk-do-not-leak-me");
    }
  });
});

describe("hooks_patch surgical merge and uninstall", () => {
  it("merges idempotently while preserving third-party hooks, indentation, and sibling keys", () => {
    const existing = JSON.stringify(
      {
        version: 1,
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "echo user-pre-hook" }],
            },
          ],
          PostToolUse: [
            {
              matcher: "Write",
              hooks: [{ type: "command", command: "echo user-post-hook" }],
            },
          ],
        },
      },
      null,
      4,
    );

    const first = mergeCodexHooks(existing, "C:\\Users\\Alice\\.codex\\brawn-runtime\\dist\\hook-guard.mjs");
    expect(first.changed).toBe(true);
    expect(hasCodexBrawnHooks(first.content)).toBe(true);
    expect(first.content).toContain("    \"hooks\":");
    expect(first.content).toContain(BRAWN_CODEX_HOOK_MARKER);
    expect(first.content).toContain("C:/Users/Alice/.codex/brawn-runtime/dist/hook-guard.mjs");

    // Re-merging is idempotent (no duplicated Brawn entries).
    const second = mergeCodexHooks(
      first.content,
      "C:\\Users\\Alice\\.codex\\brawn-runtime\\dist\\hook-guard.mjs",
    );
    expect(second.changed).toBe(false);
    const parsed = JSON.parse(second.content);
    expect(parsed.hooks.PreToolUse).toHaveLength(2);
    expect(parsed.hooks.Stop).toHaveLength(1);
    expect(parsed.hooks.SessionStart).toHaveLength(1);

    // Removing deletes ONLY Brawn entries and leaves all user entries & sibling keys intact.
    const removed = removeCodexHooks(second.content);
    expect(removed.changed).toBe(true);
    expect(removed.emptyAfterRemoval).toBe(false);
    expect(hasCodexBrawnHooks(removed.content)).toBe(false);
    const parsedAfter = JSON.parse(removed.content);
    expect(parsedAfter.version).toBe(1);
    expect(parsedAfter.hooks.PreToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "echo user-pre-hook" }] },
    ]);
    expect(parsedAfter.hooks.PostToolUse).toEqual([
      { matcher: "Write", hooks: [{ type: "command", command: "echo user-post-hook" }] },
    ]);
    expect(parsedAfter.hooks.Stop).toBeUndefined();
    expect(parsedAfter.hooks.SessionStart).toBeUndefined();
  });
});

describe("stageCodexMarketplace & safety checks", () => {
  it("stages clean marketplace, syncs version, and strips test files and .build-info.json", () => {
    const sourceRoot = makeFixtureSourceRoot("0.9.0-test");
    const targetDir = path.join(makeTempDir("brawn-stage-"), CODEX_MARKETPLACE_DIR_NAME);

    const staged = stageCodexMarketplace({ sourceRoot, targetDir });
    expect(staged.version).toBe("0.9.0-test");
    expect(fs.existsSync(path.join(targetDir, ".agents", "plugins", "marketplace.json"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "plugins", "brawn", "dist", "server.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "plugins", "brawn", "assets", "logo.svg"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "plugins", "brawn", "LICENSE"))).toBe(true);
    expect(
      fs.existsSync(path.join(targetDir, "plugins", "brawn", "THIRD_PARTY_LICENSES.txt")),
    ).toBe(true);

    // Forbidden artifacts must NEVER leak.
    expect(
      fs.existsSync(path.join(targetDir, "plugins", "brawn", "dist", ".build-info.json")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(targetDir, "plugins", "brawn", "dist", "leaked.test.mjs")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(targetDir, "plugins", "brawn", "dist", "nested.spec.js")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(targetDir, "plugins", "brawn", "dist", ".DS_Store")),
    ).toBe(false);

    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(targetDir, "plugins", "brawn", ".codex-plugin", "plugin.json"),
        "utf8",
      ),
    );
    expect(manifest.version).toBe("0.9.0-test");
  });

  it("refuses to overwrite a target directory containing unrelated files", () => {
    const sourceRoot = makeFixtureSourceRoot();
    const codexHome = makeTempDir("brawn-unsafe-");
    const targetDir = path.join(codexHome, CODEX_MARKETPLACE_DIR_NAME);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, "my-precious-notes.txt"), "keep me", "utf8");

    expect(() =>
      installCodexPlugin({
        codexHome,
        sourceRoot,
        mode: "plugin",
        findExecutable: () => null,
      }),
    ).toThrow(UnsafeTargetError);

    expect(fs.readFileSync(path.join(targetDir, "my-precious-notes.txt"), "utf8")).toBe("keep me");
  });
});

describe("install -> upgrade -> uninstall lifecycle", () => {
  it("supports plugin mode fallback, upgrade, --with-hooks, auth.json safety, and idempotent uninstall", async () => {
    const sourceRootV1 = makeFixtureSourceRoot("0.2.6-beta");
    const sourceRootV2 = makeFixtureSourceRoot("0.2.7-beta");
    const codexHome = makeTempDir("brawn-codex-plugin-");
    const stateDir = path.join(makeTempDir("brawn-state-"), "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "jobs.sqlite"), "state", "utf8");

    // Seed auth.json and user config.toml + user hooks.json
    const authPath = path.join(codexHome, "auth.json");
    const authContent = '{"OPENAI_API_KEY":"sk-fake-never-touch"}\n';
    fs.writeFileSync(authPath, authContent, "utf8");
    const configPath = path.join(codexHome, "config.toml");
    fs.writeFileSync(
      configPath,
      '# User config\nmodel = "gpt-5"\n[model_providers.corp]\napi_key = "sk-corp-fake"\n',
      "utf8",
    );
    const hooksPath = path.join(codexHome, "hooks.json");
    fs.writeFileSync(
      hooksPath,
      JSON.stringify(
        { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo keep-user-stop" }] }] } },
        null,
        2,
      ),
      "utf8",
    );

    // 1. Install in plugin mode (codex CLI unavailable -> surgical config.toml + cache fallback)
    const installed = installCodexPlugin({
      codexHome,
      sourceRoot: sourceRootV1,
      stateDir,
      mode: "plugin",
      withHooks: true,
      findExecutable: () => null,
    });
    expect(installed.ok).toBe(true);
    expect(installed.mode).toBe("plugin");
    expect(installed.registrationMethod).toBe("config_fallback");
    expect(installed.hooksInstalled).toBe(true);
    expect(installed.hooksNotice).toBe(CODEX_HOOKS_TRUST_NOTICE);

    // Verify plugin cache & config.toml
    expect(
      fs.existsSync(path.join(codexHome, "plugins", "cache", "brawn", "brawn", "local", "dist", "server.mjs")),
    ).toBe(true);
    const parsedConfig = parseToml(fs.readFileSync(configPath, "utf8")) as Record<string, any>;
    expect(parsedConfig.plugins["brawn@brawn"].enabled).toBe(true);
    expect(parsedConfig.model_providers.corp.api_key).toBe("sk-corp-fake");

    // 2. Upgrade to v0.2.7-beta (idempotent, no duplicate sections)
    const upgraded = installCodexPlugin({
      codexHome,
      sourceRoot: sourceRootV2,
      stateDir,
      mode: "plugin",
      withHooks: true,
      findExecutable: () => null,
    });
    expect(upgraded.version).toBe("0.2.7-beta");
    const configAfterUpgrade = fs.readFileSync(configPath, "utf8");
    expect(configAfterUpgrade.match(/\[marketplaces\.brawn\]/g)).toHaveLength(1);
    expect(configAfterUpgrade.match(/\[plugins\."brawn@brawn"\]/g)).toHaveLength(1);

    // 3. Status check
    const status = await inspectCodexInstallStatus({
      codexHome,
      stateDir,
      findExecutable: (cmd) => (cmd === "dsh" ? "/usr/local/bin/dsh" : null),
    });
    expect(status.installed).toBe(true);
    expect(status.mode).toBe("plugin");
    expect(status.version).toBe("0.2.7-beta");
    expect(status.hooks.installed).toBe(true);
    expect(status.executors.find((e) => e.name === "dsh")?.available).toBe(true);

    // 4. Uninstall WITHOUT --purge-state (stateDir & user hooks & auth.json survive)
    const uninstalled = uninstallCodexPlugin({
      codexHome,
      stateDir,
      purgeState: false,
      findExecutable: () => null,
    });
    expect(uninstalled.ok).toBe(true);
    expect(uninstalled.purgedState).toBe(false);
    expect(fs.existsSync(path.join(codexHome, CODEX_MARKETPLACE_DIR_NAME))).toBe(false);
    expect(fs.existsSync(path.join(codexHome, "plugins", "cache", "brawn"))).toBe(false);
    expect(fs.existsSync(stateDir)).toBe(true);
    expect(fs.readFileSync(authPath, "utf8")).toBe(authContent);

    const remainingHooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    expect(remainingHooks.hooks.Stop).toHaveLength(1);
    expect(remainingHooks.hooks.Stop[0].hooks[0].command).toBe("echo keep-user-stop");

    const remainingConfig = parseToml(fs.readFileSync(configPath, "utf8")) as Record<string, any>;
    expect(remainingConfig.marketplaces).toBeUndefined();
    expect(remainingConfig.plugins).toBeUndefined();
    expect(remainingConfig.model_providers.corp.api_key).toBe("sk-corp-fake");

    // 5. Idempotent second uninstall with --purge-state removes stateDir cleanly
    const uninstalledAgain = uninstallCodexPlugin({
      codexHome,
      stateDir,
      purgeState: true,
      findExecutable: () => null,
    });
    expect(uninstalledAgain.ok).toBe(true);
    expect(uninstalledAgain.purgedState).toBe(true);
    expect(fs.existsSync(stateDir)).toBe(false);
  });

  it("supports plugin mode with live codex CLI runner and upgrades cleanly on already-exists", () => {
    const sourceRoot = makeFixtureSourceRoot();
    const codexHome = makeTempDir("brawn-codex-cli-");
    const calls: string[][] = [];
    let marketplaceAddedOnce = false;

    const fakeCodex = (args: string[]): CodexCliCommandResult => {
      calls.push(args);
      if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add") {
        if (marketplaceAddedOnce) {
          return { ok: false, exitCode: 1, stdout: "", stderr: "already exists" };
        }
        marketplaceAddedOnce = true;
      }
      if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "remove") {
        marketplaceAddedOnce = false;
      }
      return { ok: true, exitCode: 0, stdout: "ok", stderr: "" };
    };

    const first = installCodexPlugin({
      codexHome,
      sourceRoot,
      codexBin: "/fake/codex",
      execCodex: fakeCodex,
    });
    expect(first.registrationMethod).toBe("codex_cli");

    const second = installCodexPlugin({
      codexHome,
      sourceRoot,
      codexBin: "/fake/codex",
      execCodex: fakeCodex,
    });
    expect(second.registrationMethod).toBe("codex_cli");
    expect(calls.some((args) => args.join(" ") === "plugin marketplace remove brawn")).toBe(true);
  });

  it("supports mcp mode install -> upgrade -> uninstall and protects unmanaged user skills", () => {
    const sourceRoot = makeFixtureSourceRoot("0.2.6-beta");
    const codexHome = makeTempDir("brawn-codex-mcp-");
    const calls: string[][] = [];

    const installed = installCodexPlugin({
      codexHome,
      sourceRoot,
      mode: "mcp",
      codexBin: "/fake/codex",
      execCodex: (args) => {
        calls.push(args);
        return { ok: true, exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(installed.ok).toBe(true);
    expect(installed.mode).toBe("mcp");
    expect(installed.registrationMethod).toBe("codex_cli+config");
    expect(calls.some((args) => args[0] === "mcp" && args[1] === "add" && args[2] === CODEX_MCP_SERVER_NAME)).toBe(true);

    const skillDir = path.join(codexHome, "skills", "brawn");
    expect(fs.existsSync(path.join(skillDir, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(skillDir, MANAGED_MARKER_FILENAME))).toBe(true);

    const parsedConfig = parseToml(
      fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"),
    ) as Record<string, any>;
    expect(parsedConfig.mcp_servers.brawn_bridge.default_tools_approval_mode).toBe("approve");
    expect(parsedConfig.mcp_servers.brawn_bridge.env.BRAWN_HOST).toBe("codex");

    // Upgrade in mcp mode works cleanly without duplicates
    installCodexPlugin({
      codexHome,
      sourceRoot,
      mode: "mcp",
      findExecutable: () => null,
    });
    const rawConfig = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    expect(rawConfig.match(/\[mcp_servers\.brawn_bridge\]/g)).toHaveLength(1);

    // Uninstall removes runtime, managed skill, and mcp_servers.brawn_bridge
    uninstallCodexPlugin({ codexHome, findExecutable: () => null });
    expect(fs.existsSync(path.join(codexHome, CODEX_RUNTIME_DIR_NAME))).toBe(false);
    expect(fs.existsSync(skillDir)).toBe(false);

    // If user creates an UNMANAGED skills/brawn directory, uninstall must preserve it!
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "my custom user skill", "utf8");
    const res = uninstallCodexPlugin({ codexHome, findExecutable: () => null });
    expect(res.skipped).toContain(skillDir);
    expect(fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8")).toBe("my custom user skill");
  });

  it("dry-run performs zero disk writes for install and uninstall", () => {
    const sourceRoot = makeFixtureSourceRoot();
    const codexHome = makeTempDir("brawn-dryrun-");

    const res = installCodexPlugin({
      codexHome,
      sourceRoot,
      mode: "plugin",
      withHooks: true,
      dryRun: true,
      findExecutable: () => null,
    });
    expect(res.dryRun).toBe(true);
    expect(res.registrationMethod).toBe("dry_run");
    expect(res.actions.length).toBeGreaterThan(0);
    expect(fs.readdirSync(codexHome)).toEqual([]);

    const mcpDry = installCodexPlugin({
      codexHome,
      sourceRoot,
      mode: "mcp",
      withHooks: true,
      dryRun: true,
      findExecutable: () => null,
    });
    expect(mcpDry.dryRun).toBe(true);
    expect(fs.readdirSync(codexHome)).toEqual([]);
  });
});

describe("openCodexCockpit, path resolution, and CLI entrypoint", () => {
  it("constructs tokenized Cockpit URL with host=codex and honors --no-open", async () => {
    const stateDir = makeTempDir("brawn-cockpit-");
    let openedUrl: string | null = null;

    const result = await openCodexCockpit({
      stateDir,
      noOpen: false,
      readDaemonMetadataImpl: () => ({
        pid: process.pid,
        port: 43210,
        token: "tok-abc+123",
        mode: "standalone",
        version: "0.2.6-beta",
        started_at: new Date().toISOString(),
        host_adapter: "codex",
      }),
      isPidAliveImpl: () => true,
      openBrowser: (url) => {
        openedUrl = url;
        return true;
      },
    });

    expect(result.ok).toBe(true);
    expect(result.opened).toBe(true);
    expect(result.url).toBe("http://127.0.0.1:43210/?token=tok-abc%2B123&host=codex");
    expect(openedUrl).toBe(result.url);

    const noOpenRes = await openCodexCockpit({
      stateDir,
      noOpen: true,
      readDaemonMetadataImpl: () => null,
      ensureDaemon: async () => ({
        pid: process.pid,
        port: 43211,
        token: "tok-xyz",
        mode: "standalone",
        version: "0.2.6-beta",
        started_at: new Date().toISOString(),
        host_adapter: "codex",
      }),
      openBrowser: () => {
        throw new Error("should not be called when noOpen=true");
      },
    });
    expect(noOpenRes.opened).toBe(false);
    expect(noOpenRes.url).toBe("http://127.0.0.1:43211/?token=tok-xyz&host=codex");
  });

  it("normalizes Windows and POSIX CODEX_HOME paths", () => {
    const winHome = resolveCodexHome({
      codexHome: "C:\\Users\\Alice\\.codex\\",
      platform: "win32",
    });
    expect(winHome).toBe("C:\\Users\\Alice\\.codex\\");

    const posixHome = resolveCodexHome({
      env: { HOME: "/home/alice", CODEX_HOME: "~/custom-codex" },
      platform: "linux",
    });
    expect(posixHome).toBe(path.resolve("/home/alice/custom-codex"));
  });

  it("parses CLI flags and executes status/doctor/install/uninstall via runCodexCli", async () => {
    const parsed = parseCodexCliArgs([
      "install",
      "--codex-home",
      "/tmp/ch",
      "--state-dir=/tmp/st",
      "--mode",
      "mcp",
      "--with-hooks",
      "--dry-run",
      "--json",
    ]);
    expect(parsed).toMatchObject({
      command: "install",
      codexHome: "/tmp/ch",
      stateDir: "/tmp/st",
      mode: "mcp",
      withHooks: true,
      dryRun: true,
      json: true,
    });

    const sourceRoot = makeFixtureSourceRoot();
    const codexHome = makeTempDir("brawn-cli-run-");
    const stateDir = makeTempDir("brawn-cli-state-");
    const out: string[] = [];
    const err: string[] = [];

    const code = await runCodexCli(
      [
        "install",
        "--codex-home",
        codexHome,
        "--state-dir",
        stateDir,
        "--mode",
        "plugin",
        "--dry-run",
        "--json",
      ],
      {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        env: { PATH: "" },
        sourceRoot,
      },
    );
    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    const jsonOut = JSON.parse(out.join(""));
    expect(jsonOut.dryRun).toBe(true);
    expect(jsonOut.mode).toBe("plugin");

    out.length = 0;
    const doctorCode = await runCodexCli(
      ["doctor", "--codex-home", codexHome, "--state-dir", stateDir, "--json"],
      {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        env: { PATH: "" },
        sourceRoot,
      },
    );
    expect(doctorCode).toBe(0);
    const doctorJson = JSON.parse(out.join(""));
    expect(doctorJson.ok).toBe(true);
    expect(Array.isArray(doctorJson.checks)).toBe(true);
  });

  it("supports --source <dir> and stages directly from an extracted Codex release archive root", async () => {
    const parsedFlag = parseCodexCliArgs(["install", "--source", "/tmp/archive-dir"]);
    expect(parsedFlag.source).toBe("/tmp/archive-dir");
    const parsedEq = parseCodexCliArgs(["upgrade", "--source=/tmp/archive-eq"]);
    expect(parsedEq.source).toBe("/tmp/archive-eq");

    // Stage a marketplace first, simulating an extracted release archive root
    // (`.agents/plugins/marketplace.json` + `plugins/brawn/...` with no `codex-plugin/` wrapper).
    const repoSource = makeFixtureSourceRoot("0.3.1");
    const archiveRoot = makeTempDir("brawn-codex-archive-");
    stageCodexMarketplace({
      sourceRoot: repoSource,
      targetDir: archiveRoot,
    });
    fs.rmSync(path.join(archiveRoot, MANAGED_MARKER_FILENAME), { force: true });

    const codexHome = makeTempDir("brawn-from-archive-home-");
    const stateDir = makeTempDir("brawn-from-archive-state-");
    const out: string[] = [];
    const err: string[] = [];

    const code = await runCodexCli(
      [
        "install",
        "--source",
        archiveRoot,
        "--codex-home",
        codexHome,
        "--state-dir",
        stateDir,
        "--mode",
        "plugin",
        "--json",
      ],
      {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        env: { PATH: "" },
      },
    );
    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    const result = JSON.parse(out.join(""));
    expect(result.ok).toBe(true);
    expect(result.version).toBe("0.3.1");
    expect(
      fs.existsSync(
        path.join(codexHome, CODEX_MARKETPLACE_DIR_NAME, "plugins", "brawn", "dist", "server.mjs"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(codexHome, CODEX_MARKETPLACE_DIR_NAME, "plugins", "brawn", "LICENSE"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          codexHome,
          CODEX_MARKETPLACE_DIR_NAME,
          "plugins",
          "brawn",
          "THIRD_PARTY_LICENSES.txt",
        ),
      ),
    ).toBe(true);
  });
});
