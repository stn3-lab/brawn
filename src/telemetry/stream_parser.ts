// Parse Claude Code stream-json, Codex --json, and DeepSeek Harness --json
// output into dashboard steps.
//
// Pure parsing and presentation helpers, including vendor/model/orb display,
// live here because they share no state with the job store.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { classifyModelProvider } from "../../shared/model_provider";
import { expandHomePath, fileStatSig, parseIsoTimestamp, pyString, pyStringify } from "../shared/utils";

type Dict = Record<string, any>;

export const MAX_STEPS = 40;
export const DETAIL_LIMIT = 240;
export const MODEL_SCAN_BYTES = 64 * 1024;
const DSH_CONFIG_MAX_BYTES = 128 * 1024;
const MODEL_PREFIXES = ["auto/", "group/"];
const MODEL_SUFFIX_RE = /\[[0-9]+[mM]\]$/;
const SHELL_WRAPPER_RE = /^(?:\/usr)?\/bin\/(?:zsh|bash|sh)\s+-l?c\s+([\s\S]*)$/;
const THINKING_TOOL_RE = /\b(?:Read|Glob|Grep)\b/i;
const VERIFY_KEYWORDS = ["unittest", "pytest", "test", "tsc", "typecheck", "lint", "build"];
const VERIFY_COMMAND_RE =
  /\b(?:pytest|unittest|vitest|jest|mocha|tsc|typecheck|eslint|ruff|flake8|mypy|pyright|pylint|biome|oxlint|lint|build|check|verify|ctest|rspec|phpunit|test)\b|\b(?:cargo|go|npm|pnpm|yarn|bun|make|mvn|gradle|dotnet|mix)\s+(?:run\s+)?(?:test|check|vet|clippy|build|lint|typecheck)\b/i;

const ACTIVITY_LABELS: Record<string, string> = {
  preparing: "准备环境中…",
  thinking: "梳理方案与代码…",
  working: "编写实现中…",
  verifying: "验证检查中…",
  done: "已完成",
};

const BLOCKED_LABELS: Record<string, string> = {
  failed: "遇到阻塞",
  timed_out: "执行超时",
  canceled: "已取消",
  interrupted: "已中断",
};

export interface ActivitySummary {
  stage: string;
  activity_label: string;
  stage_progress: number;
}

