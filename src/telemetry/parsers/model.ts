import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { classifyModelProvider } from "../../../shared/model_provider";
import { expandHomePath } from "../../shared/utils";
import { type Dict, firstTruthy, isDict, toStr } from "./helpers";

export const MODEL_SCAN_BYTES = 64 * 1024;
const DSH_CONFIG_MAX_BYTES = 128 * 1024;
const MODEL_PREFIXES = ["auto/", "group/"];
const MODEL_SUFFIX_RE = /\[[0-9]+[mM]\]$/;

export interface DshModelLookupOptions {
  jobDir?: string | null;
  profile?: string | null;
  homeDir?: string | null;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}

export interface AgyModelLookupOptions {
  antigravityDirs?: readonly string[];
  homeDir?: string | null;
  env?: Record<string, string | undefined>;
}

export function normalizeModelName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  let text = value.trim();
  if (!text) {
    return null;
  }
  let providerHint = "";
  const separator = text.indexOf("::");
  if (separator > 0) {
    const left = text.slice(0, separator).trim();
    const right = text.slice(separator + 2).trim();
    if (left && right) {
      providerHint = left;
      text = right;
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of MODEL_PREFIXES) {
      if (text.startsWith(prefix)) {
        text = text.slice(prefix.length).trim();
        changed = true;
      }
    }
  }
  text = text.replace(MODEL_SUFFIX_RE, "").trim();
  if (!text) {
    return null;
  }
  if (
    providerHint &&
    !classifyModelProvider(text) &&
    classifyModelProvider(providerHint)
  ) {
    return `${providerHint.toLowerCase()}/${text}`;
  }
  return text;
}

function modelFieldFromDict(record: unknown): unknown {
  if (!isDict(record)) return null;
  const direct = record.model ?? record.model_id ?? record.modelId;
  if (typeof direct === "string" && direct.trim()) {
    return direct;
  }
  if (isDict(direct)) {
    const nested = direct.id ?? direct.model ?? direct.model_id ?? direct.modelId ?? direct.name;
    if (typeof nested === "string" && nested.trim()) {
      return nested;
    }
  }
  return null;
}

function eventModel(event: Dict): unknown {
  if (event.event === "init" && isDict(event.init)) {
    const initModel = modelFieldFromDict(event.init);
    if (initModel) return initModel;
  }
  if (event.event === "step_update" && isDict(event.step_update)) {
    const stepModel = modelFieldFromDict(event.step_update);
    if (stepModel) return stepModel;
  }
  if (event.event === "result" && isDict(event.result)) {
    const resultModel = modelFieldFromDict(event.result);
    if (resultModel) return resultModel;
  }
  const eventType = event.type;
  if (
    eventType === "model" ||
    eventType === "session" ||
    (eventType === "status" && (event.phase === "turn_start" || event.phase === "session_start"))
  ) {
    const statusModel = modelFieldFromDict(event);
    if (statusModel) return statusModel;
  }
  if (eventType === "system" && event.subtype === "init") {
    const initModel = modelFieldFromDict(event);
    if (initModel) return initModel;
  }
  if (eventType === "assistant") {
    const messageModel = modelFieldFromDict(event.message);
    if (messageModel) {
      return messageModel;
    }
  }
  const topLevel = modelFieldFromDict(event);
  if (topLevel) {
    return topLevel;
  }
  for (const key of ["config", "response", "data", "metadata", "session", "message", "final"]) {
    const nested = modelFieldFromDict(event[key]);
    if (nested) {
      return nested;
    }
  }
  return null;
}

function readPrefix(filePath: string, maxBytes: number): { text: string; fileSize: number } | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    const toRead = Math.min(maxBytes, stat.size);
    const buffer = Buffer.alloc(toRead);
    const read = toRead > 0 ? fs.readSync(fd, buffer, 0, toRead, 0) : 0;
    return { text: buffer.subarray(0, read).toString("utf8"), fileSize: stat.size };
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

