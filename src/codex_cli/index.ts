// Cross-platform CLI entrypoint for managing Brawn on Codex Desktop & CLI.
//
// Commands: install | upgrade | uninstall | status | doctor | cockpit

import * as path from "node:path";
import { SERVER_VERSION } from "../shared/constants";
import {
  checkNodeSqliteSupport,
  maybeReexecWithCompatibleNode,
} from "../shared/node_runtime";
import {
  inspectCodexInstallStatus,
  installCodexPlugin,
  openCodexCockpit,
  uninstallCodexPlugin,
  type CodexInstallMode,
  type CodexInstallStatus,
} from "./installer";

export type CodexCliCommand =
  | "install"
  | "upgrade"
  | "uninstall"
  | "status"
  | "doctor"
  | "cockpit"
  | "help";

export interface ParsedCodexCliArgs {
  command: CodexCliCommand;
  codexHome?: string;
  stateDir?: string;
  source?: string;
  mode?: CodexInstallMode;
  withHooks: boolean;
  purgeState: boolean;
  noOpen: boolean;
  dryRun: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env?: Record<string, string | undefined>;
  sourceRoot?: string;
}

export const CODEX_CLI_USAGE = `Brawn for Codex CLI (v${SERVER_VERSION})

Usage:
  brawn-codex <command> [options]

Commands:
  install     Install Brawn into Codex Desktop & CLI (default: --mode plugin)
  upgrade     Upgrade an existing Brawn installation in place
  uninstall   Cleanly remove Brawn from Codex (preserves user config & hooks)
  status      Show installation, Daemon, and executor status
  doctor      Run diagnostic checks for Codex + Brawn environment
  cockpit     Ensure the Brawn Daemon is running and open the Cockpit UI

Options:
  --codex-home <path>   Override Codex home directory (default: $CODEX_HOME or ~/.codex)
  --state-dir <path>    Override Brawn state directory
  --source <path>       Override Brawn source directory (repo checkout or extracted archive)
  --mode <plugin|mcp>   Install mode: native Codex plugin (default) or standalone MCP + skill
  --with-hooks          Merge optional Brawn guard hooks into hooks.json
  --purge-state         (uninstall) Also remove Brawn's state directory
  --no-open             (cockpit) Print the Cockpit URL without launching a browser
  --dry-run             Preview changes without writing to disk
  --json                Emit machine-readable JSON output
  -h, --help            Show this help message
  -v, --version         Print version
`;

const VALID_COMMANDS = new Set<string>([
  "install",
  "upgrade",
  "uninstall",
  "status",
  "doctor",
  "cockpit",
  "help",
]);

function requireFlagValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

export function parseCodexCliArgs(argv: readonly string[]): ParsedCodexCliArgs {
  const parsed: ParsedCodexCliArgs = {
    command: "help",
    withHooks: false,
    purgeState: false,
    noOpen: false,
    dryRun: false,
    json: false,
    help: false,
    version: false,
  };

  let commandSet = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      parsed.version = true;
      continue;
    }
    if (arg === "--with-hooks") {
      parsed.withHooks = true;
      continue;
    }
    if (arg === "--purge-state") {
      parsed.purgeState = true;
      continue;
    }
    if (arg === "--no-open") {
      parsed.noOpen = true;
      continue;
    }
    if (arg === "--dry-run") {
      parsed.dryRun = true;
      continue;
    }
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--codex-home") {
      parsed.codexHome = requireFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--codex-home=")) {
      parsed.codexHome = arg.slice("--codex-home=".length);
      continue;
    }
    if (arg === "--state-dir") {
      parsed.stateDir = requireFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--state-dir=")) {
      parsed.stateDir = arg.slice("--state-dir=".length);
      continue;
    }
    if (arg === "--source") {
      parsed.source = requireFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--source=")) {
      parsed.source = arg.slice("--source=".length);
      continue;
    }
    if (arg === "--mode") {
      const value = requireFlagValue(argv, i, arg);
      if (value !== "plugin" && value !== "mcp") {
        throw new Error(`Invalid --mode "${value}" (expected "plugin" or "mcp")`);
      }
      parsed.mode = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      if (value !== "plugin" && value !== "mcp") {
        throw new Error(`Invalid --mode "${value}" (expected "plugin" or "mcp")`);
      }
      parsed.mode = value;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (!commandSet) {
      if (!VALID_COMMANDS.has(arg)) {
        throw new Error(`Unknown command: ${arg}`);
      }
      parsed.command = arg as CodexCliCommand;
      commandSet = true;
      continue;
    }
    throw new Error(`Unexpected positional argument: ${arg}`);
  }

  return parsed;
}

interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