/** Truthiness for parser values: empty dict/list/string/0 are falsy; NaN is truthy. */
function isPyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) {
    return false;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string") {
    return value.length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

/** Return the first truthy value, or undefined when none is truthy. */
function firstTruthy(...values: unknown[]): unknown {
  for (const value of values) {
    if (isPyTruthy(value)) {
      return value;
    }
  }
  return undefined;
}

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Coerce a truthy value to a string; empty or absent values become "". */
function toStr(value: unknown): string {
  return String(isPyTruthy(value) ? value : "");
}

function pyTitle(text: string): string {
  return text.replace(/[A-Za-z]+/g, (word) => word[0].toUpperCase() + word.slice(1).toLowerCase());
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

export interface DshModelLookupOptions {
  jobDir?: string | null;
  profile?: string | null;
  homeDir?: string | null;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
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
    if (rawProfile === "headless") {
      for (const dshHome of dshHomes) {
        const desktopDir = path.join(dshHome, "profiles", "desktop");
        pushUnique(path.join(desktopDir, "cordis.patch.yml"));
        pushUnique(path.join(desktopDir, "cordis.yml"));
      }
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

export interface AgyModelLookupOptions {
  antigravityDirs?: readonly string[];
  homeDir?: string | null;
  env?: Record<string, string | undefined>;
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

function stepKind(step: Dict): string {
  return toStr(firstTruthy(step.kind, step.type)).trim().toLowerCase();
}

function stepLabel(step: Dict): string {
  return toStr(firstTruthy(step.label, step.title, step.name));
}

function stepText(step: Dict): string {
  return `${stepLabel(step)} ${toStr(firstTruthy(step.detail))}`.trim().toLowerCase();
}

function isPreparingStep(step: Dict): boolean {
  const kind = stepKind(step);
  if (["system", "init", "session", "startup"].includes(kind)) {
    return true;
  }
  if (kind === "turn") {
    const status = toStr(firstTruthy(step.status)).trim().toLowerCase();
    return (
      stepLabel(step).toLowerCase().includes("started") ||
      ["in_progress", "pending", "active", "running"].includes(status)
    );
  }
  return false;
}

function isThinkingStep(step: Dict): boolean {
  const kind = stepKind(step);
  if (["thinking", "reasoning", "analysis"].includes(kind)) {
    return true;
  }
  if (["tool_use", "tool", "tool_call"].includes(kind)) {
    return THINKING_TOOL_RE.test(stepLabel(step));
  }
  return false;
}

function isVerifyingStep(step: Dict): boolean {
  const text = stepText(step);
  return VERIFY_KEYWORDS.some((keyword) => text.includes(keyword));
}

function runningStage(steps: Dict[]): string {
  if (steps.length === 0 || steps.every((step) => isPreparingStep(step))) {
    return "preparing";
  }
  const latest = steps[steps.length - 1];
  if (isThinkingStep(latest)) {
    return "thinking";
  }
  if (isVerifyingStep(latest)) {
    return "verifying";
  }
  return "working";
}

function stageProgressForSteps(steps: Dict[]): number {
  const stage = runningStage(steps);
  if (stage === "preparing") {
    return 1;
  }
  if (stage === "verifying") {
    return 3;
  }
  return 2;
}

/** Translate raw executor state into a compact, product-friendly activity summary. */
export function summarizeActivity(
  status: string | null | undefined,
  steps: Dict[],
  lastEvent?: string | null,
): ActivitySummary {
  void lastEvent; // Reserved for future event-specific nuance; stage is step-driven.
  let normalized = toStr(status).trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "cancelled") normalized = "canceled";
  if (normalized === "timeout") normalized = "timed_out";
  if (normalized === "error") normalized = "failed";

  const safeSteps = steps.filter(isDict);

  if (normalized === "completed") {
    return {
      stage: "done",
      activity_label: ACTIVITY_LABELS.done,
      stage_progress: 4,
    };
  }

  if (normalized in BLOCKED_LABELS || normalized === "blocked") {
    return {
      stage: "blocked",
      activity_label: BLOCKED_LABELS[normalized] ?? "遇到阻塞",
      stage_progress: stageProgressForSteps(safeSteps),
    };
  }

  if (["queued", "pending", "starting", "created"].includes(normalized)) {
    return {
      stage: "preparing",
      activity_label: ACTIVITY_LABELS.preparing,
      stage_progress: 1,
    };
  }

  const stage = runningStage(safeSteps);
  return {
    stage,
    activity_label: ACTIVITY_LABELS[stage],
    stage_progress: stageProgressForSteps(safeSteps),
  };
}

function clip(text: string, limit = DETAIL_LIMIT): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) {
    return trimmed;
  }
  if (limit <= 3) {
    return trimmed.slice(0, limit);
  }
  return `${trimmed.slice(0, limit - 3)}...`;
}

function oneLine(value: unknown, limit = 120): string {
  const text = pyString(value).split(/\s+/).filter(Boolean).join(" ");
  return clip(text, limit);
}

/** Display shell commands without Codex's `/bin/zsh -lc` wrapper. */
export function unwrapCommand(command: unknown): string {
  const text = pyString(command).trim();
  const match = SHELL_WRAPPER_RE.exec(text);
  if (!match) {
    return text;
  }
  let payload = (match[1] ?? "").trim();
  if (payload.length >= 2 && payload[0] === payload[payload.length - 1] && ["'", '"'].includes(payload[0])) {
    payload = payload.slice(1, -1);
  }
  return payload.trim();
}

function eventTimestamp(event: Dict): number {
  for (const key of ["timestamp", "created_at", "time"]) {
    const value = event[key];
    if (typeof value === "number" && !Number.isNaN(value)) {
      return value;
    }
    if (typeof value === "string" && value.trim()) {
      const parsed = parseIsoTimestamp(value.trim());
      if (parsed !== null) {
        return parsed;
      }
    }
  }
  return Date.now() / 1000;
}

function toolTarget(toolInput: unknown): string {
  if (!isDict(toolInput)) {
    return "";
  }
  for (const key of ["command", "file_path", "path", "pattern", "query", "url"]) {
    const value = toolInput[key];
    if (typeof value === "string" && value.trim()) {
      const target = key === "command" ? unwrapCommand(value) : value;
      return oneLine(target, 80);
    }
  }
  return "";
}

function itemStatus(eventType: string, item: Dict): string {
  const status = toStr(firstTruthy(item.status)).toLowerCase();
  if (["failed", "error", "cancelled", "canceled"].includes(status)) {
    return "failed";
  }
  if (item.type === "command_execution") {
    const exitCode = item.exit_code;
    if (
      eventType === "item.completed" &&
      typeof exitCode === "number" &&
      Number.isInteger(exitCode) &&
      exitCode !== 0
    ) {
      return "failed";
    }
  }
  if (["completed", "complete", "success", "succeeded"].includes(status)) {
    return "completed";
  }
  if (eventType === "item.completed") {
    return "completed";
  }
  return "in_progress";
}

function codexItemFields(item: Dict, status: string): [string, string, string] {
  const itemType = toStr(firstTruthy(item.type, "item"));
  if (itemType === "reasoning") {
    const detail = pyString(firstTruthy(item.text, item.reasoning, item.summary));
    return ["reasoning", "Reasoning", detail];
  }
  if (itemType === "agent_message") {
    const detail = pyString(firstTruthy(item.text, item.message));
    return ["agent_message", "Message", detail];
  }
  if (itemType === "command_execution") {
    const command = unwrapCommand(item.command);
    let detail = command;
    const exitCode = item.exit_code;
    if (status === "completed" && exitCode !== null && exitCode !== undefined) {
      detail = `${command} (exit ${exitCode})`;
    }
    return ["command_execution", `Command: ${oneLine(command, 100)}`, detail];
  }
  if (itemType === "file_change") {
    const changes = item.changes;
    let detail: string;
    if (Array.isArray(changes)) {
      const rendered: string[] = [];
      for (const change of changes) {
        if (isDict(change)) {
          const kind = firstTruthy(change.kind, change.type, "change");
          const filePath = firstTruthy(change.path, change.file, "");
          rendered.push(`${kind} ${filePath}`.trim());
        } else {
          rendered.push(pyString(change));
        }
      }
      detail = rendered.join("\n");
    } else {
      detail = pyString(firstTruthy(changes, item.path));
    }
    return ["file_change", "File change", detail];
  }
  if (itemType === "mcp_tool_call") {
    const server = firstTruthy(item.server, item.server_name, "");
    const tool = firstTruthy(item.tool, item.tool_name, "");
    const label = [String(server), String(tool)].filter(Boolean).join(".") || "tool";
    const detail = pyString(item.arguments);
    return ["mcp_tool_call", `MCP: ${oneLine(label, 100)}`, detail];
  }
  const detail = pyString(firstTruthy(item.text, item.message, item.error, item));
  const label = oneLine(pyTitle(itemType.replace(/_/g, " ")), 100);
  return [itemType, label, detail];
}

export interface Step extends Dict {
  index: number;
  kind: string;
  label: string;
  status: string;
  detail: string;
  timestamp: number;
}

export interface Snapshot {
  steps: Step[];
  steps_total: number;
  current_step: string | null;
  session_id: string | null;
  last_event: string | null;
  last_text: string;
  is_error: boolean;
}

/** Incrementally consume CLI stream events and expose a bounded step snapshot. */
export class StreamTracker {
  private steps: Step[] = [];
  private stepsTotal = 0;
  private toolSteps = new Map<string, Step>();
  private toolDetails = new Map<string, string>();
  private codexItems = new Map<string, Step>();
  private claudeBlocks = new Map<string, Step>();
  private agySteps = new Map<number, Step>();
  private agyTextBuffers = new Map<number, string>();
  sessionId: string | null = null;
  lastEvent: string | null = null;
  lastText = "";
  isError = false;
  sawEvent = false;

  private addStep(kind: string, label: string, status: string, detail: unknown, timestamp: number): Step {
    const step: Step = {
      index: this.stepsTotal,
      kind,
      label: oneLine(label, DETAIL_LIMIT),
      status,
      detail: clip(pyString(detail)),
      timestamp,
    };
    this.stepsTotal += 1;
    this.steps.push(step);
    if (this.steps.length > MAX_STEPS) {
      this.steps.shift();
    }
    return step;
  }

  private updateStep(
    step: Step,
    options: { status?: string | null; detail?: unknown; timestamp?: number | null },
  ): void {
    if (options.status !== null && options.status !== undefined) {
      step.status = options.status;
    }
    if (options.detail !== null && options.detail !== undefined) {
      step.detail = clip(pyString(options.detail));
    }
    if (options.timestamp !== null && options.timestamp !== undefined) {
      step.timestamp = options.timestamp;
    }
  }

  feedLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      return;
    }
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (isDict(event)) {
      this.feedEvent(event);
    }
  }

  feedEvent(event: Dict): void {
    this.sawEvent = true;
    const eventType = event.type;
    const subtype = event.subtype;
    const timestamp = eventTimestamp(event);

    const sessionId = firstTruthy(
      event.session_id,
      event.sessionId,
      event.thread_id,
      event.conversation_id,
      isDict(event.step_update) ? event.step_update.conversation_id : null,
      isDict(event.result) ? event.result.conversation_id : null,
    );
    if (typeof sessionId === "string") {
      this.sessionId = sessionId;
    }

    // Antigravity CLI (`agy --output-format stream-json`) emits `{ event: "init" | "step_update" | "result", ... }`.
    const agyEvent = typeof event.event === "string" ? event.event : null;
    if (agyEvent === "init") {
      this.lastEvent = "agy:init";
      const init = isDict(event.init) ? event.init : {};
      const detail = firstTruthy(init.model, init.cwd, "");
      this.addStep("system", "Session initialized", "completed", detail, timestamp);
      return;
    }

    if (agyEvent === "step_update" && isDict(event.step_update)) {
      const update = event.step_update;
      const stepType = toStr(update.step_type).trim().toLowerCase();
      const rawState = toStr(update.state).trim().toUpperCase();
      const stepIndex =
        typeof update.step_index === "number" && Number.isInteger(update.step_index)
          ? update.step_index
          : -1;
      const status =
        rawState === "ERROR" || rawState === "FAILED"
          ? "failed"
          : rawState === "DONE" || rawState === "COMPLETED"
            ? "completed"
            : "in_progress";

      if (stepType === "tool") {
        const toolInfo = isDict(update.tool_info) ? update.tool_info : {};
        const toolName = toStr(firstTruthy(update.tool_name, toolInfo.name, "tool"));
        const params = toolInfo.parameters;
        const target = toolTarget(params);
        const label = `Tool: ${toolName}${target ? ` (${target})` : ""}`;
        const failed =
          status === "failed" ||
          Boolean(update.error) ||
          Boolean(toolInfo.error);
        const effectiveStatus = failed ? "failed" : status;
        const detail =
          toolInfo.output !== undefined
            ? `${clip(pyString(params))} | result: ${pyString(toolInfo.output)}`
            : params;
        this.lastEvent = `agy:tool:${toolName}`;
        let step = stepIndex >= 0 ? this.agySteps.get(stepIndex) : undefined;
        if (!step) {
          step = this.addStep("tool_use", label, effectiveStatus, detail, timestamp);
          if (stepIndex >= 0) {
            this.agySteps.set(stepIndex, step);
          }
        } else {
          this.updateStep(step, { status: effectiveStatus, detail, timestamp });
          step.label = oneLine(label, DETAIL_LIMIT);
        }
        return;
      }

      if (stepType === "agent_response") {
        this.lastEvent = "agy:agent_response";
        const delta = typeof update.text_delta === "string" ? update.text_delta : "";
        if (stepIndex >= 0) {
          const merged = `${this.agyTextBuffers.get(stepIndex) ?? ""}${delta}`;
          this.agyTextBuffers.set(stepIndex, merged);
          if (merged.trim()) {
            this.lastText = merged.trim();
          }
          if (status === "completed") {
            let step = this.agySteps.get(stepIndex);
            if (!step) {
              step = this.addStep("text", "Assistant message", "completed", merged.trim(), timestamp);
              this.agySteps.set(stepIndex, step);
            } else {
              this.updateStep(step, { status: "completed", detail: merged.trim(), timestamp });
            }
          }
        } else if (delta.trim()) {
          this.lastText = delta.trim();
        }
        return;
      }

      if (stepType === "thinking" || stepType === "thought") {
        this.lastEvent = "agy:thinking";
        const text = firstTruthy(update.text_delta, update.text, "");
        if (status === "completed" || text) {
          let step = stepIndex >= 0 ? this.agySteps.get(stepIndex) : undefined;
          if (!step) {
            step = this.addStep("thinking", "Thinking", status, text, timestamp);
            if (stepIndex >= 0) {
              this.agySteps.set(stepIndex, step);
            }
          } else {
            this.updateStep(step, { status, detail: text || undefined, timestamp });
          }
        }
        return;
      }

      if (stepType === "user_input") {
        this.lastEvent = "agy:user_input";
        return;
      }
    }

    if (agyEvent === "result" && isDict(event.result)) {
      const result = event.result;
      this.lastEvent = "agy:result";
      const statusText = toStr(result.status).trim().toUpperCase();
      const failed = Boolean(result.error) || (Boolean(statusText) && statusText !== "SUCCESS");
      this.isError = failed;
      const response = firstTruthy(result.response, result.error, "");
      if (typeof response === "string" && response.trim()) {
        this.lastText = response.trim();
      }
      this.addStep(
        "result",
        "Final result",
        failed ? "failed" : "completed",
        response || statusText,
        timestamp,
      );
      return;
    }

    if (eventType === "thread.started") {
      this.lastEvent = "thread.started";
      if (typeof event.thread_id === "string") {
        this.sessionId = event.thread_id;
      }
      return;
    }

    if (eventType === "session") {
      this.lastEvent = "session";
      if (typeof event.sessionId === "string" && event.sessionId.trim()) {
        this.sessionId = event.sessionId.trim();
      }
      this.addStep(
        "system",
        "Session started",
        "completed",
        firstTruthy(event.cwd, event.model, ""),
        timestamp,
      );
      return;
    }

    if (eventType === "status") {
      const phase = toStr(event.phase).trim().toLowerCase();
      this.lastEvent = `status:${phase || "unknown"}`;
      if (phase === "turn_start") {
        this.addStep(
          "turn",
          `Turn ${toStr(event.turn) || "?"} started`,
          "in_progress",
          "",
          timestamp,
        );
      } else if (phase === "step_start") {
        const detail = [event.turn, event.step]
          .filter((value) => value !== null && value !== undefined && value !== "")
          .join(".");
        this.addStep(
          "step",
          `Step ${toStr(event.step) || "?"} started`,
          "in_progress",
          detail ? `turn ${detail}` : "",
          timestamp,
        );
      } else if (phase === "step_end") {
        this.addStep("step", "Step completed", "completed", "", timestamp);
      } else if (phase === "turn_end") {
        const reason = toStr(firstTruthy(isDict(event.reason) ? event.reason.kind : null)).toLowerCase();
        const failed = Boolean(reason) && !["completed", "success", "ok"].includes(reason);
        this.addStep(
          failed ? "error" : "turn",
          failed ? "Turn failed" : "Turn completed",
          failed ? "failed" : "completed",
          failed ? reason : "",
          timestamp,
        );
      } else {
        this.addStep("status", pyTitle(phase || "Status"), "completed", "", timestamp);
      }
      return;
    }

    if (eventType === "thinking") {
      this.lastEvent = "thinking";
      const thinking = firstTruthy(event.text, event.thinking, "");
      this.addStep("thinking", "Thinking", "completed", thinking, timestamp);
      return;
    }

    if (eventType === "tool_call") {
      const toolName = toStr(firstTruthy(event.tool, event.name, "tool"));
      const toolId = String(firstTruthy(event.callId, event.call_id, event.id, ""));
      const toolInput = event.input;
      const target = toolTarget(toolInput);
      const label = `Tool: ${toolName}${target ? ` (${target})` : ""}`;
      this.lastEvent = "tool_call";
      let step = toolId ? this.toolSteps.get(toolId) : undefined;
      if (!step) {
        step = this.addStep("tool_use", label, "in_progress", toolInput, timestamp);
        if (toolId) {
          this.toolSteps.set(toolId, step);
          this.toolDetails.set(toolId, clip(pyString(toolInput)));
        }
      } else {
        this.updateStep(step, { detail: toolInput, timestamp });
        step.label = oneLine(label, DETAIL_LIMIT);
      }
      return;
    }

    if (eventType === "tool_result") {
      const toolId = String(firstTruthy(event.callId, event.call_id, event.id, ""));
      const resultText = firstTruthy(event.result, event.text, event.output, "");
      const resultStatus = toStr(event.status).trim().toLowerCase();
      const failed =
        (resultStatus !== "" && !["completed", "success", "ok"].includes(resultStatus)) ||
        Boolean(event.isError) ||
        Boolean(event.is_error) ||
        Boolean(event.error) ||
        /\[exit code:\s*[1-9]\d*\]/i.test(pyString(resultText));
      this.lastEvent = "tool_result";
      const status = failed ? "failed" : "completed";
      const step = toolId ? this.toolSteps.get(toolId) : undefined;
      if (step) {
        const prefix = toolId ? this.toolDetails.get(toolId) ?? "" : "";
        const combined = prefix ? `${prefix} | result: ${pyString(resultText)}` : resultText;
        this.updateStep(step, { status, detail: combined, timestamp });
      } else {
        this.addStep("tool_result", "Tool result", status, resultText, timestamp);
      }
      return;
    }

    if (eventType === "text") {
      const text = toStr(event.text);
      this.lastEvent = "text";
      if (text.trim()) {
        this.lastText = text;
      }
      this.addStep("text", "Assistant message", "completed", text, timestamp);
      return;
    }

    if (eventType === "final") {
      this.lastEvent = "final";
      const reason = toStr(firstTruthy(isDict(event.reason) ? event.reason.kind : null)).toLowerCase();
      this.isError = Boolean(reason) && !["completed", "success", "ok"].includes(reason);
      const text = toStr(firstTruthy(event.text, event.result, ""));
      if (text.trim()) {
        this.lastText = text;
      }
      this.addStep(
        "result",
        "Final result",
        this.isError ? "failed" : "completed",
        text || reason,
        timestamp,
      );
      return;
    }

    if (eventType === "turn.started") {
      this.lastEvent = "turn.started";
      this.addStep("turn", "Turn started", "in_progress", "", timestamp);
      return;
    }

    if (eventType === "item.started" || eventType === "item.completed") {
      const item = event.item;
      if (!isDict(item)) {
        return;
      }
      const itemType = toStr(firstTruthy(item.type, "item"));
      this.lastEvent = `${eventType}:${itemType}`;
      const itemId = toStr(item.id);
      const status = itemStatus(String(eventType), item);
      const [kind, label, detail] = codexItemFields(item, status);

      let step = itemId ? this.codexItems.get(itemId) : undefined;
      if (!step) {
        step = this.addStep(kind, label, status, detail, timestamp);
        if (itemId) {
          this.codexItems.set(itemId, step);
        }
      } else {
        this.updateStep(step, { status, detail, timestamp });
        step.kind = kind;
        step.label = oneLine(label, DETAIL_LIMIT);
      }

      if (itemType === "agent_message") {
        const text = firstTruthy(item.text, item.message);
        if (typeof text === "string" && text.trim()) {
          this.lastText = text;
        }
      }
      if (status === "failed") {
        // Reference error/message so the failed branch mirrors the other event branches.
        void firstTruthy(item.error, item.message);
      }
      return;
    }

    if (eventType === "turn.completed") {
      this.lastEvent = "turn.completed";
      this.addStep("turn", "Turn completed", "completed", "", timestamp);
      return;
    }

    if (eventType === "turn.failed") {
      this.lastEvent = "turn.failed";
      this.isError = true;
      let error = event.error;
      if (isDict(error)) {
        error = firstTruthy(error.message, error);
      }
      if (error) {
        this.lastText = pyString(error);
      }
      this.addStep("error", "Turn failed", "failed", error || "Turn failed", timestamp);
      return;
    }

    if (eventType === "error") {
      this.lastEvent = "error";
      this.isError = true;
      let error = event.error;
      if (isDict(error)) {
        error = firstTruthy(error.message, error);
      }
      const message = firstTruthy(error, event.message, "Error");
      if (typeof message === "string") {
        this.lastText = message;
      }
      this.addStep("error", "Error", "failed", message, timestamp);
      return;
    }

    if (eventType === "system") {
      this.lastEvent = subtype ? `system:${subtype}` : "system";
      if (subtype === "init") {
        const detail = firstTruthy(event.model, event.cwd, "");
        this.addStep("system", "Session initialized", "completed", detail, timestamp);
      }
      return;
    }

    if (eventType === "assistant") {
      const message = event.message;
      const content = isDict(message) ? message.content : event.content;
      const blocks = Array.isArray(content) ? content : content !== null && content !== undefined ? [content] : [];
      blocks.forEach((block, position) => {
        if (!isDict(block)) {
          if (typeof block === "string" && block.trim()) {
            this.lastEvent = "assistant:text";
            this.lastText = block;
            this.addStep("text", "Assistant message", "completed", block, timestamp);
          }
          return;
        }
        const blockType = toStr(firstTruthy(block.type, "text"));
        const blockId = toStr(block.id);
        if (blockType === "thinking") {
          const text = firstTruthy(block.thinking, block.text, "");
          this.lastEvent = "assistant:thinking";
          this.addStep("thinking", "Thinking", "completed", text, timestamp);
        } else if (blockType === "tool_use") {
          const toolName = toStr(firstTruthy(block.name, "tool"));
          const toolId = String(
            firstTruthy(block.id, blockId, `claude-tool-${this.stepsTotal}-${position}`),
          );
          const toolInput = block.input;
          const target = toolTarget(toolInput);
          const label = `Tool: ${toolName}${target ? ` (${target})` : ""}`;
          const detail = toolInput;
          let step = this.toolSteps.get(toolId);
          if (!step) {
            step = this.addStep("tool_use", label, "in_progress", detail, timestamp);
            this.toolSteps.set(toolId, step);
            this.toolDetails.set(toolId, clip(pyString(detail)));
          } else {
            this.updateStep(step, { detail, timestamp });
            step.label = oneLine(label, DETAIL_LIMIT);
          }
          this.lastEvent = "assistant:tool_use";
        } else if (blockType === "text") {
          const text = toStr(block.text);
          this.lastEvent = "assistant:text";
          if (text.trim()) {
            this.lastText = text;
          }
          this.addStep("text", "Assistant message", "completed", text, timestamp);
        } else {
          this.lastEvent = `assistant:${blockType}`;
          this.addStep(blockType, oneLine(pyTitle(blockType.replace(/_/g, " "))), "completed", block, timestamp);
        }
      });
      return;
    }

    if (eventType === "user") {
      const message = event.message;
      const content = isDict(message) ? message.content : event.content;
      const blocks = Array.isArray(content) ? content : content !== null && content !== undefined ? [content] : [];
      for (const block of blocks) {
        if (!isDict(block) || block.type !== "tool_result") {
          continue;
        }
        const toolUseId = toStr(block.tool_use_id);
        const isError = Boolean(block.is_error);
        const resultText = block.content;
        const status = isError ? "failed" : "completed";
        const step = this.toolSteps.get(toolUseId);
        if (step) {
          const prefix = this.toolDetails.get(toolUseId) ?? "";
          const combined = prefix ? `${prefix} | result: ${pyString(resultText)}` : resultText;
          this.updateStep(step, { status, detail: combined, timestamp });
        } else {
          this.addStep("tool_result", "Tool result", status, resultText, timestamp);
        }
        this.lastEvent = "user:tool_result";
      }
      return;
    }

    if (
      eventType === "result" ||
      (typeof event.result === "string" && eventType !== "item.started" && eventType !== "item.completed")
    ) {
      this.lastEvent = "result";
      const resultText = event.result;
      if (typeof resultText === "string") {
        this.lastText = resultText;
      }
      this.isError =
        Boolean(event.is_error) ||
        ["error", "error_during_execution", "error_max_turns"].includes(toStr(subtype));
      const status = this.isError ? "failed" : "completed";
      let detail: unknown = typeof resultText === "string" ? resultText : event.error;
      if (!detail) {
        const errors = event.errors;
        detail = errors ? pyString(errors) : "";
      }
      this.addStep("result", "Result", status, detail, timestamp);
      return;
    }

    if (typeof eventType === "string") {
      this.lastEvent = eventType;
    }
  }

  snapshot(): Snapshot {
    const steps = this.steps.map((step) => ({ ...step }));
    const currentStep = steps.length ? steps[steps.length - 1].label : null;
    return {
      steps,
      steps_total: this.stepsTotal,
      current_step: currentStep,
      session_id: this.sessionId,
      last_event: this.lastEvent,
      last_text: this.lastText,
      is_error: this.isError,
    };
  }
}

