// Antigravity-as-executor transcript and default-model lookup.
//
// Isolated alongside `src/jobs/executors/agy.ts` so `agy` subagent model
// resolution works identically regardless of the active host adapter.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  resolveAntigravityCliDataDir,
  resolveAntigravityDataDir,
  transcriptPathInBrainDir,
} from "../../adapters/agy/platform_discovery";
import { expandHomePath, readBoundedTail, readHeadBytes } from "../../shared/utils";
import { firstTruthy, isDict, iterJsonEvents } from "../../telemetry/parsers/helpers";

export interface AgyModelLookupOptions {
  antigravityDirs?: readonly string[];
  homeDir?: string | null;
  env?: Record<string, string | undefined>;
}

const MODEL_SCAN_BYTES = 64 * 1024;
const MODEL_PREFIXES = ["auto/", "group/"];
const MODEL_SUFFIX_RE = /\[[0-9]+[mM]\]$/;

function normalizeModel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let text = value.trim();
  if (!text) return null;
  text = text.replace(MODEL_SUFFIX_RE, "").trim();
  let changed = true;
  while (changed) {
    changed = false;
    const lowered = text.toLowerCase();
    for (const prefix of MODEL_PREFIXES) {
      if (lowered.startsWith(prefix)) {
        text = text.slice(prefix.length).trim();
        changed = true;
      }
    }
  }
  return text || null;
}

function extractModelFromTranscriptFile(transcriptPath: string): string | null {
  const head = readHeadBytes(transcriptPath, MODEL_SCAN_BYTES);
  if (head === null) return null;
  const scanTranscript = (raw: string): string | null => {
    let fallback: string | null = null;
    for (const entry of iterJsonEvents(raw)) {
      const model = normalizeModel(entry.model ?? entry.model_id ?? entry.modelId);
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
  const cliDataDir = resolveAntigravityCliDataDir({ homedir: homeDir });
  const candidates = [
    ...(cliDataDir ? [path.join(cliDataDir, "settings.json")] : []),
    path.join(homeDir, ".gemini", "config", "config.json"),
  ];
  for (const target of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(target, "utf8"));
      if (!isDict(raw)) continue;
      const userSettings = isDict(raw.userSettings) ? raw.userSettings : {};
      const model = normalizeModel(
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

  if (
    cleanSessionId &&
    !cleanSessionId.includes("/") &&
    !cleanSessionId.includes("\\") &&
    !cleanSessionId.includes("..")
  ) {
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
      pushUnique(path.join(resolveAntigravityCliDataDir({ homedir: homeDir }), "brain"));
      pushUnique(path.join(resolveAntigravityDataDir({ homedir: homeDir }), "brain"));
    }

    for (const brainDir of brainDirs) {
      const transcriptPath = transcriptPathInBrainDir(brainDir, cleanSessionId);
      const model = extractModelFromTranscriptFile(transcriptPath);
      if (model) {
        return model;
      }
    }
  }

  return homeDir ? readAgyConfiguredDefaultModel(homeDir) : null;
}