function readSuffix(filePath: string, maxBytes: number, fileSize: number): string | null {
  let fd: number | undefined;
  try {
    const start = Math.max(0, fileSize - maxBytes);
    const length = Math.max(0, fileSize - start);
    if (length === 0) return null;
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, read).toString("utf8");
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

function scanChunkForModel(raw: string): string | null {
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isDict(event)) {
      continue;
    }
    const model = normalizeModelName(eventModel(event));
    if (model) {
      return model;
    }
  }
  return null;
}

/** Read the first 64 KB of a stdout log (plus tail 64 KB for `agy`/`dsh`) and return the running model name. */
export function extractModel(stdoutPath: string, executor?: string | null): string | null {
  const head = readPrefix(stdoutPath, MODEL_SCAN_BYTES);
  if (head === null) {
    return null;
  }
  const fromHead = scanChunkForModel(head.text);
  if (fromHead) {
    return fromHead;
  }
  const normalizedExecutor = typeof executor === "string" ? executor.trim().toLowerCase() : "";
  const scanTail = normalizedExecutor === "agy" || normalizedExecutor === "dsh";
  if (scanTail && head.fileSize > MODEL_SCAN_BYTES) {
    const tail = readSuffix(stdoutPath, MODEL_SCAN_BYTES, head.fileSize);
    if (tail !== null) {
      return scanChunkForModel(tail);
    }
  }
  return null;
}