/** Parse a complete stdout log, including pretty-printed single JSON results. */
export function parseText(raw: string): Snapshot {
  const tracker = new StreamTracker();
  const stripped = raw.trim();
  if (!stripped) {
    return tracker.snapshot();
  }

  let whole: unknown;
  let parsedWhole = true;
  try {
    whole = JSON.parse(stripped);
  } catch {
    parsedWhole = false;
    for (const line of stripped.split(/\r?\n/)) {
      tracker.feedLine(line);
    }
  }

  if (parsedWhole) {
    if (Array.isArray(whole)) {
      for (const event of whole) {
        if (isDict(event)) {
          tracker.feedEvent(event);
        }
      }
    } else if (isDict(whole)) {
      tracker.feedEvent(whole);
    }
  }

  if (!tracker.sawEvent) {
    tracker.lastText = stripped;
  }
  return tracker.snapshot();
}

interface SnapshotCacheEntry {
  size: number;
  mtimeNs: bigint;
  value: Snapshot;
}

// The side panel polls every couple of seconds and each refresh re-derives a
// snapshot for every known job. Stdout logs can be tens of megabytes, so the
// parsed result is memoized against (size, mtime) while the cheap stat stays
// live. Entries are evicted in insertion order once the bound is reached.
const SNAPSHOT_CACHE = new Map<string, SnapshotCacheEntry>();
const SNAPSHOT_CACHE_LIMIT = 512;

