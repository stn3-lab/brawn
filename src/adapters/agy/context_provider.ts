// Antigravity host context provider: annotations/*.pbtxt, brain/<uuid> dirs,
// PLANNER_RESPONSE transcript parsing, MCP schemas, skills, rules & knowledge.

import * as fs from "node:fs";
import * as path from "node:path";

import { asString, expandHomePath, isDict, parseIsoTimestamp } from "../../shared/utils";
import type {
  HostContextProvider,
  HostConversationDirEntry,
  HostResourcePathEntry,
} from "../types";
import { resolveAntigravityTranscriptPath } from "./platform_discovery";

type Dict = Record<string, any>;

const MAX_KNOWLEDGE_FILES = 400;
const TITLE_RE = /title:\s*"((?:\\.|[^"\\])*)"/;
const PBTXT_ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  '"': '"',
  "\\": "\\",
};
const AGY_KNOWN_STEP_TYPES = new Set([
  "USER_INPUT",
  "PLANNER_RESPONSE",
  "MODEL_TURN",
  "CHECKPOINT",
  "SYSTEM_MESSAGE",
  "GENERIC",
  "ERROR_MESSAGE",
]);
const PENDING_STEP_STATUSES = new Set([
  "RUNNING",
  "IN_PROGRESS",
  "INPROGRESS",
  "PENDING",
  "STARTING",
]);
const ISO_LOCAL_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/;

function isRecord(value: unknown): value is Dict {
  return isDict(value) && !(value instanceof Date);
}

function asInt(value: unknown, fallback = 0): number {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : fallback;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  }
  return fallback;
}

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function parseIsoLocal(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const parsed = new Date(value * 1000);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value !== "string") return null;
  let source = value.trim();
  if (!source) return null;
  if (/[zZ]$/.test(source)) source = `${source.slice(0, -1)}+00:00`;

  const match = ISO_LOCAL_RE.exec(source);
  if (match) {
    const [, yT, mT, dT, hT, minT, sT, frac, zone] = match;
    const [year, month, day, hour, minute, second] = [yT, mT, dT, hT ?? "0", minT ?? "0", sT ?? "0"].map(Number);
    const millis = frac ? Math.trunc(Number(`0.${frac}`) * 1000) : 0;

    let offsetMs = 0;
    if (zone && zone !== "Z") {
      const zm = /^([+-])(\d{2}):?(\d{2})$/.exec(zone)!;
      offsetMs = (zm[1] === "-" ? -1 : 1) * (Number(zm[2]) * 60 + Number(zm[3])) * 60_000;
    }

    const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
    if (
      wall.getUTCFullYear() !== year ||
      wall.getUTCMonth() !== month - 1 ||
      wall.getUTCDate() !== day ||
      wall.getUTCHours() !== hour ||
      wall.getUTCMinutes() !== minute ||
      wall.getUTCSeconds() !== second
    ) {
      return null;
    }
    return zone ? new Date(wall.getTime() - offsetMs) : new Date(year, month - 1, day, hour, minute, second, millis);
  }

  let normalized = /^\d{4}-\d{2}-\d{2} /.test(source) ? source.replace(" ", "T") : source;
  normalized = normalized
    .replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
    .replace(/\.(\d+)([+-]\d{2}:?\d{2})$/, (_m, digits: string, z: string) =>
      `.${digits.length > 3 ? digits.slice(0, 3) : digits.padEnd(3, "0")}${z}`,
    );
  const epochSec = parseIsoTimestamp(normalized);
  return epochSec === null ? null : new Date(epochSec * 1000);
}

function normalizeToolCalls(value: unknown): Dict[] {
  let items = value;
  if (typeof items === "string") {
    try {
      items = JSON.parse(items);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(items)) return [];
  const calls: Dict[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    let args = item.args;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = { _raw: args };
      }
    }
    calls.push({
      name: text(item.name),
      args: isRecord(args) ? args : {},
      call_id: text(item.call_id ?? item.callId ?? item.id) || null,
      status: text(item.status),
      sub_calls: normalizeToolCalls(item.sub_calls ?? item.subCalls ?? item.subtools ?? item.children),
    });
  }
  return calls;
}