function buildDoctorChecks(status: CodexInstallStatus): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  const [majorStr, minorStr] = process.versions.node.split(".");
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  checks.push({
    name: "node",
    status: nodeOk ? "pass" : "warn",
    detail: `Node.js v${process.versions.node} (recommended >= 22.13.0)`,
  });

  checks.push({
    name: "codex-cli",
    status: status.codexCli.available ? "pass" : "warn",
    detail: status.codexCli.available
      ? `Found codex at ${status.codexCli.path}`
      : "codex binary not found in PATH (surgical config.toml fallback will be used)",
  });

  checks.push({
    name: "config.toml",
    status: status.config.valid ? "pass" : "fail",
    detail: !status.config.exists
      ? `Not yet created (${path.join(status.codexHome, "config.toml")})`
      : status.config.valid
        ? `Valid TOML (marketplace=${status.config.marketplaceRegistered}, plugin=${status.config.pluginEnabled}, mcp=${status.config.mcpRegistered})`
        : status.config.error ?? "Invalid TOML",
  });

  checks.push({
    name: "installation",
    status: status.installed ? "pass" : "warn",
    detail: status.installed
      ? `Installed (${status.mode} mode, version ${status.version ?? "unknown"})`
      : "Brawn is not installed in this Codex home",
  });

  if (status.marketplace.staged) {
    checks.push({
      name: "marketplace-bundle",
      status: status.marketplace.serverScriptPresent ? "pass" : "fail",
      detail: status.marketplace.serverScriptPresent
        ? "Marketplace dist/server.mjs present"
        : "Marketplace dist/server.mjs is missing (run npm run build before installing)",
    });
  }
  if (status.mcp.staged) {
    checks.push({
      name: "mcp-runtime-bundle",
      status: status.mcp.serverScriptPresent ? "pass" : "fail",
      detail: status.mcp.serverScriptPresent
        ? "MCP runtime dist/server.mjs present"
        : "MCP runtime dist/server.mjs is missing (run npm run build before installing)",
    });
  }

  checks.push({
    name: "hooks.json",
    status: status.hooks.valid ? "pass" : "fail",
    detail: !status.hooks.valid
      ? `Invalid JSON at ${status.hooks.path}`
      : status.hooks.installed
        ? `Brawn hooks active in ${status.hooks.path}`
        : "Optional hooks not enabled",
  });

  checks.push({
    name: "daemon",
    status: status.daemon.reachable ? "pass" : "warn",
    detail: status.daemon.reachable
      ? `Running on 127.0.0.1:${status.daemon.port} (pid ${status.daemon.pid})`
      : "Not currently running (starts automatically on first MCP tool call or `cockpit`)",
  });

  const availableExecutors = status.executors.filter((e) => e.available).map((e) => e.name);
  checks.push({
    name: "executors",
    status: availableExecutors.length > 0 ? "pass" : "warn",
    detail:
      availableExecutors.length > 0
        ? `Available: ${availableExecutors.join(", ")}`
        : "None of dsh, claude, codex, agy found in PATH",
  });

  return checks;
}