function cloneSnapshot(snapshot: Snapshot): Snapshot {
  return { ...snapshot, steps: snapshot.steps.map((step) => ({ ...step })) };
}

/** Drop memoized snapshots; used by tests and after destructive rewrites. */
export function clearSnapshotCache(): void {
  SNAPSHOT_CACHE.clear();
}

/** Read and parse a job stdout log. The executor hint is accepted for parity. */
export function parseStdout(stdoutPath: string, executor?: string | null): Snapshot {
  void executor;
  const signature = fileStatSig(stdoutPath);
  if (!signature) {
    return new StreamTracker().snapshot();
  }
  const cached = SNAPSHOT_CACHE.get(stdoutPath);
  if (cached && cached.size === signature.size && cached.mtimeNs === signature.mtimeNs) {
    return cloneSnapshot(cached.value);
  }
  let raw: string;
  try {
    raw = fs.readFileSync(stdoutPath, "utf8");
  } catch {
    return new StreamTracker().snapshot();
  }
  const snapshot = parseText(raw);
  if (SNAPSHOT_CACHE.size >= SNAPSHOT_CACHE_LIMIT) {
    const oldest = SNAPSHOT_CACHE.keys().next();
    if (!oldest.done) {
      SNAPSHOT_CACHE.delete(oldest.value);
    }
  }
  SNAPSHOT_CACHE.set(stdoutPath, {
    size: signature.size,
    mtimeNs: signature.mtimeNs,
    value: snapshot,
  });
  return cloneSnapshot(snapshot);
}