function isDir(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function statSignature(target: string): { mtimeNs: bigint; size: number } | null {
  try {
    const stat = fs.statSync(target, { bigint: true });
    return { mtimeNs: stat.mtimeNs, size: Number(stat.size) };
  } catch {
    return null;
  }
}

function sortedEntries(target: string, predicate: (entry: string) => boolean): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(target);
  } catch {
    return [];
  }
  return entries.filter(predicate).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function unescapePbtxt(source: string): string {
  const out: string[] = [];
  for (let i = 0; i < source.length; ) {
    if (source[i] === "\\" && i + 1 < source.length) {
      const next = source[i + 1];
      if (next in PBTXT_ESCAPES) {
        out.push(PBTXT_ESCAPES[next]);
        i += 2;
        continue;
      }
      if (next === "u" && i + 6 <= source.length && /^[0-9a-fA-F]{4}$/.test(source.slice(i + 2, i + 6))) {
        out.push(String.fromCharCode(Number.parseInt(source.slice(i + 2, i + 6), 16)));
        i += 6;
        continue;
      }
      out.push(next);
      i += 2;
      continue;
    }
    out.push(source[i]);
    i += 1;
  }
  return out.join("");
}

export function readAgyAnnotationTitle(
  hostDataDir: string,
  conversationId: string,
): string {
  if (!hostDataDir || !conversationId) return "";
  const target = path.join(hostDataDir, "annotations", `${conversationId}.pbtxt`);
  let content: string;
  try {
    content = fs.readFileSync(target, "utf8");
  } catch {
    return "";
  }
  const match = TITLE_RE.exec(content);
  return match ? unescapePbtxt(match[1]).trim() : "";
}

export function listAgyBrainConversationDirs(
  hostDataDir: string,
): HostConversationDirEntry[] {
  if (!hostDataDir) return [];
  const brain = path.join(hostDataDir, "brain");
  if (!isDir(brain)) return [];
  let conversationIds: string[];
  try {
    conversationIds = fs.readdirSync(brain);
  } catch {
    return [];
  }
  const entries: HostConversationDirEntry[] = [];
  for (const conversationId of conversationIds) {
    const dir = path.join(brain, conversationId);
    if (!isDir(dir)) continue;
    const transcript = path.join(dir, ".system_generated", "logs", "transcript.jsonl");
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(dir).mtimeMs;
    } catch {
      continue;
    }
    const transcriptSig = statSignature(transcript);
    if (transcriptSig) {
      mtimeMs = Math.max(mtimeMs, Number(transcriptSig.mtimeNs / 1_000_000n));
    }
    entries.push({ id: conversationId, dir, transcript, mtimeMs });
  }
  return entries.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

export function listAgyTranscriptPaths(hostDataDir: string): string[] {
  if (!hostDataDir) return [];
  const brain = path.join(hostDataDir, "brain");
  if (!isDir(brain)) return [];
  let conversationIds: string[];
  try {
    conversationIds = fs.readdirSync(brain);
  } catch {
    return [];
  }
  const paths: string[] = [];
  for (const conversationId of conversationIds) {
    const candidate = resolveAntigravityTranscriptPath(conversationId, hostDataDir);
    if (candidate && isFile(candidate)) {
      paths.push(candidate);
    }
  }
  return paths
    .map((target, index) => {
      const signature = statSignature(target);
      return { target, index, mtimeNs: signature?.mtimeNs ?? 0n };
    })
    .sort((left, right) => {
      if (left.mtimeNs > right.mtimeNs) return -1;
      if (left.mtimeNs < right.mtimeNs) return 1;
      return left.index - right.index;
    })
    .map((entry) => entry.target);
}

