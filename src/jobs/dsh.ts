// DeepSeek Harness (`dsh`) discovery and driver helpers.
//
// Kept separate from jobs.ts so the CLI contract, profile/config overlays, and
// NDJSON result extraction stay testable without constructing a JobManager.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import {
  executableEnvValue,
  executableNames,
  findExecutableInPath,
  isExecutableFile,
  lookupWindowsEnv,
  pathFallbacksEnabled,
  withLiveWindowsPath,
} from "../shared/executable";
import {
  PRIVATE_FILE_MODE,
  applyPrivateFileMode,
  expandHomePath,
  safeRealpath,
} from "../shared/utils";
import { normalizeDshReasoningEffort } from "../shared/settings";

type Dict = Record<string, any>;

export interface DshResolveOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Disable GUI/user fallback directories in PATH lookup. */
  fallbacks?: boolean;
  /** Injectable file check for deterministic cross-platform discovery tests. */
  probe?: (filePath: string) => boolean;
}

function trimmedEnv(
  env: Record<string, string | undefined>,
  key: string,
): string | null {
  const value = env[key];
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function findOnPath(
  command: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
  options: { fallbacks?: boolean; probe?: (filePath: string) => boolean } = {},
): string | null {
  return findExecutableInPath(command, env, {
    platform,
    homeDir,
    fallbacks: options.fallbacks,
    probe: options.probe,
  });
}

/** Fallback locations used by the macOS DeepSeek Harness app bundle. */
export function dshBundleCandidates(homeDir = os.homedir()): string[] {
  return [
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    path.join(
      homeDir,
      "Applications",
      "DeepSeek Harness.app",
      "Contents",
      "Resources",
      "runtime",
      "cli",
      "bin",
      "dsh",
    ),
  ];
}

/** Fallback bin directories used by the Windows DeepSeek Harness desktop bundle. */
export function windowsDshBundleDirs(
  env: Record<string, string | undefined> = process.env,
  homeDir = os.homedir(),
): string[] {
  const windowsHome =
    lookupWindowsEnv(env, "USERPROFILE") || homeDir || os.homedir();
  const localAppData =
    lookupWindowsEnv(env, "LOCALAPPDATA") ||
    path.win32.join(windowsHome, "AppData", "Local");
  const allowHostDefaults = pathFallbacksEnabled(env);
  const programFiles =
    lookupWindowsEnv(env, "ProgramFiles") ||
    (allowHostDefaults ? "C:\\Program Files" : "");
  const programFilesX86 =
    lookupWindowsEnv(env, "ProgramFiles(x86)") ||
    (allowHostDefaults ? "C:\\Program Files (x86)" : "");

  const dirs: string[] = [];
  const seen = new Set<string>();
  const push = (dir: string): void => {
    const trimmed = dir.trim();
    if (!trimmed) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(trimmed);
    }
  };

  push(
    path.win32.join(
      localAppData,
      "Programs",
      "DeepSeek Harness",
      "resources",
      "runtime",
      "cli",
      "bin",
    ),
  );
  if (programFiles) {
    push(
      path.win32.join(
        programFiles,
        "DeepSeek Harness",
        "resources",
        "runtime",
        "cli",
        "bin",
      ),
    );
  }
  if (programFilesX86) {
    push(
      path.win32.join(
        programFilesX86,
        "DeepSeek Harness",
        "resources",
        "runtime",
        "cli",
        "bin",
      ),
    );
  }
  return dirs;
}

/**
 * Resolve the `dsh` binary.
 *
 * Order is part of the public contract:
 * BRAWN_DSH_BIN, DSH_BIN, PATH, then the macOS/Windows app bundle.
 */
export function resolveDshBin(options: DshResolveOptions = {}): string | null {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const platform = options.platform ?? process.platform;
  const homeDir =
    options.homeDir || executableEnvValue(env, "HOME", "USERPROFILE") || os.homedir();
  const probe = options.probe ?? ((candidate: string) => isExecutableFile(candidate, platform));

  for (const key of ["BRAWN_DSH_BIN", "DSH_BIN"]) {
    const override = trimmedEnv(env, key);
    if (override) {
      return probe(override) ? override : null;
    }
  }

  const onPath = findOnPath("dsh", env, platform, homeDir, {
    fallbacks: options.fallbacks,
    probe: options.probe,
  });
  if (onPath) {
    return onPath;
  }

  if (platform === "darwin") {
    for (const candidate of dshBundleCandidates(homeDir)) {
      if (probe(candidate)) {
        return candidate;
      }
    }
  }

  if (platform === "win32") {
    const names = executableNames("dsh", platform, env);
    for (const dir of windowsDshBundleDirs(env, homeDir)) {
      for (const name of names) {
        const candidate = path.win32.join(dir, name);
        if (probe(candidate)) {
          return candidate;
        }
        const foldedName = name.toLowerCase();
        if (foldedName !== name) {
          const folded = path.win32.join(dir, foldedName);
          if (probe(folded)) {
            return folded;
          }
        }
      }
    }
  }
  return null;
}