function dshEnvValue(
  env: Record<string, string | undefined>,
  ...keys: string[]
): string {
  for (const key of keys) {
    const val = env[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  for (const [key, val] of Object.entries(env)) {
    if (wanted.has(key.toLowerCase()) && typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function unquoteYamlScalar(raw: string): string {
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

function combineDshProviderModel(provider: string | null, model: string | null): string | null {
  const normalizedModel = normalizeModelName(model);
  if (!normalizedModel) return null;
  if (classifyModelProvider(normalizedModel)) {
    return normalizedModel;
  }
  const cleanProvider = typeof provider === "string" ? provider.trim() : "";
  if (cleanProvider && classifyModelProvider(cleanProvider)) {
    return `${cleanProvider.toLowerCase()}/${normalizedModel}`;
  }
  return normalizedModel;
}

/**
 * Extract only the `agent-default-model` (`provider` + `model`) entry from a
 * `dsh` Cordis YAML config or patch file. Ignores all other entries and fields
 * so secrets/API keys are never read, stored, or returned.
 */
function parseDshAgentDefaultModel(yamlText: string): string | null {
  let resolved: string | null = null;
  let curItemIndent = -1;
  let curIsAgentDefault = false;
  let curConfigIndent: number | null = null;
  let curConfigChildIndent: number | null = null;
  let curProvider: string | null = null;
  let curModel: string | null = null;

  const flush = (): void => {
    if (curIsAgentDefault && curModel) {
      const candidate = combineDshProviderModel(curProvider, curModel);
      if (candidate) {
        resolved = candidate;
      }
    }
    curItemIndent = -1;
    curIsAgentDefault = false;
    curConfigIndent = null;
    curConfigChildIndent = null;
    curProvider = null;
    curModel = null;
  };

  const applyItemKey = (key: string, rest: string, keyIndent: number): void => {
    if (key === "id") {
      if (unquoteYamlScalar(rest) === "agent-default-model") {
        curIsAgentDefault = true;
      }
      return;
    }
    if (key === "config") {
      const scalar = unquoteYamlScalar(rest);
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
      const value = unquoteYamlScalar(rest);
      if (value) curModel = value;
    } else if (key === "provider") {
      const value = unquoteYamlScalar(rest);
      if (value) curProvider = value;
    }
  }
  flush();
  return resolved;
}

function readBoundedDshConfig(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > DSH_CONFIG_MAX_BYTES) {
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

/**
 * Resolve the configured model for a `dsh` job when its JSON stdout omits it.
 *
 * Precedence mirrors `dsh`'s patch layering:
 *   1. `<jobDir>/dsh-model-patch.yml` (per-job model override, if present)
 *   2. `BRAWN_DSH_PATCH` (explicit user patch overlay)
 *   3. `<dshHome>/profiles/<profile>/cordis.patch.yml`
 *   4. `<dshHome>/profiles/<profile>/cordis.yml`
 */
export function extractDshProfileModel(options: DshModelLookupOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir =
    (options.homeDir && options.homeDir.trim()) ||
    (env.HOME && env.HOME.trim()) ||
    dshEnvValue(env, "USERPROFILE") ||
    os.homedir();

  const candidates: string[] = [];
  const pushUnique = (target: string | null | undefined): void => {
    if (!target || !target.trim()) return;
    const resolved = path.resolve(expandHomePath(target.trim(), homeDir));
    if (!candidates.includes(resolved)) {
      candidates.push(resolved);
    }
  };

  if (options.jobDir && options.jobDir.trim()) {
    pushUnique(path.join(options.jobDir.trim(), "dsh-model-patch.yml"));
  }
  const extraPatch = (env.BRAWN_DSH_PATCH ?? "").trim();
  if (extraPatch) {
    pushUnique(extraPatch);
  }

  const rawProfile =
    (options.profile && options.profile.trim()) ||
    (env.BRAWN_DSH_PROFILE && env.BRAWN_DSH_PROFILE.trim()) ||
    "headless";
  if (rawProfile && !rawProfile.includes("/") && !rawProfile.includes("\\") && !rawProfile.includes("..")) {
    const envDshHome = (env.DSH_HOME ?? "").trim();
    const dshHomes: string[] = [];
    if (envDshHome) {
      dshHomes.push(expandHomePath(envDshHome, homeDir));
    } else {
      if (homeDir) {
        dshHomes.push(path.join(homeDir, ".dsh"));
      }
      const userProfile = dshEnvValue(env, "USERPROFILE");
      if (userProfile) {
        dshHomes.push(path.join(userProfile, ".dsh"));
      }
      const windowsHome =
        (options.homeDir && options.homeDir.trim()) || userProfile || homeDir;
      const appData =
        dshEnvValue(env, "APPDATA") ||
        (platform === "win32" && windowsHome
          ? path.join(windowsHome, "AppData", "Roaming")
          : "");
      const localAppData =
        dshEnvValue(env, "LOCALAPPDATA") ||
        (platform === "win32" && windowsHome
          ? path.join(windowsHome, "AppData", "Local")
          : "");
      if (appData) {
        dshHomes.push(path.join(appData, "DeepSeek Harness"));
      }
      if (localAppData) {
        dshHomes.push(path.join(localAppData, "DeepSeek Harness"));
      }
    }
    for (const dshHome of dshHomes) {
      const profileDir = path.join(dshHome, "profiles", rawProfile);
      pushUnique(path.join(profileDir, "cordis.patch.yml"));
      pushUnique(path.join(profileDir, "cordis.yml"));
      pushUnique(path.join(dshHome, "cordis.patch.yml"));
      pushUnique(path.join(dshHome, "cordis.yml"));
    }
  }

  for (const candidate of candidates) {
    const content = readBoundedDshConfig(candidate);
    if (!content) continue;
    const model = parseDshAgentDefaultModel(content);
    if (model) {
      return model;
    }
  }
  return null;
}

function extractModelFromTranscriptFile(transcriptPath: string): string | null {
  const head = readPrefix(transcriptPath, MODEL_SCAN_BYTES);
  if (head === null) return null;
  const scanTranscript = (raw: string): string | null => {
    let fallback: string | null = null;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("{")) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isDict(entry)) continue;
      const model = normalizeModelName(entry.model ?? entry.model_id ?? entry.modelId);
      if (!model) continue;
      const entryType = typeof entry.type === "string" ? entry.type.trim().toUpperCase() : "";
      if (entryType === "PLANNER_RESPONSE") {
        return model;
      }
      if (!fallback) fallback = model;
    }
    return fallback;
  };
  const fromHead = scanTranscript(head.text);
  if (fromHead) return fromHead;
  if (head.fileSize > MODEL_SCAN_BYTES) {
    const tail = readSuffix(transcriptPath, MODEL_SCAN_BYTES, head.fileSize);
    if (tail !== null) {
      return scanTranscript(tail);
    }
  }
  return null;
}

function readAgyConfiguredDefaultModel(homeDir: string): string | null {
  const candidates = [
    path.join(homeDir, ".gemini", "antigravity-cli", "settings.json"),
    path.join(homeDir, ".gemini", "config", "config.json"),
  ];
  for (const target of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(target, "utf8"));
      if (!isDict(raw)) continue;
      const userSettings = isDict(raw.userSettings) ? raw.userSettings : {};
      const model = normalizeModelName(
        firstTruthy(
          raw.model,
          raw.defaultModel,
          raw.default_model,
          userSettings.defaultModel,
          userSettings.default_model,
          userSettings.model,
        ),
      );
      if (model) return model;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Resolve the model used by an `agy` subagent when `stream-json` omits it.
 *
 * `agy -p --output-format stream-json` records its actual model on every
 * `PLANNER_RESPONSE` step inside `<appDataDir>/brain/<sessionId>/.system_generated/logs/transcript.jsonl`
 * (typically under `~/.gemini/antigravity-cli/brain/`). Falls back to any
 * explicitly configured default model in Antigravity settings when present.
 */
export function extractAgyTranscriptModel(
  sessionId: string | null | undefined,
  options: AgyModelLookupOptions = {},
): string | null {
  const env = options.env ?? process.env;
  const homeDir =
    (options.homeDir && options.homeDir.trim()) ||
    (env.HOME && env.HOME.trim()) ||
    (env.USERPROFILE && env.USERPROFILE.trim()) ||
    os.homedir();
  const cleanSessionId = typeof sessionId === "string" ? sessionId.trim() : "";

  if (cleanSessionId && !cleanSessionId.includes("/") && !cleanSessionId.includes("\\") && !cleanSessionId.includes("..")) {
    const brainDirs: string[] = [];
    const pushUnique = (dir: string | null | undefined): void => {
      if (!dir || !dir.trim()) return;
      const resolved = path.resolve(expandHomePath(dir.trim(), homeDir));
      if (!brainDirs.includes(resolved)) brainDirs.push(resolved);
    };

    const brainOverride = (env.BRAWN_BRAIN_DIR ?? "").trim();
    if (brainOverride) {
      pushUnique(brainOverride);
    }
    for (const dir of options.antigravityDirs ?? []) {
      if (dir && dir.trim()) {
        pushUnique(path.join(dir.trim(), "brain"));
      }
    }
    const envAppData = (env.ANTIGRAVITY_APP_DATA_DIR ?? "").trim();
    if (envAppData) {
      pushUnique(path.join(envAppData, "brain"));
    }
    if (homeDir) {
      pushUnique(path.join(homeDir, ".gemini", "antigravity-cli", "brain"));
      pushUnique(path.join(homeDir, ".gemini", "antigravity", "brain"));
    }

    for (const brainDir of brainDirs) {
      const transcriptPath = path.join(
        brainDir,
        cleanSessionId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const model = extractModelFromTranscriptFile(transcriptPath);
      if (model) {
        return model;
      }
    }
  }

  return homeDir ? readAgyConfiguredDefaultModel(homeDir) : null;
}

/** Map an executor identifier to the model vendor. */
export function vendor(executor?: string | null): string {
  const normalized = toStr(executor).trim().toLowerCase();
  if (normalized === "dsh" || normalized === "deepseek") return "deepseek";
  if (normalized === "claude") return "anthropic";
  if (normalized === "codex") return "openai";
  if (normalized === "agy" || normalized === "gemini") return "google";
  return "other";
}

/** Infer the model provider from the resolved model name; "" means unknown. */
export function modelProvider(resolvedModel?: string | null): string {
  return classifyModelProvider(resolvedModel);
}