export function parseAgyTranscript(transcriptPath: string): Dict[] {
  let content: string;
  try {
    content = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return [];
  }
  const steps: Dict[] = [];
  const lines = content.split(/\r\n|\n|\r/);
  for (let offset = 0; offset < lines.length; offset += 1) {
    const line = lines[offset].trim();
    if (!line) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(raw)) continue;
    const rawType = text(raw.type).toUpperCase();
    const stepType = AGY_KNOWN_STEP_TYPES.has(rawType) ? rawType : "GENERIC";
    steps.push({
      step_index: asInt(raw.step_index, offset),
      source: text(raw.source),
      type: stepType,
      is_model_turn: stepType === "PLANNER_RESPONSE" || stepType === "MODEL_TURN",
      created_at: parseIsoLocal(raw.created_at),
      model: text(raw.model),
      input_tokens: Math.max(0, asInt(raw.input_tokens)),
      cache_read_tokens: Math.max(0, asInt(raw.cache_read_tokens)),
      output_tokens: Math.max(0, asInt(raw.output_tokens)),
      has_token_data:
        "input_tokens" in raw ||
        "cache_read_tokens" in raw ||
        "output_tokens" in raw,
      content: text(raw.content),
      content_truncated:
        Array.isArray(raw.truncated_fields) &&
        raw.truncated_fields.some((entry: unknown) => text(entry) === "content"),
      thinking: text(raw.thinking),
      tool_calls: normalizeToolCalls(raw.tool_calls),
      error: text(raw.error),
    });
  }
  let model = "";
  for (const step of steps) {
    if (step.model) {
      model = step.model;
    } else if (step.type === "CHECKPOINT") {
      step.model = model;
    }
  }
  return steps;
}

export function isAgyModelTurnStep(step: Dict): boolean {
  if (step.is_model_turn === true) return true;
  const stepType = typeof step.type === "string" ? step.type.toUpperCase() : "";
  return stepType === "PLANNER_RESPONSE" || stepType === "MODEL_TURN";
}

export function isAgyUsageStep(step: Dict): boolean {
  if (isAgyModelTurnStep(step)) return true;
  const stepType = typeof step.type === "string" ? step.type.toUpperCase() : "";
  return stepType === "CHECKPOINT";
}

export function evaluateAgyTranscriptEntryPending(
  entry: Dict | null,
): { pending: boolean; reason: string | null } {
  if (!entry) return { pending: false, reason: null };
  const type = asString(entry.type ?? entry.step_type ?? entry.stepType).toUpperCase();
  if (type === "USER_INPUT") return { pending: true, reason: "USER_INPUT" };
  const status = asString(entry.status).toUpperCase();
  if (PENDING_STEP_STATUSES.has(status)) {
    return { pending: true, reason: `${type || "STEP"}:${status}` };
  }
  if (
    (type === "PLANNER_RESPONSE" || type === "MODEL_TURN") &&
    Array.isArray(entry.tool_calls) &&
    entry.tool_calls.length > 0
  ) {
    return { pending: true, reason: "PENDING_TOOL_CALL" };
  }
  if (
    (type === "TOOL_CALL" || type === "TOOL_USE" || type === "TOOLCALL") &&
    entry.result === undefined &&
    entry.result_text === undefined
  ) {
    return { pending: true, reason: "PENDING_TOOL_CALL" };
  }
  return { pending: false, reason: null };
}

export function agySkillPaths(
  hostDataDir: string,
  pluginsDir: string,
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  if (hostDataDir) {
    const builtin = path.join(hostDataDir, "builtin", "skills");
    if (isDir(builtin)) {
      for (const name of sortedEntries(builtin, (entry) => isDir(path.join(builtin, entry)))) {
        const candidate = path.join(builtin, name, "SKILL.md");
        if (isFile(candidate)) {
          entries.push([candidate, "builtin"]);
        }
      }
    }
  }
  if (pluginsDir && isDir(pluginsDir)) {
    for (const pluginName of sortedEntries(pluginsDir, (entry) =>
      isDir(path.join(pluginsDir, entry)),
    )) {
      const skillsDir = path.join(pluginsDir, pluginName, "skills");
      if (!isDir(skillsDir)) continue;
      for (const skillName of sortedEntries(skillsDir, (entry) =>
        isDir(path.join(skillsDir, entry)),
      )) {
        const candidate = path.join(skillsDir, skillName, "SKILL.md");
        if (isFile(candidate)) {
          entries.push([candidate, "plugin"]);
        }
      }
    }
  }
  return entries;
}

