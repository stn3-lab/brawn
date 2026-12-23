import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { classifyModelProvider } from "../../../shared/model_provider";
import { resolveDshHomeDirs } from "../../jobs/executors/dsh_impl/bin";
import {
  parseDshAgentDefaultModelConfig,
  readBoundedDshProfileFile,
} from "../../jobs/executors/dsh_impl/config";
import { createHostAdapter } from "../../adapters";
import { lookupWindowsEnv } from "../../shared/executable";
import { expandHomePath, readBoundedTail, readHeadBytes } from "../../shared/utils";
import { type Dict, firstTruthy, isDict, iterJsonEvents, toStr } from "./helpers";

export const MODEL_SCAN_BYTES = 64 * 1024;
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

export interface PreloadedModelText {
  head: string;
  tail?: string | null;
  fileSize?: number;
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

function scanChunkForModel(raw: string): string | null {
  for (const event of iterJsonEvents(raw)) {
    const model = normalizeModelName(eventModel(event));
    if (model) return model;
  }
  return null;
}

/** Extract the running model name from a preloaded stdout snapshot. */
export function extractModelFromSnapshot(
  preloaded: PreloadedModelText | string,
  executor?: string | null,
): string | null {
  let head: { text: string; fileSize: number };
  let tail: string | null = null;
  if (typeof preloaded === "string") {
    const buffer = Buffer.from(preloaded, "utf8");
    head = {
      text: buffer.subarray(0, MODEL_SCAN_BYTES).toString("utf8"),
      fileSize: buffer.length,
    };
    if (buffer.length > MODEL_SCAN_BYTES) {
      tail = buffer.subarray(buffer.length - MODEL_SCAN_BYTES).toString("utf8");
    }
  } else {
    head = {
      text: preloaded.head,
      fileSize: preloaded.fileSize ?? Buffer.byteLength(preloaded.head, "utf8"),
    };
    tail = preloaded.tail ?? null;
  }
  const fromHead = scanChunkForModel(head.text);
  if (fromHead) return fromHead;
  const normalizedExecutor = typeof executor === "string" ? executor.trim().toLowerCase() : "";
  const scanTail = normalizedExecutor === "agy" || normalizedExecutor === "dsh";
  if (scanTail && head.fileSize > MODEL_SCAN_BYTES && tail !== null) {
    return scanChunkForModel(tail);
  }
  return null;
}

/** Read the first 64 KB of a stdout log (plus tail 64 KB for `agy`/`dsh`) and return the running model name. */
export function extractModel(
  stdoutPath: string,
  executor?: string | null,
  preloaded?: PreloadedModelText | string,
): string | null {
  if (preloaded !== undefined) {
    return extractModelFromSnapshot(preloaded, executor);
  }
  const head = readHeadBytes(stdoutPath, MODEL_SCAN_BYTES);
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
    const tail = readBoundedTail(stdoutPath, MODEL_SCAN_BYTES);
    if (tail) {
      return scanChunkForModel(tail);
    }
  }
  return null;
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
    lookupWindowsEnv(env, "USERPROFILE").trim() ||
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
    const dshHomes = resolveDshHomeDirs({ env, homeDir: options.homeDir ?? homeDir, platform });
    for (const dshHome of dshHomes) {
      const profileDir = path.join(dshHome, "profiles", rawProfile);
      pushUnique(path.join(profileDir, "cordis.patch.yml"));
      pushUnique(path.join(profileDir, "cordis.yml"));
      pushUnique(path.join(dshHome, "cordis.patch.yml"));
      pushUnique(path.join(dshHome, "cordis.yml"));
    }
  }

  for (const candidate of candidates) {
    const content = readBoundedDshProfileFile(candidate);
    if (!content) continue;
    const parsed = parseDshAgentDefaultModelConfig(content);
    const model = parsed?.model ? combineDshProviderModel(parsed.provider, parsed.model) : null;
    if (model) {
      return model;
    }
  }
  return null;
}

function extractModelFromTranscriptFile(transcriptPath: string): string | null {
  const head = readHeadBytes(transcriptPath, MODEL_SCAN_BYTES);
  if (head === null) return null;
  const scanTranscript = (raw: string): string | null => {
    let fallback: string | null = null;
    for (const entry of iterJsonEvents(raw)) {
      const model = normalizeModelName(entry.model ?? entry.model_id ?? entry.modelId);
      if (!model) continue;
      const entryType = typeof entry.type === "string" ? entry.type.trim().toUpperCase() : "";
      if (entryType === "PLANNER_RESPONSE") return model;
      if (!fallback) fallback = model;
    }
    return fallback;
  };
  const fromHead = scanTranscript(head.text);
  if (fromHead) return fromHead;
  if (head.fileSize > MODEL_SCAN_BYTES) {
    const tail = readBoundedTail(transcriptPath, MODEL_SCAN_BYTES);
    if (tail) {
      return scanTranscript(tail);
    }
  }
  return null;
}

function readAgyConfiguredDefaultModel(homeDir: string): string | null {
  const adapter = createHostAdapter({ host: "agy", homeDir });
  const cliDataDir = adapter.resolveCliDataDir?.({ homeDir });
  const candidates = [
    ...(cliDataDir ? [path.join(cliDataDir, "settings.json")] : []),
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
    const adapter = createHostAdapter({ host: "agy", homeDir });
    if (homeDir) {
      const cliDataDir = adapter.resolveCliDataDir?.({ homeDir });
      if (cliDataDir) pushUnique(path.join(cliDataDir, "brain"));
      const dataDir = adapter.resolveDataDir?.({ homeDir });
      if (dataDir) pushUnique(path.join(dataDir, "brain"));
    }

    for (const brainDir of brainDirs) {
      const transcriptPath = adapter.getTranscriptPathInBrainDir?.(brainDir, cleanSessionId);
      if (!transcriptPath) continue;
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