/** Profile selected for this process; defaults to the verified headless profile. */
export function resolveDshProfile(
  options: { env?: Record<string, string | undefined> } = {},
): string {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  return trimmedEnv(env, "BRAWN_DSH_PROFILE") ?? "headless";
}

/** Optional user patch layered after the profile's own config. */
export function resolveDshPatch(
  options: { env?: Record<string, string | undefined> } = {},
): string | null {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  return trimmedEnv(env, "BRAWN_DSH_PATCH");
}

export interface DshModelOverride {
  provider: string | null;
  model: string;
}

/** Split `provider::model`; a bare model keeps the profile's provider intact. */
export function parseDshModel(value: string): DshModelOverride | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const separator = trimmed.indexOf("::");
  if (separator > 0) {
    const provider = trimmed.slice(0, separator).trim();
    const model = trimmed.slice(separator + 2).trim();
    if (provider && model) {
      return { provider, model };
    }
  }
  return { provider: null, model: trimmed };
}

function yamlDoubleQuote(value: string): string {
  return JSON.stringify(value);
}

const DSH_PROFILE_CONFIG_MAX_BYTES = 128 * 1024;

export interface DshProfileModelConfig {
  provider: string | null;
  model: string | null;
  reasoningEffort: string | null;
}

export interface DshProfileReadOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string | null;
  platform?: NodeJS.Platform;
}

export type DshReadinessStatus = "ready" | "needs_setup";
export type DshReadinessReason = "desktop_account_only" | "missing_api_key";

export interface DshReadinessResult {
  status: DshReadinessStatus;
  reason: DshReadinessReason | null;
}

function unquoteDshYamlScalar(raw: string): string {
  const text = raw.trim();
  if (!text || text.startsWith("#")) return "";
  if (text.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < text.length; i += 1) {
      const ch = text[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const quoted = text.slice(0, i + 1);
        try {
          const parsed = JSON.parse(quoted);
          return typeof parsed === "string" ? parsed.trim() : "";
        } catch {
          return text.slice(1, i).trim();
        }
      }
    }
    return text.slice(1).trim();
  }
  if (text.startsWith("'")) {
    let out = "";
    for (let i = 1; i < text.length; i += 1) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i += 1;
          continue;
        }
        return out.trim();
      }
      out += text[i];
    }
    return out.trim();
  }
  const commentIdx = text.search(/\s+#/);
  const bare = commentIdx >= 0 ? text.slice(0, commentIdx) : text;
  return bare.trim();
}

/**
 * Parse ONLY the non-secret `agent-default-model` block (`provider`, `model`,
 * `reasoningEffort`) from a Cordis YAML config/patch text. All other entries
 * and fields (such as API keys or tokens) are ignored.
 */