// ---------------------------------------------------------------------------
// Model/vendor/orb display helpers
// ---------------------------------------------------------------------------

const ORB_THINKING_STAGES = new Set(["explore", "plan", "thinking", "searching", "reading"]);
const ORB_VERIFYING_STAGES = new Set(["verify", "review", "testing"]);
const ORB_QUEUED_STATUSES = new Set(["pending", "queued", "starting", "created"]);
const ORB_FAILED_STATUSES = new Set([
  "failed",
  "error",
  "timed_out",
  "timeout",
  "interrupted",
  "canceled",
  "cancelled",
  "blocked",
]);
const ORB_SEARCH_STAGES = new Set(["searching", "reading", "explore"]);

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

export interface OrbOptions {
  idleState?: string | null;
  stage?: string | null;
  phase?: string | null;
  role?: string | null;
  loopHealth?: string | null;
  status?: string | null;
  idleSec?: number | null;
}

/** Collapse raw job signals into an explicit Brawn orb state. */
export function orbState(status: string | null | undefined, options: OrbOptions = {}): string {
  const normalized = toStr(status).trim().toLowerCase().replace(/-/g, "_");
  const { idleState = null, stage = null, phase = null, role = null, loopHealth = null } = options;
  if (loopHealth === "tripped") {
    return "failed";
  }
  if (normalized === "completed") {
    return "completed";
  }
  if (ORB_FAILED_STATUSES.has(normalized)) {
    return "failed";
  }
  if (ORB_QUEUED_STATUSES.has(normalized)) {
    return "queued";
  }
  if (normalized !== "running") {
    return "queued";
  }

  if (loopHealth === "warning") {
    return "slow_warn";
  }
  if (idleState === "warn") {
    return "slow_warn";
  }
  if (idleState === "stalled") {
    return "stalled";
  }

  const markers = new Set([toStr(stage).trim().toLowerCase(), toStr(phase).trim().toLowerCase()]);
  const normalizedRole = toStr(role).trim().toLowerCase();
  if (hasIntersection(markers, ORB_THINKING_STAGES) || normalizedRole === "explorer") {
    return "thinking";
  }
  if (
    hasIntersection(markers, ORB_VERIFYING_STAGES) ||
    normalizedRole === "reviewer" ||
    normalizedRole === "tester"
  ) {
    return "verifying";
  }
  return "executing";
}