export function agyMemoryPaths(
  hostDataDir: string,
  pluginsDir: string,
  projectRoot: string | null,
): HostResourcePathEntry[] {
  const entries: HostResourcePathEntry[] = [];
  if (pluginsDir && isDir(pluginsDir)) {
    for (const pluginName of sortedEntries(pluginsDir, (entry) =>
      isDir(path.join(pluginsDir, entry)),
    )) {
      const rulesDir = path.join(pluginsDir, pluginName, "rules");
      if (!isDir(rulesDir)) continue;
      for (const name of sortedEntries(rulesDir, (entry) => {
        const target = path.join(rulesDir, entry);
        return isFile(target) && [".md", ".mdc"].includes(path.extname(target).toLowerCase());
      })) {
        entries.push({ path: path.join(rulesDir, name), kind: "rule" });
      }
    }
  }

  if (projectRoot) {
    const root = expandHomePath(projectRoot);
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const candidate = path.join(root, name);
      if (isFile(candidate)) {
        entries.push({ path: candidate, kind: "workspace" });
      }
    }
    const rulesDir = path.join(root, ".gemini", "rules");
    if (isDir(rulesDir)) {
      for (const name of sortedEntries(rulesDir, (entry) => {
        const target = path.join(rulesDir, entry);
        return entry.endsWith(".md") && isFile(target);
      })) {
        entries.push({ path: path.join(rulesDir, name), kind: "workspace" });
      }
    }
  }

  if (hostDataDir) {
    const knowledge = path.join(hostDataDir, "knowledge");
    if (isDir(knowledge)) {
      const found: string[] = [];
      const walk = (directory: string): void => {
        let names: string[];
        try {
          names = fs.readdirSync(directory);
        } catch {
          return;
        }
        names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
        for (const name of names) {
          const target = path.join(directory, name);
          if (isDir(target)) {
            walk(target);
          } else if (name.endsWith(".md") && isFile(target)) {
            found.push(target);
          }
        }
      };
      walk(knowledge);
      for (const target of found
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
        .slice(0, MAX_KNOWLEDGE_FILES)) {
        entries.push({
          path: target,
          kind: "knowledge",
          name: path.relative(knowledge, target),
        });
      }
    }
  }

  return entries;
}

export function formatAgyUserTurnLabel(content: string): string {
  let source = text(content)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/The current local time is:[^\n]*/gi, " ");
  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(source);
  if (request) source = request[1];
  return source
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Antigravity implementation of `HostContextProvider`. */
export const agyContextProvider: HostContextProvider = {
  listTranscriptPaths: listAgyTranscriptPaths,
  conversationIdFromTranscriptPath: (transcriptPath: string) =>
    path.basename(path.dirname(path.dirname(path.dirname(transcriptPath)))),
  getAnnotationPath: (hostDataDir: string, conversationId: string) =>
    hostDataDir && conversationId
      ? path.join(hostDataDir, "annotations", `${conversationId}.pbtxt`)
      : null,
  readAnnotationTitle: readAgyAnnotationTitle,
  listConversationDirs: listAgyBrainConversationDirs,
  parseTranscript: parseAgyTranscript,
  isModelTurnStep: isAgyModelTurnStep,
  isUsageStep: isAgyUsageStep,
  isCheckpointStep: (step: Dict) =>
    typeof step.type === "string" && step.type.toUpperCase() === "CHECKPOINT",
  evaluateTranscriptEntryPending: evaluateAgyTranscriptEntryPending,
  getMcpSchemasDir: (hostDataDir: string) =>
    hostDataDir ? path.join(hostDataDir, "mcp") : null,
  listSkillPaths: agySkillPaths,
  listMemoryPaths: agyMemoryPaths,
  formatUserTurnLabel: formatAgyUserTurnLabel,
};