export function parseDshAgentDefaultModelConfig(
  yamlText: string,
): DshProfileModelConfig | null {
  let resolvedProvider: string | null = null;
  let resolvedModel: string | null = null;
  let resolvedEffort: string | null = null;

  let curItemIndent = -1;
  let curIsAgentDefault = false;
  let curConfigIndent: number | null = null;
  let curConfigChildIndent: number | null = null;
  let curProvider: string | null = null;
  let curModel: string | null = null;
  let curEffort: string | null = null;

  const flush = (): void => {
    if (curIsAgentDefault) {
      if (curProvider) resolvedProvider = curProvider;
      if (curModel) resolvedModel = curModel;
      if (curEffort) resolvedEffort = curEffort;
    }
    curItemIndent = -1;
    curIsAgentDefault = false;
    curConfigIndent = null;
    curConfigChildIndent = null;
    curProvider = null;
    curModel = null;
    curEffort = null;
  };

  const applyItemKey = (key: string, rest: string, keyIndent: number): void => {
    if (key === "id") {
      if (unquoteDshYamlScalar(rest) === "agent-default-model") {
        curIsAgentDefault = true;
      }
      return;
    }
    if (key === "config") {
      const scalar = unquoteDshYamlScalar(rest);
      if (!scalar) {
        curConfigIndent = keyIndent;
        curConfigChildIndent = null;
      }
    }
  };

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trimStart();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - trimmed.length;

    const itemMatch = /^-\s*(.*)$/.exec(trimmed);
    if (itemMatch) {
      flush();
      curItemIndent = indent;
      const afterDash = itemMatch[1] ?? "";
      const inlineKey = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(afterDash);
      if (inlineKey) {
        const keyIndent = indent + (trimmed.length - afterDash.length);
        applyItemKey(inlineKey[1], inlineKey[2] ?? "", keyIndent);
      }
      continue;
    }

    if (curItemIndent < 0) continue;
    if (indent <= curItemIndent) {
      flush();
      continue;
    }

    if (curConfigIndent !== null && indent <= curConfigIndent) {
      curConfigIndent = null;
      curConfigChildIndent = null;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1];
    const rest = kv[2] ?? "";

    if (curConfigIndent === null) {
      applyItemKey(key, rest, indent);
      continue;
    }

    if (curConfigChildIndent === null) {
      curConfigChildIndent = indent;
    }
    if (indent !== curConfigChildIndent) {
      continue;
    }
    if (key === "model") {
      const value = unquoteDshYamlScalar(rest);
      if (value) curModel = value;
    } else if (key === "provider") {
      const value = unquoteDshYamlScalar(rest);
      if (value) curProvider = value;
    } else if (key === "reasoningEffort") {
      const value = unquoteDshYamlScalar(rest);
      if (value) curEffort = value;
    }
  }
  flush();

  if (!resolvedProvider && !resolvedModel && !resolvedEffort) {
    return null;
  }
  return {
    provider: resolvedProvider,
    model: resolvedModel,
    reasoningEffort: resolvedEffort,
  };
}