function hasIntersection(left: Set<string>, right: Set<string>): boolean {
  for (const value of left) {
    if (right.has(value)) {
      return true;
    }
  }
  return false;
}

function durationLabel(seconds?: number | null): string {
  const total = Math.trunc(Math.max(0, Number(seconds ?? 0)));
  if (total >= 3600) return `${Math.floor(total / 3600)}h`;
  if (total >= 60) return `${Math.floor(total / 60)}m`;
  return `${total}s`;
}

/** Produce a crisp, human-facing label for an orb state. */
export function orbStatusText(state: string, options: OrbOptions = {}): string {
  const { status = null, idleSec = null, stage = null, phase = null, loopHealth = null } = options;
  if (loopHealth === "tripped") {
    return "循环熔断";
  }
  if (state === "queued") {
    return "Queued";
  }
  if (state === "slow_warn") {
    if (loopHealth === "warning") {
      return "循环预警";
    }
    return `Slow · ${durationLabel(idleSec)}`;
  }
  if (state === "stalled") {
    return `Stalled · ${durationLabel(idleSec)}`;
  }
  if (state === "thinking") {
    const markers = new Set([toStr(stage).trim().toLowerCase(), toStr(phase).trim().toLowerCase()]);
    if (hasIntersection(markers, ORB_SEARCH_STAGES)) {
      return "Searching...";
    }
    return "Reasoning...";
  }
  if (state === "verifying") {
    return "Verifying...";
  }
  if (state === "executing") {
    return "Editing...";
  }
  if (state === "completed") {
    return "Done";
  }

  const normalized = toStr(status).trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "timed_out" || normalized === "timeout") {
    return "Timed Out";
  }
  if (normalized === "canceled" || normalized === "cancelled") {
    return "Canceled";
  }
  if (normalized === "interrupted") {
    return "Interrupted";
  }
  return "Failed";
}

