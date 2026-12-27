// Cross-platform programmatic installer, upgrader, uninstaller, status/doctor
// inspector, and Cockpit launcher for Brawn on Codex Desktop & CLI.
//
// Security invariant: this module NEVER reads, logs, prints, or modifies
// `<codexHome>/auth.json` or any `[model_providers.*]` credentials in `config.toml`.

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  ensureDaemonRunning,
  readDaemonMetadata,
  type EnsureDaemonOptions,
} from "../daemon/lifecycle";
import type { DaemonMetadata } from "../daemon/types";
import { PLUGIN_ROOT, SERVER_VERSION, resolveStateDir } from "../shared/constants";
import { findExecutableInPath } from "../shared/executable";
import { expandHomePath, isPidAlive, isRecord, resolveSpawnCommand } from "../shared/utils";
import {
  CODEX_HOOKS_TRUST_NOTICE,
  hasCodexBrawnHooks,
  installCodexHooksFile,
  mergeCodexHooks,
  removeCodexHooks,
  uninstallCodexHooksFile,
} from "./hooks_patch";
import {
  inspectCodexConfig,
  normalizeFsPath,
  parseTomlSafe,
  patchCodexConfigFile,
  removeCodexBrawnConfig,
  upsertCodexMcpConfig,
  upsertCodexPluginConfig,
  type CodexConfigInspection,
} from "./toml_patch";

export const MANAGED_MARKER_FILENAME = ".brawn-managed";
export const CODEX_MARKETPLACE_DIR_NAME = "brawn-marketplace";
export const CODEX_RUNTIME_DIR_NAME = "brawn-runtime";
export const CODEX_PLUGIN_NAME = "brawn";
export const CODEX_MARKETPLACE_NAME = "brawn";
export const CODEX_PLUGIN_SPEC = `${CODEX_PLUGIN_NAME}@${CODEX_MARKETPLACE_NAME}`;
export const CODEX_MCP_SERVER_NAME = "brawn_bridge";
export const LOCAL_EXECUTORS = ["dsh", "claude", "codex", "agy"] as const;

export type CodexInstallMode = "plugin" | "mcp";
export type LocalExecutorName = (typeof LOCAL_EXECUTORS)[number];

export class UnsafeTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeTargetError";
  }
}

export interface ManagedMarker {
  managedBy: "brawn-codex-cli";
  kind: "marketplace" | "runtime" | "skill" | "plugin-cache";
  version: string;
  updatedAt: string;
}

export interface CodexCliCommandResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export type CodexCliRunner = (
  args: string[],
  options: {
    codexBin: string;
    codexHome: string;
    env: Record<string, string | undefined>;
  },
) => CodexCliCommandResult;

export interface StageCodexMarketplaceOptions {
  sourceRoot: string;
  targetDir: string;
  version?: string;
  copyAssets?: boolean;
  copyDist?: boolean;
  dryRun?: boolean;
}

export interface StageCodexResult {
  targetDir: string;
  version: string;
  copiedFiles: string[];
  dryRun: boolean;
}

export interface InstallCodexPluginOptions {
  codexHome?: string;
  sourceRoot?: string;
  stateDir?: string;
  mode?: CodexInstallMode;
  withHooks?: boolean;
  dryRun?: boolean;
  codexBin?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  execCodex?: CodexCliRunner;
  findExecutable?: (command: string) => string | null;
  copyAssets?: boolean;
  copyDist?: boolean;
}

export interface InstallCodexPluginResult {
  ok: boolean;
  mode: CodexInstallMode;
  version: string;
  codexHome: string;
  targetDir: string;
  configPath: string;
  registrationMethod: "codex_cli" | "codex_cli+config" | "config_fallback" | "dry_run";
  hooksInstalled: boolean;
  hooksPath: string;
  hooksNotice?: string;
  dryRun: boolean;
  actions: string[];
  warnings: string[];
}

export interface UninstallCodexPluginOptions {
  codexHome?: string;
  stateDir?: string;
  purgeState?: boolean;
  dryRun?: boolean;
  codexBin?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  execCodex?: CodexCliRunner;
  findExecutable?: (command: string) => string | null;
}

export interface UninstallCodexPluginResult {
  ok: boolean;
  codexHome: string;
  stateDir: string;
  purgedState: boolean;
  dryRun: boolean;
  removed: string[];
  skipped: string[];
  warnings: string[];
}

export interface InspectCodexStatusOptions {
  codexHome?: string;
  stateDir?: string;
  codexBin?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  findExecutable?: (command: string) => string | null;
  fetchImpl?: (
    input: string,
    init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
  ) => Promise<{ ok: boolean; status: number }>;
  isPidAliveImpl?: (pid: number) => boolean;
}

export interface CodexExecutorStatus {
  name: LocalExecutorName;
  available: boolean;
  path: string | null;
}

export interface CodexInstallStatus {
  installed: boolean;
  mode: "plugin" | "mcp" | "both" | "none";
  version: string | null;
  codexHome: string;
  stateDir: string;
  config: CodexConfigInspection;
  marketplace: {
    staged: boolean;
    registered: boolean;
    path: string;
    serverScriptPresent: boolean;
  };
  plugin: {
    present: boolean;
    enabled: boolean;
    cached: boolean;
    cachePath: string;
  };
  mcp: {
    staged: boolean;
    registered: boolean;
    runtimePath: string;
    skillPath: string;
    skillManaged: boolean;
    serverScriptPresent: boolean;
  };
  hooks: {
    installed: boolean;
    path: string;
    valid: boolean;
  };
  codexCli: {
    available: boolean;
    path: string | null;
  };
  daemon: {
    reachable: boolean;
    pid: number | null;
    port: number | null;
    version: string | null;
  };
  executors: CodexExecutorStatus[];
  warnings: string[];
}