function readBoundedDshProfileFile(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size === 0 ||
      stat.size > DSH_PROFILE_CONFIG_MAX_BYTES
    ) {
      return null;
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/** True when `env` explicitly supplies a home or DSH home location. */
export function hasDshHomeEnv(
  env: Record<string, string | undefined>,
): boolean {
  return Boolean(
    lookupWindowsEnv(
      env,
      "DSH_HOME",
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
    ).trim(),
  );
}

/** Resolve candidate `dsh` home directories in precedence order. */
export function resolveDshHomeDirs(
  options: DshProfileReadOptions = {},
): string[] {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const platform = options.platform ?? process.platform;
  const homeDir =
    (options.homeDir && options.homeDir.trim()) ||
    (typeof env.HOME === "string" && env.HOME.trim()) ||
    lookupWindowsEnv(env, "USERPROFILE").trim() ||
    os.homedir();

  const homes: string[] = [];
  const pushUnique = (dir: string): void => {
    const trimmed = dir.trim();
    if (!trimmed) return;
    const resolved = path.resolve(expandHomePath(trimmed, homeDir));
    if (!homes.includes(resolved)) {
      homes.push(resolved);
    }
  };

  const envDshHome = lookupWindowsEnv(env, "DSH_HOME").trim();
  if (envDshHome) {
    pushUnique(envDshHome);
    return homes;
  }

  if (homeDir) {
    pushUnique(path.join(homeDir, ".dsh"));
  }
  const userProfile = lookupWindowsEnv(env, "USERPROFILE").trim();
  if (userProfile) {
    pushUnique(path.join(userProfile, ".dsh"));
  }
  const windowsHome =
    (options.homeDir && options.homeDir.trim()) || userProfile || homeDir;
  const appData =
    lookupWindowsEnv(env, "APPDATA").trim() ||
    (platform === "win32" && windowsHome
      ? path.join(windowsHome, "AppData", "Roaming")
      : "");
  const localAppData =
    lookupWindowsEnv(env, "LOCALAPPDATA").trim() ||
    (platform === "win32" && windowsHome
      ? path.join(windowsHome, "AppData", "Local")
      : "");
  if (appData) {
    pushUnique(path.join(appData, "DeepSeek Harness"));
  }
  if (localAppData) {
    pushUnique(path.join(localAppData, "DeepSeek Harness"));
  }
  return homes;
}

/**
 * Bounded (<=128 KB) reader for ONLY the non-secret `agent-default-model` block
 * (`provider`, `model`, `reasoningEffort`) in a `dsh` profile's `cordis.yml` /
 * `cordis.patch.yml`. Never reads `.credentials.yaml` or any secret fields.
 */
export function readDshProfileAgentDefaultModel(
  profile: string,
  options: DshProfileReadOptions = {},
): DshProfileModelConfig | null {
  const cleanProfile = profile.trim();
  if (
    !cleanProfile ||
    cleanProfile.includes("/") ||
    cleanProfile.includes("\\") ||
    cleanProfile.includes("..")
  ) {
    return null;
  }

  for (const dshHome of resolveDshHomeDirs(options)) {
    const profileDir = path.join(dshHome, "profiles", cleanProfile);
    const baseText = readBoundedDshProfileFile(path.join(profileDir, "cordis.yml"));
    const patchText = readBoundedDshProfileFile(
      path.join(profileDir, "cordis.patch.yml"),
    );
    const base = baseText ? parseDshAgentDefaultModelConfig(baseText) : null;
    const patch = patchText ? parseDshAgentDefaultModelConfig(patchText) : null;
    if (base || patch) {
      return {
        provider: patch?.provider ?? base?.provider ?? null,
        model: patch?.model ?? base?.model ?? null,
        reasoningEffort: patch?.reasoningEffort ?? base?.reasoningEffort ?? null,
      };
    }
  }
  return null;
}

/** True when a `dsh` `tui` profile directory exists under any resolved DSH home. */
export function hasDshTuiProfile(
  options: DshProfileReadOptions & {
    existsSync?: (target: string) => boolean;
  } = {},
): boolean {
  const exists = options.existsSync ?? fs.existsSync;
  for (const dshHome of resolveDshHomeDirs(options)) {
    try {
      if (exists(path.join(dshHome, "profiles", "tui"))) {
        return true;
      }
    } catch {
      // ignore inaccessible candidates
    }
  }
  return false;
}

function isNonEmptyCredentialScalar(raw: string): boolean {
  const text = raw.trim();
  if (!text || text.startsWith("#")) return false;
  if (text === "{}" || text === "[]") return false;
  const unquoted = unquoteDshYamlScalar(text);
  if (!unquoted) return false;
  const lower = unquoted.toLowerCase();
  if (lower === "null" || lower === "~") return false;
  return true;
}

/**
 * Inspect ONLY provider key names and non-empty presence inside a bounded
 * `.credentials.yaml` file. Never retains, logs, or returns any secret value.
 */
function inspectDshCredentialsKeys(yamlText: string): {
  hasNonAccountProvider: boolean;
  hasDeepseekAccount: boolean;
} {
  let hasNonAccountProvider = false;
  let hasDeepseekAccount = false;

  let currentProvider: string | null = null;
  let currentNonEmpty = false;

  const flush = (): void => {
    if (currentProvider && currentNonEmpty) {
      if (currentProvider.toLowerCase() === "deepseek-account") {
        hasDeepseekAccount = true;
      } else {
        hasNonAccountProvider = true;
      }
    }
    currentProvider = null;
    currentNonEmpty = false;
  };

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trimStart();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - trimmed.length;

    if (indent === 0) {
      flush();
      const topMatch = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*:(.*)$/.exec(
        trimmed,
      );
      if (!topMatch) continue;
      const key = (topMatch[1] ?? topMatch[2] ?? topMatch[3] ?? "").trim();
      if (!key) continue;
      currentProvider = key;
      currentNonEmpty = isNonEmptyCredentialScalar(topMatch[4] ?? "");
      continue;
    }

    if (!currentProvider || currentNonEmpty) continue;
    const nestedKv = /^(?:"[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*:(.*)$/.exec(trimmed);
    if (nestedKv) {
      if (isNonEmptyCredentialScalar(nestedKv[1] ?? "")) {
        currentNonEmpty = true;
      }
      continue;
    }
    const listItem = /^-\s+(.*)$/.exec(trimmed);
    if (listItem && isNonEmptyCredentialScalar(listItem[1] ?? "")) {
      currentNonEmpty = true;
    }
  }
  flush();

  return { hasNonAccountProvider, hasDeepseekAccount };
}

function isDeepseekAccountProvider(provider: string | null | undefined): boolean {
  return typeof provider === "string" && provider.trim().toLowerCase() === "deepseek-account";
}

/**
 * Lightweight, zero-network, zero-secret-value readiness check for `dsh`
 * headless execution. Reads at most 128 KB per config/credentials file and
 * never returns or logs credential values.
 */
export function inspectDshReadiness(
  options: DshProfileReadOptions = {},
): DshReadinessResult {
  const env = options.env ?? (process.env as Record<string, string | undefined>);

  if (resolveDshPatch({ env })) {
    return { status: "ready", reason: null };
  }
  if (lookupWindowsEnv(env, "DEEPSEEK_API_KEY").trim()) {
    return { status: "ready", reason: null };
  }

  const profile = resolveDshProfile({ env });
  const profileConfig = readDshProfileAgentDefaultModel(profile, options);
  if (profileConfig && !isDeepseekAccountProvider(profileConfig.provider)) {
    return { status: "ready", reason: null };
  }

  let sawDeepseekAccount = isDeepseekAccountProvider(profileConfig?.provider);
  const dshHomes = resolveDshHomeDirs(options);
  for (const dshHome of dshHomes) {
    const credCandidates = [path.join(dshHome, ".credentials.yaml")];
    if (profile && profile !== "desktop") {
      credCandidates.push(path.join(dshHome, "profiles", profile, ".credentials.yaml"));
    }
    for (const candidate of credCandidates) {
      const text = readBoundedDshProfileFile(candidate);
      if (!text) continue;
      const inspected = inspectDshCredentialsKeys(text);
      if (inspected.hasNonAccountProvider) {
        return { status: "ready", reason: null };
      }
      if (inspected.hasDeepseekAccount) {
        sawDeepseekAccount = true;
      }
    }
  }

  if (!sawDeepseekAccount) {
    const desktopConfig = readDshProfileAgentDefaultModel("desktop", options);
    if (isDeepseekAccountProvider(desktopConfig?.provider)) {
      sawDeepseekAccount = true;
    }
  }
  if (!sawDeepseekAccount) {
    for (const dshHome of dshHomes) {
      const desktopCreds = readBoundedDshProfileFile(
        path.join(dshHome, "profiles", "desktop", ".credentials.yaml"),
      );
      if (desktopCreds && inspectDshCredentialsKeys(desktopCreds).hasDeepseekAccount) {
        sawDeepseekAccount = true;
        break;
      }
    }
  }

  return {
    status: "needs_setup",
    reason: sawDeepseekAccount ? "desktop_account_only" : "missing_api_key",
  };
}

interface DshAgentPatchOptions {
  provider?: string | null;
  model?: string | null;
  /** `dsh` 0.2.2-rc.5 exposes `reasoningEffort` on `agent-default-model`. */
  reasoningEffort?: string | null;
}

/**
 * Build the per-job `agent-default-model` overlay.
 *
 * `inherit` (or an unknown value) emits no effort key, so the profile/model
 * default is untouched. Returns null when there is nothing to override.
 */
export function buildDshAgentPatch(options: DshAgentPatchOptions): string | null {
  const model = options.model && options.model.trim() ? options.model : null;
  const parsed = model ? parseDshModel(model) : null;
  const fallbackProvider =
    options.provider && options.provider.trim() ? options.provider.trim() : null;
  const provider = parsed?.provider ?? fallbackProvider;
  const effort = normalizeDshReasoningEffort(options.reasoningEffort);
  const effortLevel =
    effort && effort !== "inherit" ? effort : null;
  if (!provider && !parsed && !effortLevel) {
    return null;
  }
  const lines = ["- id: agent-default-model", "  config:"];
  if (provider) {
    lines.push(`    provider: ${yamlDoubleQuote(provider)}`);
  }
  if (parsed) {
    lines.push(`    model: ${yamlDoubleQuote(parsed.model)}`);
  }
  if (effortLevel) {
    lines.push(`    reasoningEffort: ${yamlDoubleQuote(effortLevel)}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Write `<jobDir>/dsh-model-patch.yml` (or the requested path).
 * Returns null when there is no model, provider, or effort override to apply.
 */
export function writeDshModelPatch(
  outputPath: string,
  model?: string | null,
  reasoningEffort?: string | null,
  provider?: string | null,
): string | null {
  const patch = buildDshAgentPatch({ provider, model, reasoningEffort });
  if (patch === null) {
    return null;
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, patch, {
    encoding: "utf8",
    mode: PRIVATE_FILE_MODE,
  });
  applyPrivateFileMode(outputPath);
  return outputPath;
}


function physicalPath(value: string): string {
  try {
    return fs.realpathSync.native(value).replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
  } catch {
    return safeRealpath(value);
  }
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Resolve the shared `.git` directory for a worktree/subdirectory.
 *
 * Returns null for ordinary repositories whose `.git` lives directly under
 * the effective cwd, and for directories that are not Git repositories.
 */
export function resolveGitCommonDir(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const effective = physicalPath(cwd);
  const gitEnv = withLiveWindowsPath(env);
  const gitBin = findExecutableInPath("git", gitEnv) || "git";
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(gitBin, ["rev-parse", "--git-common-dir"], {
      cwd: effective,
      env: gitEnv as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
  } catch {
    return null;
  }
  if (result.status !== 0) {
    return null;
  }
  const raw = String(result.stdout ?? "").trim();
  if (!raw) {
    return null;
  }
  const common = physicalPath(
    path.isAbsolute(raw) ? raw : path.join(effective, raw),
  );

  let topLevel = "";
  try {
    const top = spawnSync(gitBin, ["rev-parse", "--show-toplevel"], {
      cwd: effective,
      env: gitEnv as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
    if (top.status === 0) {
      topLevel = physicalPath(String(top.stdout ?? "").trim());
    }
  } catch {
    topLevel = "";
  }

  let gitPointer = false;
  if (topLevel) {
    try {
      const dotGit = path.join(topLevel, ".git");
      const stat = fs.lstatSync(dotGit);
      gitPointer = stat.isFile();
    } catch {
      gitPointer = false;
    }
  }

  const commonOutside = !isInside(effective, common);
  if (!gitPointer && !commonOutside) {
    return null;
  }
  return common;
}


export interface DshResult {
  sessionId: string | null;
  summary: string;
  failed: boolean;
  /** Human-readable terminal failure kind, or null when the run succeeded. */
  failureReason: string | null;
}

function asDict(value: unknown): Dict | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Dict)
    : null;
}

const MAX_FAILURE_DETAIL_CHARS = 240;

function eventText(event: Dict): string | null {
  const text = event.text ?? event.result;
  return typeof text === "string" && text.trim() ? text : null;
}

function boundedFailureDetail(
  value: string,
  maxLength = MAX_FAILURE_DETAIL_CHARS,
): string {
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return "";
  }
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
}

function extractErrorMessage(value: unknown, depth = 0): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (depth >= 2) {
    return null;
  }
  const obj = asDict(value);
  if (!obj) {
    return null;
  }
  for (const key of ["message", "detail", "text", "error", "code"] as const) {
    const found = extractErrorMessage(obj[key], depth + 1);
    if (found) {
      return found;
    }
  }
  return null;
}

function eventErrorDetail(event: Dict): string | null {
  const reason = asDict(event.reason);
  if (reason) {
    for (const key of ["message", "error", "detail", "code"] as const) {
      const found = extractErrorMessage(reason[key]);
      if (found) {
        return found;
      }
    }
  }
  for (const key of ["error", "message", "code"] as const) {
    const found = extractErrorMessage(event[key]);
    if (found) {
      return found;
    }
  }
  return null;
}

function reasonKind(value: unknown): string | null {
  const reason = asDict(value);
  if (!reason) {
    return null;
  }
  const kind = reason.kind;
  return typeof kind === "string" ? kind.trim().toLowerCase() : null;
}

const COMPLETED_REASON_KINDS = new Set(["completed", "success", "ok"]);

/** A missing reason is treated as success; only an explicit other kind fails. */
function isCompletedKind(kind: string | null): boolean {
  return kind === null || COMPLETED_REASON_KINDS.has(kind);
}

const DENIAL_DECISION_RE =
  /^(?:denied|deny|rejected|reject|auto_review_denied|auto_review_failed)$/i;
const DENIAL_MARKER_RE = /^(AUTO_REVIEW_DENIED|AUTO_REVIEW_FAILED)\b/;

/**
 * Extract a *real* auto-review denial from one tool_result event.
 *
 * Never stringify the whole event: a normal `npm test` run (or a `cat` of a
 * source file that contains the marker) would otherwise match and turn an
 * exit-0 completed task into `failed`. Only structured verdict fields or a
 * denial marker at the very start of the tool result count.
 */
function reviewDenialReason(event: Dict): string | null {
  if (event.type !== "tool_result") {
    return null;
  }

  // Preferred: a structured review verdict emitted by the harness.
  const review = asDict(event.review);
  const code = review
    ? String(review.code ?? review.reason_code ?? review.marker ?? "").trim()
    : "";
  if (code === "AUTO_REVIEW_DENIED" || code === "AUTO_REVIEW_FAILED") {
    return code;
  }
  if (review) {
    const decision = String(
      review.decision ?? review.status ?? review.verdict ?? "",
    )
      .trim()
      .toLowerCase();
    if (DENIAL_DECISION_RE.test(decision)) {
      if (/auto_review_failed|failed/.test(decision)) {
        return "AUTO_REVIEW_FAILED";
      }
      return "AUTO_REVIEW_DENIED";
    }
  }

  // A bare `status: "denied"` is a recoverable tool-permission rejection, not
  // an auto-review verdict: agents routinely recover and finish cleanly.
  // classifyDshEvents only fails it when the run never reaches a clean final.

  // Fallback: an explicit verdict line at the start of the result text.
  const raw =
    typeof event.result === "string"
      ? event.result
      : typeof event.text === "string"
        ? event.text
        : "";
  const match = DENIAL_MARKER_RE.exec(raw.trimStart());
  return match ? match[1] : null;
}

/**
 * Classify a parsed dsh event stream.
 *
 * Only *terminal* signals count as failure. A rejected tool result (for
 * example a failing test run) is normal mid-run evidence and must not fail an
 * otherwise clean run: agents routinely recover from those and finish with
 * `final.reason.kind === "completed"`. An earlier terminal failure (failed
 * final, fatal review denial) is sticky and is never reset by a later event.
 */
export function classifyDshEvents(events: Dict[]): DshResult {
  let sessionId: string | null = null;
  let summary = "";
  let lastText = "";
  let errorText = "";
  let sawTopLevelError = false;
  let fatalTopLevelError = false;
  let anyFinalFailed = false;
  let finalFailureReason: string | null = null;
  let finalErrorDetail = "";
  let cleanFinalCompleted = false;
  let lastTurnEndFailed = false;
  let lastTurnEndReason: string | null = null;
  let reviewFailure: string | null = null;
  let sawRecoverableDenial = false;

  for (const event of events) {
    const candidateSession =
      typeof event.sessionId === "string"
        ? event.sessionId
        : typeof event.session_id === "string"
          ? event.session_id
          : "";
    if (candidateSession.trim()) {
      sessionId = candidateSession.trim();
    }

    const type = typeof event.type === "string" ? event.type : "";
    if (type === "error") {
      sawTopLevelError = true;
      if (event.fatal === true) {
        fatalTopLevelError = true;
      }
      const text = eventText(event) ?? eventErrorDetail(event);
      if (text) {
        errorText = text;
      }
      continue;
    }
    if (type === "status" && event.phase === "turn_end") {
      const kind = reasonKind(event.reason);
      lastTurnEndFailed = !isCompletedKind(kind);
      const detail = lastTurnEndFailed ? eventErrorDetail(event) : null;
      if (detail) {
        errorText = detail;
      }
      const bounded = detail ? boundedFailureDetail(detail) : "";
      lastTurnEndReason = lastTurnEndFailed
        ? bounded
          ? `turn_end:${kind ?? "error"}: ${bounded}`
          : `turn_end:${kind ?? "error"}`
        : null;
      continue;
    }
    if (type === "final") {
      const kind = reasonKind(event.reason);
      const failed = event.is_error === true || !isCompletedKind(kind);
      cleanFinalCompleted = !failed;
      if (failed) {
        anyFinalFailed = true;
        const label = event.is_error === true ? "is_error" : kind ?? "error";
        finalFailureReason = `final:${label}`;
        const detail = eventErrorDetail(event);
        if (detail) {
          finalErrorDetail = detail;
        }
      }
      const text = eventText(event);
      if (text) {
        summary = text;
      }
      continue;
    }
    if (type === "tool_result") {
      if (String(event.status ?? "").trim().toLowerCase() === "denied") {
        sawRecoverableDenial = true;
      }
      const denial = reviewDenialReason(event);
      if (denial) {
        reviewFailure = denial;
      }
      continue;
    }
    if (type === "text") {
      const text = eventText(event);
      if (text) {
        lastText = text;
      }
    }
  }

  if (!summary) {
    summary = lastText || errorText || finalErrorDetail;
  }

  let failed = false;
  let failureReason: string | null = null;
  if (reviewFailure) {
    failed = true;
    failureReason = reviewFailure;
  } else if (anyFinalFailed) {
    failed = true;
    const detail = boundedFailureDetail(finalErrorDetail || errorText);
    failureReason =
      detail && finalFailureReason
        ? `${finalFailureReason}: ${detail}`
        : finalFailureReason;
  } else if (fatalTopLevelError) {
    failed = true;
    const detail = boundedFailureDetail(errorText);
    failureReason = detail ? `error:${detail}` : "error";
  } else if (lastTurnEndFailed) {
    failed = true;
    failureReason = lastTurnEndReason;
  } else if (sawTopLevelError && !cleanFinalCompleted) {
    // A transient top-level error without a clean completed recovery.
    failed = true;
    const detail = boundedFailureDetail(errorText);
    failureReason = detail ? `error:${detail}` : "error";
  } else if (sawRecoverableDenial && !cleanFinalCompleted) {
    // A permission denial is only fatal when the run never ended cleanly.
    failed = true;
    failureReason = "AUTO_REVIEW_DENIED";
  }

  return { sessionId, summary, failed, failureReason };
}

const FULL_READ_LIMIT_BYTES = 2 * 1024 * 1024;
const HEAD_READ_BYTES = 128 * 1024;
const TAIL_READ_BYTES = 512 * 1024;

function readExact(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const read = fs.readSync(fd, buffer, offset, length - offset, start + offset);
    if (read <= 0) {
      break;
    }
    offset += read;
  }
  return offset === length ? buffer : buffer.subarray(0, offset);
}

function keepCompleteHeadLines(text: string): string {
  const index = text.lastIndexOf("\n");
  return index >= 0 ? text.slice(0, index + 1) : "";
}

function dropPartialFirstLine(text: string): string {
  const index = text.indexOf("\n");
  return index >= 0 ? text.slice(index + 1) : "";
}

/**
 * Read a dsh NDJSON log without slurping multi-megabyte files synchronously.
 * Small logs are read whole; large logs use a bounded head (session event) and
 * a newline-aligned tail (recent tool_result / turn_end / final / text events).
 */
export function readDshLog(stdoutPath: string): string {
  let size: number;
  try {
    size = fs.statSync(stdoutPath).size;
  } catch {
    return "";
  }
  if (size <= FULL_READ_LIMIT_BYTES) {
    try {
      return fs.readFileSync(stdoutPath, "utf8");
    } catch {
      return "";
    }
  }

  let fd: number;
  try {
    fd = fs.openSync(stdoutPath, "r");
  } catch {
    return "";
  }
  try {
    const tailStart = Math.max(0, size - TAIL_READ_BYTES);
    const headLength = Math.min(HEAD_READ_BYTES, tailStart);
    const head = keepCompleteHeadLines(
      readExact(fd, 0, headLength).toString("utf8"),
    );
    const tail = dropPartialFirstLine(
      readExact(fd, tailStart, size - tailStart).toString("utf8"),
    );
    return `${head}${tail}`;
  } catch {
    return "";
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

/** Parse stable session/summary/failure fields from a dsh --json stream. */
export function scanDshResult(stdoutPath: string): DshResult {
  const raw = readDshLog(stdoutPath);
  if (!raw) {
    return { sessionId: null, summary: "", failed: false, failureReason: null };
  }

  const events: Dict[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    try {
      const event = asDict(JSON.parse(line));
      if (event) {
        events.push(event);
      }
    } catch {
      continue;
    }
  }
  return classifyDshEvents(events);
}

/** Structured finalize helper: session id, summary, and semantic failure. */
export function extractDshResultDetailed(
  stdoutPath: string,
  lastMsgPath?: string | null,
): DshResult {
  const result = scanDshResult(stdoutPath);
  if (lastMsgPath && result.summary) {
    try {
      fs.mkdirSync(path.dirname(lastMsgPath), { recursive: true });
      fs.writeFileSync(lastMsgPath, result.summary, {
        encoding: "utf8",
        mode: PRIVATE_FILE_MODE,
      });
      applyPrivateFileMode(lastMsgPath);
    } catch {
      // Summary persistence is best-effort; parsing still returns the value.
    }
  }
  return result;
}

/** Finalize a dsh job: session id + summary, mirroring the Claude helper shape. */
export function extractDshResult(
  stdoutPath: string,
  lastMsgPath?: string | null,
): [string | null, string] {
  const result = extractDshResultDetailed(stdoutPath, lastMsgPath);
  return [result.sessionId, result.summary];
}