export interface ExecutedCommandRecord {
  command: string;
  exit_code: number | null;
  ok: boolean;
  output_tail?: string;
}

const SHELL_TOOL_NAMES = new Set(["bash", "shell", "pwsh", "run_command", "execute_command"]);
const COMMAND_SCAN_TAIL_BYTES = 2 * 1024 * 1024;

function readBoundedTailUtf8(filePath: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return "";
    fd = fs.openSync(filePath, "r");
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, start);
    let text = buffer.subarray(0, read).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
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

function commandOutputTail(raw: unknown, limit = 160): string | undefined {
  let text = "";
  if (typeof raw === "string") {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .map((entry) => (isDict(entry) && typeof entry.text === "string" ? entry.text : pyString(entry)))
      .join("\n");
  } else if (raw !== null && raw !== undefined) {
    text = pyString(raw);
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\[exit code:\s*\d+\]$/i.test(line));
  if (lines.length === 0) return undefined;
  const tail = lines.slice(-2).join(" | ");
  const clipped = oneLine(tail, limit);
  return clipped || undefined;
}

function parseExitCodeFromText(raw: unknown): number | null {
  const text = typeof raw === "string" ? raw : pyString(raw);
  const bracket = /\[exit code:\s*(\d+)\]/i.exec(text);
  if (bracket) return Number.parseInt(bracket[1], 10);
  const plain = /\bexit(?:\s+code|\s+status)[:=\s]+(\d+)\b/i.exec(text);
  if (plain) return Number.parseInt(plain[1], 10);
  return null;
}