export interface OpenCodexCockpitOptions {
  stateDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  noOpen?: boolean;
  ensureDaemon?: (options: EnsureDaemonOptions) => Promise<DaemonMetadata>;
  readDaemonMetadataImpl?: (dataDir: string) => DaemonMetadata | null;
  isPidAliveImpl?: (pid: number) => boolean;
  openBrowser?: (url: string) => Promise<boolean> | boolean;
}

export interface OpenCodexCockpitResult {
  ok: boolean;
  url: string;
  opened: boolean;
  port: number;
  pid: number;
  error?: string;
}

const IGNORED_COPY_NAMES = new Set([".DS_Store", "Thumbs.db", ".build-info.json"]);
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/i;

function resolveHomeDir(env: Record<string, string | undefined>): string {
  return (env.HOME ?? env.USERPROFILE ?? "").trim() || os.homedir();
}

/** Resolve `<codexHome>` honoring explicit override, `CODEX_HOME`, or `~/.codex`. */
export function resolveCodexHome(options: {
  codexHome?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
} = {}): string {
  const env = options.env ?? process.env;
  const homeDir = resolveHomeDir(env);
  const raw = (options.codexHome ?? env.CODEX_HOME ?? "").trim();
  if (raw) {
    const expanded = expandHomePath(raw, homeDir);
    if (options.platform === "win32" && /^[A-Za-z]:[\\/]/.test(expanded)) {
      return path.win32.normalize(expanded);
    }
    return path.resolve(expanded);
  }
  return path.join(homeDir, ".codex");
}

function readPackageVersion(sourceRoot: string): string {
  for (const candidate of [
    path.join(sourceRoot, "package.json"),
    path.join(sourceRoot, "plugins", CODEX_PLUGIN_NAME, ".codex-plugin", "plugin.json"),
  ]) {
    try {
      const raw = fs.readFileSync(candidate, "utf8");
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next candidate.
    }
  }
  return SERVER_VERSION;
}

function readManagedMarker(dirPath: string): ManagedMarker | null {
  const markerPath = path.join(dirPath, MANAGED_MARKER_FILENAME);
  if (!fs.existsSync(markerPath)) return null;
  try {
    const raw = fs.readFileSync(markerPath, "utf8");
    const parsed = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed.managedBy === "brawn-codex-cli" &&
      typeof parsed.kind === "string" &&
      typeof parsed.version === "string"
    ) {
      return parsed as unknown as ManagedMarker;
    }
  } catch {
    // Malformed marker is treated as not managed.
  }
  return null;
}

function writeManagedMarker(
  dirPath: string,
  kind: ManagedMarker["kind"],
  version: string,
): void {
  const marker: ManagedMarker = {
    managedBy: "brawn-codex-cli",
    kind,
    version,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(
    path.join(dirPath, MANAGED_MARKER_FILENAME),
    `${JSON.stringify(marker, null, 2)}\n`,
    "utf8",
  );
}

function isRecognizedUnmarkedMarketplace(dirPath: string): boolean {
  try {
    const entries = fs.readdirSync(dirPath);
    if (entries.length === 0) return true;
    const allowedTopLevel = new Set([".agents", "plugins", MANAGED_MARKER_FILENAME]);
    if (entries.some((entry) => !allowedTopLevel.has(entry))) {
      return false;
    }
    const marketplacePath = path.join(dirPath, ".agents", "plugins", "marketplace.json");
    if (!fs.existsSync(marketplacePath)) return false;
    const parsed = JSON.parse(fs.readFileSync(marketplacePath, "utf8"));
    return isRecord(parsed) && parsed.name === CODEX_MARKETPLACE_NAME;
  } catch {
    return false;
  }
}

/**
 * Verify `targetDir` is safe to replace or remove (does not exist, is empty,
 * carries Brawn's `.brawn-managed` marker, or for marketplaces matches Brawn's
 * exact layout with no unrelated entries).
 */
export function assertSafeManagedTarget(
  targetDir: string,
  expectedKind: ManagedMarker["kind"],
): void {
  if (!fs.existsSync(targetDir)) return;
  const stat = fs.lstatSync(targetDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new UnsafeTargetError(
      `Refusing to overwrite non-directory target: ${targetDir}`,
    );
  }
  const entries = fs.readdirSync(targetDir);
  if (entries.length === 0) return;

  const marker = readManagedMarker(targetDir);
  if (marker !== null) {
    if (marker.kind === expectedKind) return;
    throw new UnsafeTargetError(
      `Refusing to overwrite ${targetDir}: managed as "${marker.kind}", expected "${expectedKind}"`,
    );
  }

  if (expectedKind === "marketplace" && isRecognizedUnmarkedMarketplace(targetDir)) {
    return;
  }

  throw new UnsafeTargetError(
    `Refusing to overwrite ${targetDir}: directory contains unrelated or unmanaged files (missing ${MANAGED_MARKER_FILENAME})`,
  );
}

function shouldSkipStagingEntry(name: string, options: { skipTopLevelNotices?: boolean } = {}): boolean {
  if (IGNORED_COPY_NAMES.has(name)) return true;
  if (TEST_FILE_RE.test(name)) return true;
  if (options.skipTopLevelNotices && name === "THIRD_PARTY_LICENSES.txt") return true;
  return false;
}

function copyFilteredDir(
  srcDir: string,
  destDir: string,
  relBase: string,
  copied: string[],
  options: { skipTopLevelNotices?: boolean } = {},
): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (shouldSkipStagingEntry(entry.name, options)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const relPath = path.posix.join(relBase, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(srcPath, destPath, relPath, copied);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      copied.push(relPath);
    }
  }
}

function assertNoForbiddenArtifacts(rootDir: string): void {
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === ".build-info.json" || TEST_FILE_RE.test(entry.name)) {
        throw new Error(`Forbidden artifact leaked into staged output: ${path.join(current, entry.name)}`);
      }
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name));
      }
    }
  };
  walk(rootDir);
}