function formatStatusText(status: CodexInstallStatus): string {
  const lines = [
    `Brawn for Codex Status`,
    `  Installed:    ${status.installed ? `yes (${status.mode} mode, v${status.version ?? "unknown"})` : "no"}`,
    `  Codex Home:   ${status.codexHome}`,
    `  State Dir:    ${status.stateDir}`,
    `  Marketplace:  staged=${status.marketplace.staged}, registered=${status.marketplace.registered}`,
    `  Plugin:       enabled=${status.plugin.enabled}, cached=${status.plugin.cached}`,
    `  MCP Mode:     staged=${status.mcp.staged}, registered=${status.mcp.registered}, skillManaged=${status.mcp.skillManaged}`,
    `  Hooks:        ${status.hooks.installed ? "installed" : "not installed"}`,
    `  Daemon:       ${status.daemon.reachable ? `reachable (127.0.0.1:${status.daemon.port}, pid ${status.daemon.pid})` : "stopped"}`,
    `  Executors:    ${status.executors.map((e) => `${e.name}:${e.available ? "ok" : "missing"}`).join(", ")}`,
  ];
  if (status.warnings.length > 0) {
    lines.push("  Warnings:");
    for (const warning of status.warnings) {
      lines.push(`    - ${warning}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function runCodexCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<number> {
  const env = io.env ?? process.env;
  const nodeSupport = checkNodeSqliteSupport({ env });
  if (!nodeSupport.supported) {
    io.stderr(`${nodeSupport.message}\n`);
    return 1;
  }

  let parsed: ParsedCodexCliArgs;
  try {
    parsed = parseCodexCliArgs(argv);
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  if (parsed.version) {
    io.stdout(`${SERVER_VERSION}\n`);
    return 0;
  }
  if (parsed.help || parsed.command === "help") {
    io.stdout(CODEX_CLI_USAGE);
    return 0;
  }

  try {
    if (parsed.command === "install" || parsed.command === "upgrade") {
      let mode: CodexInstallMode = parsed.mode ?? "plugin";
      let withHooks = parsed.withHooks;

      if (parsed.command === "upgrade") {
        const current = await inspectCodexInstallStatus({
          codexHome: parsed.codexHome,
          stateDir: parsed.stateDir,
          env,
        });
        if (!parsed.mode && current.mode === "mcp") {
          mode = "mcp";
        }
        if (!parsed.withHooks && current.hooks.installed) {
          withHooks = true;
        }
      }

      const result = installCodexPlugin({
        codexHome: parsed.codexHome,
        sourceRoot: parsed.source ?? io.sourceRoot,
        stateDir: parsed.stateDir,
        mode,
        withHooks,
        dryRun: parsed.dryRun,
        env,
      });

      if (parsed.json) {
        io.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const verb = parsed.dryRun
          ? "Dry-run"
          : parsed.command === "upgrade"
            ? "Upgraded"
            : "Installed";
        io.stdout(
          `${verb} Brawn v${result.version} for Codex (${result.mode} mode -> ${result.targetDir})\n`,
        );
        for (const action of result.actions) {
          io.stdout(`  - ${action}\n`);
        }
        if (result.hooksNotice) {
          io.stdout(`Note: ${result.hooksNotice}\n`);
        }
        for (const warning of result.warnings) {
          io.stderr(`Warning: ${warning}\n`);
        }
      }
      return 0;
    }

    if (parsed.command === "uninstall") {
      const result = uninstallCodexPlugin({
        codexHome: parsed.codexHome,
        stateDir: parsed.stateDir,
        purgeState: parsed.purgeState,
        dryRun: parsed.dryRun,
        env,
      });

      if (parsed.json) {
        io.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const prefix = parsed.dryRun ? "Dry-run uninstall" : "Uninstalled";
        io.stdout(`${prefix} Brawn from ${result.codexHome}\n`);
        if (result.removed.length === 0) {
          io.stdout("  Nothing to remove (already clean).\n");
        } else {
          for (const item of result.removed) {
            io.stdout(`  - removed ${item}\n`);
          }
        }
        for (const warning of result.warnings) {
          io.stderr(`Warning: ${warning}\n`);
        }
      }
      return 0;
    }

    if (parsed.command === "status") {
      const status = await inspectCodexInstallStatus({
        codexHome: parsed.codexHome,
        stateDir: parsed.stateDir,
        env,
      });
      if (parsed.json) {
        io.stdout(`${JSON.stringify(status, null, 2)}\n`);
      } else {
        io.stdout(formatStatusText(status));
      }
      return 0;
    }

    if (parsed.command === "doctor") {
      const status = await inspectCodexInstallStatus({
        codexHome: parsed.codexHome,
        stateDir: parsed.stateDir,
        env,
      });
      const checks = buildDoctorChecks(status);
      const hasFail = checks.some((check) => check.status === "fail");
      if (parsed.json) {
        io.stdout(`${JSON.stringify({ ok: !hasFail, checks, status }, null, 2)}\n`);
      } else {
        io.stdout("Brawn for Codex Doctor\n");
        for (const check of checks) {
          const badge = check.status.toUpperCase().padEnd(4);
          io.stdout(`  [${badge}] ${check.name}: ${check.detail}\n`);
        }
      }
      return hasFail ? 1 : 0;
    }

    if (parsed.command === "cockpit") {
      const result = await openCodexCockpit({
        stateDir: parsed.stateDir,
        noOpen: parsed.noOpen,
        env,
      });
      if (parsed.json) {
        io.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout(`Brawn Cockpit: ${result.url}\n`);
        if (!parsed.noOpen && !result.opened) {
          io.stderr(
            `Warning: could not open browser automatically${result.error ? ` (${result.error})` : ""}; open the URL above manually.\n`,
          );
        }
      }
      return 0;
    }
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  return 0;
}

function isDirectEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const base = path.basename(argv1);
  return base === "codex-cli.mjs" || base === "index.ts" || base === "index.mjs";
}

if (isDirectEntrypoint()) {
  if (!maybeReexecWithCompatibleNode({ mode: "sync" }).reexeced) {
    runCodexCli(process.argv.slice(2))
      .then((code) => {
        process.exitCode = code;
      })
      .catch((error) => {
        process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      });
  }
}