/**
 * Extract the last completed shell commands from an executor's JSONL stdout.
 * Project-agnostic: records whatever commands the worker itself ran plus their
 * objective exit code and a bounded output tail so the worker never needs to
 * narrate test logs in LLM prose.
 */
export function extractExecutedCommands(
  stdoutPath: string,
  maxCommands = 6,
): ExecutedCommandRecord[] {
  if (!stdoutPath || maxCommands <= 0) return [];
  const raw = readBoundedTailUtf8(stdoutPath, COMMAND_SCAN_TAIL_BYTES);
  if (!raw) return [];

  const pendingDsh = new Map<string, string>();
  const pendingClaude = new Map<string, string>();
  const records: ExecutedCommandRecord[] = [];

  const pushRecord = (
    rawCmd: unknown,
    exitCode: number | null,
    ok: boolean,
    outputRaw: unknown,
  ): void => {
    const command = oneLine(unwrapCommand(rawCmd), 180);
    if (!command) return;
    const outputTail = commandOutputTail(outputRaw, 160);
    const entry: ExecutedCommandRecord = { command, exit_code: exitCode, ok };
    if (outputTail) {
      entry.output_tail = outputTail;
    }
    records.push(entry);
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isDict(event)) continue;
    const eventType = event.type;

    if (eventType === "item.completed" && isDict(event.item)) {
      const item = event.item;
      if (item.type === "command_execution") {
        const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
        const ok =
          exitCode !== null
            ? exitCode === 0
            : itemStatus("item.completed", item) !== "failed";
        pushRecord(
          item.command,
          exitCode,
          ok,
          firstTruthy(item.aggregated_output, item.output, ""),
        );
      }
      continue;
    }

    if (eventType === "tool_call") {
      const toolName = toStr(firstTruthy(event.tool, event.name, "")).trim().toLowerCase();
      if (!SHELL_TOOL_NAMES.has(toolName)) continue;
      const callId = String(firstTruthy(event.callId, event.call_id, event.id, ""));
      const cmd = isDict(event.input) ? event.input.command : "";
      if (callId && typeof cmd === "string" && cmd.trim()) {
        pendingDsh.set(callId, cmd);
      }
      continue;
    }

    if (eventType === "tool_result") {
      const callId = String(firstTruthy(event.callId, event.call_id, event.id, ""));
      const cmd = callId ? pendingDsh.get(callId) : undefined;
      if (!cmd) continue;
      pendingDsh.delete(callId);
      const resultRaw = firstTruthy(event.result, event.text, event.output, "");
      const resultStatus = toStr(event.status).trim().toLowerCase();
      const explicitCode =
        typeof event.exitCode === "number"
          ? event.exitCode
          : typeof event.exit_code === "number"
            ? event.exit_code
            : parseExitCodeFromText(resultRaw);
      const failed =
        (resultStatus !== "" && !["completed", "success", "ok"].includes(resultStatus)) ||
        Boolean(event.isError) ||
        Boolean(event.is_error) ||
        Boolean(event.error) ||
        (explicitCode !== null && explicitCode !== 0);
      const exitCode = explicitCode !== null ? explicitCode : failed ? 1 : 0;
      pushRecord(cmd, exitCode, !failed && exitCode === 0, resultRaw);
      continue;
    }

    if (eventType === "assistant") {
      const content = isDict(event.message) ? event.message.content : event.content;
      const blocks = Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (!isDict(block) || block.type !== "tool_use") continue;
        const name = toStr(block.name).trim().toLowerCase();
        if (!SHELL_TOOL_NAMES.has(name)) continue;
        const id = toStr(block.id);
        const cmd = isDict(block.input) ? block.input.command : "";
        if (id && typeof cmd === "string" && cmd.trim()) {
          pendingClaude.set(id, cmd);
        }
      }
      continue;
    }

    if (eventType === "user") {
      const content = isDict(event.message) ? event.message.content : event.content;
      const blocks = Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (!isDict(block) || block.type !== "tool_result") continue;
        const toolUseId = toStr(block.tool_use_id);
        const cmd = toolUseId ? pendingClaude.get(toolUseId) : undefined;
        if (!cmd) continue;
        pendingClaude.delete(toolUseId);
        const isErr = Boolean(block.is_error);
        const parsedCode = parseExitCodeFromText(block.content);
        const exitCode = parsedCode !== null ? parsedCode : isErr ? 1 : 0;
        pushRecord(cmd, exitCode, !isErr && exitCode === 0, block.content);
      }
    }
  }

  if (records.length <= maxCommands) {
    return records;
  }
  // Keep verification commands (tests, builds, typechecks, lint) in the top N
  // even when followed by trailing git/inspection shell calls, preserving
  // chronological order.
  const verifyIndices: number[] = [];
  const otherIndices: number[] = [];
  records.forEach((record, index) => {
    if (VERIFY_COMMAND_RE.test(record.command)) {
      verifyIndices.push(index);
    } else {
      otherIndices.push(index);
    }
  });
  const selectedVerify = verifyIndices.slice(-maxCommands);
  const remaining = maxCommands - selectedVerify.length;
  const selectedOther = remaining > 0 ? otherIndices.slice(-remaining) : [];
  const selected = [...selectedVerify, ...selectedOther].sort((a, b) => a - b);
  return selected.map((index) => records[index]);
}

// Keep the type exported for downstream modules/tests that need the JSON shape.
export type { Dict };