function replaceDirectoryAtomically(stagingDir: string, targetDir: string): void {
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const backupDir = fs.existsSync(targetDir)
    ? path.join(parent, `.${path.basename(targetDir)}.bak.${process.pid}.${Date.now()}`)
    : null;

  try {
    if (backupDir !== null) {
      fs.renameSync(targetDir, backupDir);
    }
    fs.renameSync(stagingDir, targetDir);
    if (backupDir !== null) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (error) {
    if (backupDir !== null && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
      try {
        fs.renameSync(backupDir, targetDir);
      } catch {
        // Best effort rollback.
      }
    }
    throw error;
  }
}

function hasRequiredTemplateFiles(root: string): boolean {
  return [
    path.join(root, ".agents", "plugins", "marketplace.json"),
    path.join(root, "plugins", "brawn", ".codex-plugin", "plugin.json"),
    path.join(root, "plugins", "brawn", ".mcp.json"),
    path.join(root, "plugins", "brawn", "skills", "brawn", "SKILL.md"),
  ].every((filePath) => fs.existsSync(filePath));
}

function resolveTemplateRoot(sourceRoot: string): string {
  const repoTemplateRoot = path.join(sourceRoot, "codex-plugin");
  if (hasRequiredTemplateFiles(repoTemplateRoot)) {
    return repoTemplateRoot;
  }
  if (hasRequiredTemplateFiles(sourceRoot)) {
    return sourceRoot;
  }

  const required = [
    path.join(repoTemplateRoot, ".agents", "plugins", "marketplace.json"),
    path.join(repoTemplateRoot, "plugins", "brawn", ".codex-plugin", "plugin.json"),
    path.join(repoTemplateRoot, "plugins", "brawn", ".mcp.json"),
    path.join(repoTemplateRoot, "plugins", "brawn", "skills", "brawn", "SKILL.md"),
  ];
  for (const filePath of required) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Required Codex plugin template file is missing: ${filePath}`);
    }
  }
  return repoTemplateRoot;
}

function firstExistingPath(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolvePayloadPaths(sourceRoot: string, templateRoot: string): {
  assetsSrc: string | null;
  distSrc: string | null;
  licenseSrc: string | null;
  thirdPartySrc: string | null;
} {
  const isArchiveRoot = path.resolve(templateRoot) === path.resolve(sourceRoot);
  const archivePluginRoot = path.join(sourceRoot, "plugins", CODEX_PLUGIN_NAME);
  return {
    assetsSrc: firstExistingPath(
      isArchiveRoot
        ? [path.join(archivePluginRoot, "assets"), path.join(sourceRoot, "assets")]
        : [path.join(sourceRoot, "assets")],
    ),
    distSrc: firstExistingPath(
      isArchiveRoot
        ? [path.join(archivePluginRoot, "dist"), path.join(sourceRoot, "dist")]
        : [path.join(sourceRoot, "dist")],
    ),
    licenseSrc: firstExistingPath(
      isArchiveRoot
        ? [path.join(archivePluginRoot, "LICENSE"), path.join(sourceRoot, "LICENSE")]
        : [path.join(sourceRoot, "LICENSE")],
    ),
    thirdPartySrc: firstExistingPath(
      isArchiveRoot
        ? [
            path.join(archivePluginRoot, "THIRD_PARTY_LICENSES.txt"),
            path.join(sourceRoot, "dist", "THIRD_PARTY_LICENSES.txt"),
            path.join(sourceRoot, "THIRD_PARTY_LICENSES.txt"),
          ]
        : [
            path.join(sourceRoot, "dist", "THIRD_PARTY_LICENSES.txt"),
            path.join(sourceRoot, "THIRD_PARTY_LICENSES.txt"),
          ],
    ),
  };
}

/**
 * Stage the complete self-contained Brawn Codex local marketplace directory.
 *
 * Syncs `plugin.json` version from `options.version` / `package.json` / `SERVER_VERSION`,
 * copies assets, dist (filtering out test files and `.build-info.json`), LICENSE,
 * and THIRD_PARTY_LICENSES.txt, and guards against overwriting unrelated user files.
 */
export function stageCodexMarketplace(
  options: StageCodexMarketplaceOptions,
): StageCodexResult {
  const sourceRoot = path.resolve(options.sourceRoot);
  const targetDir = path.resolve(options.targetDir);
  const version = options.version ?? readPackageVersion(sourceRoot);
  const copyAssets = options.copyAssets ?? true;
  const copyDist = options.copyDist ?? true;
  const templateRoot = resolveTemplateRoot(sourceRoot);

  assertSafeManagedTarget(targetDir, "marketplace");

  if (options.dryRun) {
    return {
      targetDir,
      version,
      copiedFiles: [],
      dryRun: true,
    };
  }

  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(parent, ".brawn-marketplace-stage-"));
  const copied: string[] = [];

  try {
    // 1. Marketplace manifest
    const marketplaceDest = path.join(stagingDir, ".agents", "plugins", "marketplace.json");
    fs.mkdirSync(path.dirname(marketplaceDest), { recursive: true });
    fs.copyFileSync(
      path.join(templateRoot, ".agents", "plugins", "marketplace.json"),
      marketplaceDest,
    );
    copied.push(".agents/plugins/marketplace.json");

    // 2. Plugin manifest with synced version
    const pluginRootDest = path.join(stagingDir, "plugins", "brawn");
    const pluginManifestSrc = path.join(
      templateRoot,
      "plugins",
      "brawn",
      ".codex-plugin",
      "plugin.json",
    );
    const pluginManifest = JSON.parse(fs.readFileSync(pluginManifestSrc, "utf8")) as Record<
      string,
      unknown
    >;
    pluginManifest.version = version;
    const pluginManifestDest = path.join(pluginRootDest, ".codex-plugin", "plugin.json");
    fs.mkdirSync(path.dirname(pluginManifestDest), { recursive: true });
    fs.writeFileSync(pluginManifestDest, `${JSON.stringify(pluginManifest, null, 2)}\n`, "utf8");
    copied.push("plugins/brawn/.codex-plugin/plugin.json");

    // 3. .mcp.json
    fs.copyFileSync(
      path.join(templateRoot, "plugins", "brawn", ".mcp.json"),
      path.join(pluginRootDest, ".mcp.json"),
    );
    copied.push("plugins/brawn/.mcp.json");

    // 4. Skills and AGENTS.codex.md
    copyFilteredDir(
      path.join(templateRoot, "plugins", "brawn", "skills"),
      path.join(pluginRootDest, "skills"),
      "plugins/brawn/skills",
      copied,
    );
    const agentsCodexSrc = path.join(templateRoot, "plugins", "brawn", "AGENTS.codex.md");
    if (fs.existsSync(agentsCodexSrc)) {
      fs.copyFileSync(agentsCodexSrc, path.join(pluginRootDest, "AGENTS.codex.md"));
      copied.push("plugins/brawn/AGENTS.codex.md");
    }

    // 5. Assets
    const payloadPaths = resolvePayloadPaths(sourceRoot, templateRoot);
    if (copyAssets && payloadPaths.assetsSrc) {
      copyFilteredDir(
        payloadPaths.assetsSrc,
        path.join(pluginRootDest, "assets"),
        "plugins/brawn/assets",
        copied,
      );
    }

    // 6. Dist bundles (filtered to exclude test files, .build-info.json, and top-level notice)
    if (copyDist && payloadPaths.distSrc) {
      copyFilteredDir(
        payloadPaths.distSrc,
        path.join(pluginRootDest, "dist"),
        "plugins/brawn/dist",
        copied,
        { skipTopLevelNotices: true },
      );
    }

    // 7. Legal notices
    if (payloadPaths.licenseSrc) {
      fs.copyFileSync(payloadPaths.licenseSrc, path.join(pluginRootDest, "LICENSE"));
      copied.push("plugins/brawn/LICENSE");
    }
    if (payloadPaths.thirdPartySrc) {
      fs.copyFileSync(
        payloadPaths.thirdPartySrc,
        path.join(pluginRootDest, "THIRD_PARTY_LICENSES.txt"),
      );
      copied.push("plugins/brawn/THIRD_PARTY_LICENSES.txt");
    }

    assertNoForbiddenArtifacts(stagingDir);
    writeManagedMarker(stagingDir, "marketplace", version);
    replaceDirectoryAtomically(stagingDir, targetDir);
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }

  return {
    targetDir,
    version,
    copiedFiles: copied,
    dryRun: false,
  };
}

/** Stage the standalone Brawn runtime directory for `--mode mcp` installations. */
export function stageCodexRuntime(
  options: StageCodexMarketplaceOptions,
): StageCodexResult {
  const sourceRoot = path.resolve(options.sourceRoot);
  const targetDir = path.resolve(options.targetDir);
  const version = options.version ?? readPackageVersion(sourceRoot);
  const copyAssets = options.copyAssets ?? true;
  const copyDist = options.copyDist ?? true;
  const templateRoot = resolveTemplateRoot(sourceRoot);

  assertSafeManagedTarget(targetDir, "runtime");

  if (options.dryRun) {
    return { targetDir, version, copiedFiles: [], dryRun: true };
  }

  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(parent, ".brawn-runtime-stage-"));
  const copied: string[] = [];

  try {
    const payloadPaths = resolvePayloadPaths(sourceRoot, templateRoot);
    if (copyDist && payloadPaths.distSrc) {
      copyFilteredDir(payloadPaths.distSrc, path.join(stagingDir, "dist"), "dist", copied, {
        skipTopLevelNotices: true,
      });
    }
    if (copyAssets && payloadPaths.assetsSrc) {
      copyFilteredDir(payloadPaths.assetsSrc, path.join(stagingDir, "assets"), "assets", copied);
    }
    copyFilteredDir(
      path.join(templateRoot, "plugins", "brawn", "skills"),
      path.join(stagingDir, "skills"),
      "skills",
      copied,
    );
    const agentsCodexSrc = path.join(templateRoot, "plugins", "brawn", "AGENTS.codex.md");
    if (fs.existsSync(agentsCodexSrc)) {
      fs.copyFileSync(agentsCodexSrc, path.join(stagingDir, "AGENTS.codex.md"));
      copied.push("AGENTS.codex.md");
    }
    if (payloadPaths.licenseSrc) {
      fs.copyFileSync(payloadPaths.licenseSrc, path.join(stagingDir, "LICENSE"));
      copied.push("LICENSE");
    }
    if (payloadPaths.thirdPartySrc) {
      fs.copyFileSync(payloadPaths.thirdPartySrc, path.join(stagingDir, "THIRD_PARTY_LICENSES.txt"));
      copied.push("THIRD_PARTY_LICENSES.txt");
    }

    assertNoForbiddenArtifacts(stagingDir);
    writeManagedMarker(stagingDir, "runtime", version);
    replaceDirectoryAtomically(stagingDir, targetDir);
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }

  return { targetDir, version, copiedFiles: copied, dryRun: false };
}

function defaultExecCodex(
  args: string[],
  options: {
    codexBin: string;
    codexHome: string;
    env: Record<string, string | undefined>;
  },
): CodexCliCommandResult {
  try {
    const cmd = resolveSpawnCommand(options.codexBin, args, process.platform, options.env);
    const result = spawnSync(cmd.command, cmd.args, {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: cmd.windowsVerbatimArguments,
      timeout: 15_000,
      env: {
        ...options.env,
        CODEX_HOME: options.codexHome,
      } as NodeJS.ProcessEnv,
    });
    if (result.error) {
      return {
        ok: false,
        exitCode: null,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        error: result.error.message,
      };
    }
    return {
      ok: result.status === 0,
      exitCode: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } catch (error) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function syncLocalPluginCache(
  marketplaceDir: string,
  codexHome: string,
  version: string,
): string {
  const pluginSrc = path.join(marketplaceDir, "plugins", CODEX_PLUGIN_NAME);
  const cacheTarget = path.join(
    codexHome,
    "plugins",
    "cache",
    CODEX_MARKETPLACE_NAME,
    CODEX_PLUGIN_NAME,
    "local",
  );
  const parent = path.dirname(cacheTarget);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, ".brawn-cache-stage-"));
  const copied: string[] = [];
  try {
    copyFilteredDir(pluginSrc, staging, "", copied);
    writeManagedMarker(staging, "plugin-cache", version);
    replaceDirectoryAtomically(staging, cacheTarget);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return cacheTarget;
}

function stageManagedSkill(
  sourceSkillDir: string,
  targetSkillDir: string,
  version: string,
  dryRun: boolean,
): void {
  assertSafeManagedTarget(targetSkillDir, "skill");
  if (dryRun) return;
  const parent = path.dirname(targetSkillDir);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, ".brawn-skill-stage-"));
  const copied: string[] = [];
  try {
    copyFilteredDir(sourceSkillDir, staging, "", copied);
    writeManagedMarker(staging, "skill", version);
    replaceDirectoryAtomically(staging, targetSkillDir);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function registerViaCodexPluginCli(
  runner: CodexCliRunner,
  codexBin: string,
  codexHome: string,
  marketplaceDir: string,
  env: Record<string, string | undefined>,
): { ok: boolean; warnings: string[] } {
  const warnings: string[] = [];
  const call = (args: string[]) => runner(args, { codexBin, codexHome, env });

  let marketRes = call(["plugin", "marketplace", "add", marketplaceDir]);
  if (!marketRes.ok) {
    // Handle upgrades where the marketplace already exists cleanly.
    call(["plugin", "marketplace", "remove", CODEX_MARKETPLACE_NAME]);
    marketRes = call(["plugin", "marketplace", "add", marketplaceDir]);
  }
  if (!marketRes.ok) {
    warnings.push(
      `codex plugin marketplace add failed (${marketRes.error ?? (marketRes.stderr.trim() || `exit ${marketRes.exitCode}`)}); falling back to surgical config.toml install`,
    );
    return { ok: false, warnings };
  }

  let pluginRes = call(["plugin", "add", CODEX_PLUGIN_SPEC]);
  if (!pluginRes.ok) {
    call(["plugin", "remove", CODEX_PLUGIN_SPEC]);
    pluginRes = call(["plugin", "add", CODEX_PLUGIN_SPEC]);
  }
  if (!pluginRes.ok) {
    warnings.push(
      `codex plugin add failed (${pluginRes.error ?? (pluginRes.stderr.trim() || `exit ${pluginRes.exitCode}`)}); falling back to surgical config.toml install`,
    );
    return { ok: false, warnings };
  }

  return { ok: true, warnings };
}

/**
 * Install or upgrade Brawn for Codex Desktop & CLI in `plugin` (default) or `mcp` mode.
 */
export function installCodexPlugin(
  options: InstallCodexPluginOptions = {},
): InstallCodexPluginResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const mode: CodexInstallMode = options.mode ?? "plugin";
  const withHooks = options.withHooks === true;
  const dryRun = options.dryRun === true;
  const sourceRoot = path.resolve(options.sourceRoot ?? PLUGIN_ROOT);
  const codexHome = resolveCodexHome({ codexHome: options.codexHome, env, platform });
  const configPath = path.join(codexHome, "config.toml");
  const hooksPath = path.join(codexHome, "hooks.json");
  const version = readPackageVersion(sourceRoot);
  const actions: string[] = [];
  const warnings: string[] = [];

  // Validate templates & existing user config files before making any mutations.
  const templateRoot = resolveTemplateRoot(sourceRoot);
  if (fs.existsSync(configPath)) {
    const existingToml = fs.readFileSync(configPath, "utf8");
    if (existingToml.trim().length > 0) {
      parseTomlSafe(existingToml);
    }
  }
  if (withHooks && fs.existsSync(hooksPath)) {
    // Validate existing hooks.json parseability before touching disk.
    mergeCodexHooks(fs.readFileSync(hooksPath, "utf8"), "placeholder");
  }

  const findExec =
    options.findExecutable ??
    ((cmd: string) => findExecutableInPath(cmd, env, { platform }));
  const resolvedCodexBin = options.codexBin ?? findExec("codex");
  const runner = options.execCodex ?? defaultExecCodex;

  let targetDir: string;
  let hookGuardPath: string;
  let registrationMethod: InstallCodexPluginResult["registrationMethod"] = "dry_run";

  if (mode === "plugin") {
    targetDir = path.join(codexHome, CODEX_MARKETPLACE_DIR_NAME);
    hookGuardPath = path.join(targetDir, "plugins", CODEX_PLUGIN_NAME, "dist", "hook-guard.mjs");

    // Pre-check ownership safety (also runs during dryRun).
    assertSafeManagedTarget(targetDir, "marketplace");
    actions.push(`stage marketplace -> ${targetDir}`);

    if (!dryRun) {
      stageCodexMarketplace({
        sourceRoot,
        targetDir,
        version,
        copyAssets: options.copyAssets,
        copyDist: options.copyDist,
      });

      let registeredViaCli = false;
      if (resolvedCodexBin) {
        const cliResult = registerViaCodexPluginCli(
          runner,
          resolvedCodexBin,
          codexHome,
          targetDir,
          env,
        );
        warnings.push(...cliResult.warnings);
        registeredViaCli = cliResult.ok;
      }

      if (registeredViaCli) {
        registrationMethod = "codex_cli";
        actions.push(`registered ${CODEX_PLUGIN_SPEC} via codex CLI`);
      } else {
        const normalizedMarketplace = normalizeFsPath(targetDir, platform);
        patchCodexConfigFile(configPath, (existing) =>
          upsertCodexPluginConfig(existing, {
            marketplacePath: normalizedMarketplace,
            enabled: true,
          }),
        );
        const cachePath = syncLocalPluginCache(targetDir, codexHome, version);
        registrationMethod = "config_fallback";
        actions.push(`patched ${configPath} with [marketplaces.brawn] and [plugins."brawn@brawn"]`);
        actions.push(`synced local plugin cache -> ${cachePath}`);
      }
    } else {
      actions.push(
        resolvedCodexBin
          ? `register ${CODEX_PLUGIN_SPEC} via codex CLI (fallback: patch ${configPath})`
          : `patch ${configPath} with [marketplaces.brawn] and [plugins."brawn@brawn"]`,
      );
    }
  } else {
    targetDir = path.join(codexHome, CODEX_RUNTIME_DIR_NAME);
    const skillTargetDir = path.join(codexHome, "skills", CODEX_PLUGIN_NAME);
    const serverScriptPath = normalizeFsPath(path.join(targetDir, "dist", "server.mjs"), platform);
    const normalizedRuntimeDir = normalizeFsPath(targetDir, platform);
    hookGuardPath = path.join(targetDir, "dist", "hook-guard.mjs");

    // Pre-check ownership safety for both runtime and skill directories.
    assertSafeManagedTarget(targetDir, "runtime");
    assertSafeManagedTarget(skillTargetDir, "skill");
    actions.push(`stage runtime -> ${targetDir}`);
    actions.push(`install managed skill -> ${skillTargetDir}`);

    const mcpEnv: Record<string, string> = { BRAWN_HOST: "codex" };
    if (options.stateDir) {
      mcpEnv.BRAWN_STATE_DIR = normalizeFsPath(path.resolve(options.stateDir), platform);
    }

    if (!dryRun) {
      stageCodexRuntime({
        sourceRoot,
        targetDir,
        version,
        copyAssets: options.copyAssets,
        copyDist: options.copyDist,
      });
      stageManagedSkill(
        path.join(templateRoot, "plugins", CODEX_PLUGIN_NAME, "skills", CODEX_PLUGIN_NAME),
        skillTargetDir,
        version,
        false,
      );

      let cliAdded = false;
      if (resolvedCodexBin) {
        runner(["mcp", "remove", CODEX_MCP_SERVER_NAME], {
          codexBin: resolvedCodexBin,
          codexHome,
          env,
        });
        const addRes = runner(
          [
            "mcp",
            "add",
            CODEX_MCP_SERVER_NAME,
            "--env",
            "BRAWN_HOST=codex",
            "--",
            "node",
            serverScriptPath,
          ],
          { codexBin: resolvedCodexBin, codexHome, env },
        );
        cliAdded = addRes.ok;
        if (!addRes.ok) {
          warnings.push(
            `codex mcp add failed (${addRes.error ?? (addRes.stderr.trim() || `exit ${addRes.exitCode}`)}); falling back to surgical config.toml install`,
          );
        }
      }

      // Always surgically enforce full Brawn MCP config (approval mode, timeouts, env_vars, cwd)
      // without duplicating `[mcp_servers.brawn_bridge]`.
      patchCodexConfigFile(configPath, (existing) =>
        upsertCodexMcpConfig(existing, {
          serverScriptPath,
          cwd: normalizedRuntimeDir,
          env: mcpEnv,
        }),
      );
      registrationMethod = cliAdded ? "codex_cli+config" : "config_fallback";
      actions.push(`configured [mcp_servers.${CODEX_MCP_SERVER_NAME}] in ${configPath}`);
    } else {
      actions.push(`configure [mcp_servers.${CODEX_MCP_SERVER_NAME}] in ${configPath}`);
    }
  }

  let hooksInstalled = false;
  let hooksNotice: string | undefined;
  if (withHooks) {
    actions.push(`merge Brawn hooks -> ${hooksPath}`);
    installCodexHooksFile(hooksPath, hookGuardPath, { dryRun });
    hooksInstalled = !dryRun;
    hooksNotice = CODEX_HOOKS_TRUST_NOTICE;
  }

  return {
    ok: true,
    mode,
    version,
    codexHome,
    targetDir,
    configPath,
    registrationMethod,
    hooksInstalled,
    hooksPath,
    ...(hooksNotice ? { hooksNotice } : {}),
    dryRun,
    actions,
    warnings,
  };
}

/**
 * Cleanly uninstall Brawn from Codex Desktop & CLI.
 *
 * Idempotent even when already uninstalled. Preserves all unrelated user
 * `config.toml` sections, user hooks, unmanaged skills, and `stateDir`
 * (unless `purgeState: true`).
 */
export function uninstallCodexPlugin(
  options: UninstallCodexPluginOptions = {},
): UninstallCodexPluginResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const dryRun = options.dryRun === true;
  const purgeState = options.purgeState === true;
  const codexHome = resolveCodexHome({ codexHome: options.codexHome, env, platform });
  const stateDir = path.resolve(options.stateDir ?? resolveStateDir(env));
  const configPath = path.join(codexHome, "config.toml");
  const hooksPath = path.join(codexHome, "hooks.json");
  const marketplaceDir = path.join(codexHome, CODEX_MARKETPLACE_DIR_NAME);
  const runtimeDir = path.join(codexHome, CODEX_RUNTIME_DIR_NAME);
  const skillDir = path.join(codexHome, "skills", CODEX_PLUGIN_NAME);
  const pluginCacheDir = path.join(codexHome, "plugins", "cache", CODEX_MARKETPLACE_NAME);

  const removed: string[] = [];
  const skipped: string[] = [];
  const warnings: string[] = [];

  const findExec =
    options.findExecutable ??
    ((cmd: string) => findExecutableInPath(cmd, env, { platform }));
  const resolvedCodexBin = options.codexBin ?? findExec("codex");
  const runner = options.execCodex ?? defaultExecCodex;

  // 1. Best-effort codex CLI unregistration.
  if (resolvedCodexBin && !dryRun) {
    const cliCommands: string[][] = [
      ["plugin", "remove", CODEX_PLUGIN_SPEC],
      ["plugin", "marketplace", "remove", CODEX_MARKETPLACE_NAME],
      ["mcp", "remove", CODEX_MCP_SERVER_NAME],
    ];
    for (const args of cliCommands) {
      const res = runner(args, { codexBin: resolvedCodexBin, codexHome, env });
      if (res.ok) {
        removed.push(`codex ${args.join(" ")}`);
      }
    }
  }

  // 2. Surgical config.toml cleanup.
  if (fs.existsSync(configPath)) {
    const res = patchCodexConfigFile(
      configPath,
      (existing) => removeCodexBrawnConfig(existing, "all"),
      { dryRun, createIfMissing: false },
    );
    if (res.changed) {
      removed.push(`Brawn sections from ${configPath}`);
    }
  }

  // 3. Remove staged marketplace (only if Brawn-owned).
  if (fs.existsSync(marketplaceDir)) {
    try {
      assertSafeManagedTarget(marketplaceDir, "marketplace");
      if (!dryRun) {
        fs.rmSync(marketplaceDir, { recursive: true, force: true });
      }
      removed.push(marketplaceDir);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      skipped.push(marketplaceDir);
      warnings.push(msg);
    }
  }

  // 4. Remove staged runtime (only if Brawn-owned).
  if (fs.existsSync(runtimeDir)) {
    try {
      assertSafeManagedTarget(runtimeDir, "runtime");
      if (!dryRun) {
        fs.rmSync(runtimeDir, { recursive: true, force: true });
      }
      removed.push(runtimeDir);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      skipped.push(runtimeDir);
      warnings.push(msg);
    }
  }

  // 5. Remove managed skill ONLY if `.brawn-managed` marker exists.
  if (fs.existsSync(skillDir)) {
    const marker = readManagedMarker(skillDir);
    if (marker !== null && marker.kind === "skill") {
      if (!dryRun) {
        fs.rmSync(skillDir, { recursive: true, force: true });
      }
      removed.push(skillDir);
    } else {
      skipped.push(skillDir);
      warnings.push(
        `Preserved ${skillDir} because it does not have a Brawn ${MANAGED_MARKER_FILENAME} marker`,
      );
    }
  }

  // 6. Remove Brawn plugin cache `<codexHome>/plugins/cache/brawn`.
  if (fs.existsSync(pluginCacheDir)) {
    if (!dryRun) {
      fs.rmSync(pluginCacheDir, { recursive: true, force: true });
    }
    removed.push(pluginCacheDir);
  }

  // 7. Remove Brawn-marked hook entries from hooks.json.
  if (fs.existsSync(hooksPath)) {
    const existing = fs.readFileSync(hooksPath, "utf8");
    const preview = removeCodexHooks(existing);
    if (preview.changed) {
      if (!dryRun) {
        uninstallCodexHooksFile(hooksPath, { dryRun: false });
      }
      removed.push(`Brawn hooks from ${hooksPath}`);
    }
  }

  // 8. Optionally purge Brawn stateDir ONLY when explicitly requested.
  let purgedState = false;
  if (purgeState && fs.existsSync(stateDir)) {
    if (!dryRun) {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
    removed.push(stateDir);
    purgedState = !dryRun;
  }

  return {
    ok: true,
    codexHome,
    stateDir,
    purgedState,
    dryRun,
    removed,
    skipped,
    warnings,
  };
}

function readInstalledVersion(marketplaceDir: string, runtimeDir: string): string | null {
  for (const dir of [marketplaceDir, runtimeDir]) {
    const marker = readManagedMarker(dir);
    if (marker?.version) return marker.version;
  }
  const pluginManifestPath = path.join(
    marketplaceDir,
    "plugins",
    CODEX_PLUGIN_NAME,
    ".codex-plugin",
    "plugin.json",
  );
  if (fs.existsSync(pluginManifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pluginManifestPath, "utf8")) as {
        version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Ignore malformed manifest.
    }
  }
  return null;
}

/**
 * Inspect Brawn's Codex installation status, Daemon reachability, and local executors.
 */
export async function inspectCodexInstallStatus(
  options: InspectCodexStatusOptions = {},
): Promise<CodexInstallStatus> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const codexHome = resolveCodexHome({ codexHome: options.codexHome, env, platform });
  const stateDir = path.resolve(options.stateDir ?? resolveStateDir(env));
  const configPath = path.join(codexHome, "config.toml");
  const hooksPath = path.join(codexHome, "hooks.json");
  const marketplaceDir = path.join(codexHome, CODEX_MARKETPLACE_DIR_NAME);
  const runtimeDir = path.join(codexHome, CODEX_RUNTIME_DIR_NAME);
  const skillDir = path.join(codexHome, "skills", CODEX_PLUGIN_NAME);
  const cachePath = path.join(codexHome, "plugins", "cache", CODEX_MARKETPLACE_NAME);

  const warnings: string[] = [];
  const config = inspectCodexConfig(configPath);
  if (!config.valid && config.error) {
    warnings.push(config.error);
  }

  const marketplaceStaged = fs.existsSync(
    path.join(marketplaceDir, ".agents", "plugins", "marketplace.json"),
  );
  const marketplaceServerScript = path.join(
    marketplaceDir,
    "plugins",
    CODEX_PLUGIN_NAME,
    "dist",
    "server.mjs",
  );
  const marketplaceServerPresent = fs.existsSync(marketplaceServerScript);

  const runtimeStaged = readManagedMarker(runtimeDir)?.kind === "runtime";
  const runtimeServerPresent = fs.existsSync(path.join(runtimeDir, "dist", "server.mjs"));
  const skillManaged = readManagedMarker(skillDir)?.kind === "skill";
  const pluginCached = fs.existsSync(cachePath);

  let hooksInstalled = false;
  let hooksValid = true;
  if (fs.existsSync(hooksPath)) {
    const rawHooks = fs.readFileSync(hooksPath, "utf8");
    try {
      if (rawHooks.trim().length > 0) {
        JSON.parse(rawHooks);
      }
      hooksInstalled = hasCodexBrawnHooks(rawHooks);
    } catch {
      hooksValid = false;
      warnings.push(`Invalid JSON in ${hooksPath}`);
    }
  }

  const findExec =
    options.findExecutable ??
    ((cmd: string) => findExecutableInPath(cmd, env, { platform }));
  const codexBinPath = options.codexBin ?? findExec("codex");
  const executors: CodexExecutorStatus[] = LOCAL_EXECUTORS.map((name) => {
    const found = findExec(name);
    return { name, available: found !== null, path: found };
  });

  // Check Daemon reachability without auto-spawning one during status/doctor.
  const aliveCheck = options.isPidAliveImpl ?? isPidAlive;
  const meta = readDaemonMetadata(stateDir);
  let daemonReachable = false;
  let daemonPid: number | null = null;
  let daemonPort: number | null = null;
  let daemonVersion: string | null = null;

  if (meta && meta.port > 0 && aliveCheck(meta.pid)) {
    daemonPid = meta.pid;
    daemonPort = meta.port;
    daemonVersion = meta.version || null;
    const fetchFn = options.fetchImpl ?? (fetch as unknown as InspectCodexStatusOptions["fetchImpl"]);
    if (fetchFn) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1_500);
      timer.unref?.();
      try {
        const resp = await fetchFn(`http://127.0.0.1:${meta.port}/api/health`, {
          method: "GET",
          headers: { Authorization: `Bearer ${meta.token}` },
          signal: controller.signal,
        });
        daemonReachable = resp.ok;
      } catch {
        daemonReachable = false;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const hasPlugin = marketplaceStaged || config.marketplaceRegistered || config.pluginEnabled;
  const hasMcp = runtimeStaged || config.mcpRegistered;
  const mode: CodexInstallStatus["mode"] =
    hasPlugin && hasMcp ? "both" : hasPlugin ? "plugin" : hasMcp ? "mcp" : "none";

  if (marketplaceStaged && !marketplaceServerPresent) {
    warnings.push(`Staged marketplace is missing dist/server.mjs (${marketplaceServerScript})`);
  }
  if (runtimeStaged && !runtimeServerPresent) {
    warnings.push(`Staged MCP runtime is missing dist/server.mjs`);
  }
  if (!executors.some((item) => item.available)) {
    warnings.push("No local coding executors (dsh, claude, codex, agy) found in PATH");
  }

  return {
    installed: mode !== "none",
    mode,
    version: readInstalledVersion(marketplaceDir, runtimeDir),
    codexHome,
    stateDir,
    config,
    marketplace: {
      staged: marketplaceStaged,
      registered: config.marketplaceRegistered,
      path: marketplaceDir,
      serverScriptPresent: marketplaceServerPresent,
    },
    plugin: {
      present: config.pluginPresent,
      enabled: config.pluginEnabled,
      cached: pluginCached,
      cachePath,
    },
    mcp: {
      staged: runtimeStaged,
      registered: config.mcpRegistered,
      runtimePath: runtimeDir,
      skillPath: skillDir,
      skillManaged,
      serverScriptPresent: runtimeServerPresent,
    },
    hooks: {
      installed: hooksInstalled,
      path: hooksPath,
      valid: hooksValid,
    },
    codexCli: {
      available: codexBinPath !== null,
      path: codexBinPath,
    },
    daemon: {
      reachable: daemonReachable,
      pid: daemonPid,
      port: daemonPort,
      version: daemonVersion,
    },
    executors,
    warnings,
  };
}

function defaultOpenBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    let command: string;
    let args: string[];
    if (platform === "darwin") {
      command = "open";
      args = [url];
    } else if (platform === "win32") {
      command = "cmd";
      args = ["/c", "start", "", url];
    } else {
      command = "xdg-open";
      args = [url];
    }
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Discover or start the Brawn Daemon, construct the tokenized Cockpit URL
 * (`?token=<token>&host=codex`), and open the browser unless `noOpen` is set.
 */
export async function openCodexCockpit(
  options: OpenCodexCockpitOptions = {},
): Promise<OpenCodexCockpitResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const stateDir = path.resolve(options.stateDir ?? resolveStateDir(env));
  const readMeta = options.readDaemonMetadataImpl ?? readDaemonMetadata;
  const aliveCheck = options.isPidAliveImpl ?? isPidAlive;

  let meta: DaemonMetadata | null = readMeta(stateDir);
  if (!meta || meta.port <= 0 || !aliveCheck(meta.pid)) {
    const ensureFn = options.ensureDaemon ?? ensureDaemonRunning;
    meta = await ensureFn({
      dataDir: stateDir,
      mode: "standalone",
      env,
      startupTimeoutMs: 8_000,
    });
  }

  const url = `http://127.0.0.1:${meta.port}/?token=${encodeURIComponent(meta.token)}&host=codex`;
  let opened = false;
  let error: string | undefined;

  if (!options.noOpen) {
    try {
      const opener = options.openBrowser ?? ((target: string) => defaultOpenBrowser(target, platform));
      opened = await opener(url);
    } catch (err) {
      opened = false;
      error = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    ok: true,
    url,
    opened,
    port: meta.port,
    pid: meta.pid,
    ...(error ? { error } : {}),
  };
}
