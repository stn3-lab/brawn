// Codex host context provider: rollout JSONL parsing, token_count telemetry,
// state_5.sqlite / session_index.jsonl title lookup, skills, and AGENTS.md memory.

import * as fs from "node:fs";
import * as path from "node:path";

import { asString, expandHomePath, isDict, parseIsoTimestamp } from "../../shared/utils";
import type {
  HostContextProvider,
  HostResourcePathEntry,
} from "../types";
import {
  listSqliteRolloutPaths,
  readCodexThreadMeta,
  readSessionIndexMap,
  sanitizeCodexTitle,
  scanCodexRolloutFiles,
} from "./thread_store";

type Dict = Record<string, any>;

const MAX_CODEX_TRANSCRIPTS = 60;
const TITLE_CACHE_TTL_MS = 2_000;
const ROLLOUT_UUID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.jsonl)?$/i;
const ISO_LOCAL_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/;

interface TitleCacheEntry {
  at: number;
  indexSig: string;
  dbSig: string;
  titles: Map<string, string>;
}

const titleCacheByHome = new Map<string, TitleCacheEntry>();

function isRecord(value: unknown): value is Dict {
  return isDict(value) && !(value instanceof Date);
}

function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function isDir(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function fileSig(target: string): string {
  try {
    const stat = fs.statSync(target, { bigint: true });
    return `${stat.mtimeNs}:${stat.size}`;
  } catch {
    return "";
  }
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

function parseTimestamp(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = Math.abs(value) < 100_000_000_000 ? value * 1000 : value;
    const parsed = new Date(ms);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value !== "string") return null;
  let source = value.trim();
  if (!source) return null;
  if (/[zZ]$/.test(source)) source = `${source.slice(0, -1)}+00:00`;

  const match = ISO_LOCAL_RE.exec(source);
  if (match) {
    const [, yT, mT, dT, hT, minT, sT, frac, zone] = match;
    const [year, month, day, hour, minute, second] = [
      yT,
      mT,
      dT,
      hT ?? "0",
      minT ?? "0",
      sT ?? "0",
    ].map(Number);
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
      wall.getUTCDate() !== day
    ) {
      return null;
    }
    return zone
      ? new Date(wall.getTime() - offsetMs)
      : new Date(year, month - 1, day, hour, minute, second, millis);
  }

  const epochSec = parseIsoTimestamp(source);
  return epochSec === null ? null : new Date(epochSec * 1000);
}

function cwdToFileUri(cwd: string): string {
  const normalized = cwd.replace(/\\/g, "/");
  const prefixed = /^[A-Za-z]:\//.test(normalized) ? `/${normalized}` : normalized;
  return `file://${encodeURI(prefixed)}`;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item) parts.push(item);
      continue;
    }
    if (!isRecord(item)) continue;
    const chunk =
      typeof item.text === "string"
        ? item.text
        : typeof item.input_text === "string"
          ? item.input_text
          : typeof item.output_text === "string"
            ? item.output_text
            : "";
    if (chunk) parts.push(chunk);
  }
  return parts.join("\n").trim();
}

function parseToolArgs(rawArgs: unknown): Dict {
  if (isRecord(rawArgs)) return rawArgs;
  if (typeof rawArgs === "string" && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      return isRecord(parsed) ? parsed : { _raw: rawArgs };
    } catch {
      return { _raw: rawArgs };
    }
  }
  return {};
}

interface RawUsage {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
  total: number;
}

function readUsageBlock(raw: unknown): RawUsage | null {
  if (!isRecord(raw)) return null;
  const input = Math.max(0, asInt(raw.input_tokens));
  const cached = Math.max(0, asInt(raw.cached_input_tokens ?? raw.cache_read_input_tokens));
  const output = Math.max(0, asInt(raw.output_tokens));
  const reasoning = Math.max(0, asInt(raw.reasoning_output_tokens));
  const total = Math.max(0, asInt(raw.total_tokens, input + output));
  if (input === 0 && cached === 0 && output === 0 && reasoning === 0 && total === 0) {
    return null;
  }
  return { input, cached, output, reasoning, total };
}

function sameUsage(a: RawUsage | null, b: RawUsage | null): boolean {
  if (!a || !b) return false;
  return (
    a.input === b.input &&
    a.cached === b.cached &&
    a.output === b.output &&
    a.reasoning === b.reasoning &&
    a.total === b.total
  );
}

/** List Codex rollout JSONL paths sorted newest-first, bounded to the latest 60 files. */
export function listCodexTranscriptPaths(codexHome: string): string[] {
  if (!codexHome) return [];
  const seen = new Set<string>();
  const collected: Array<{ target: string; mtimeNs: bigint; index: number }> = [];
  let seq = 0;

  const add = (target: string): void => {
    if (!target || seen.has(target)) return;
    seen.add(target);
    try {
      const stat = fs.statSync(target, { bigint: true });
      if (!stat.isFile()) return;
      collected.push({ target, mtimeNs: stat.mtimeNs, index: seq });
      seq += 1;
    } catch {
      // ignore missing/unreadable file
    }
  };

  for (const target of scanCodexRolloutFiles(codexHome, MAX_CODEX_TRANSCRIPTS)) {
    add(target);
  }
  for (const target of listSqliteRolloutPaths(codexHome, MAX_CODEX_TRANSCRIPTS)) {
    add(target);
  }

  return collected
    .sort((left, right) => {
      if (left.mtimeNs > right.mtimeNs) return -1;
      if (left.mtimeNs < right.mtimeNs) return 1;
      return left.index - right.index;
    })
    .slice(0, MAX_CODEX_TRANSCRIPTS)
    .map((entry) => entry.target);
}

/** Extract trailing UUID from `rollout-<ts>-<uuid>.jsonl`, or fall back to filename stem. */
export function codexConversationIdFromTranscriptPath(transcriptPath: string): string {
  const base = path.basename(transcriptPath);
  const match = ROLLOUT_UUID_RE.exec(base);
  if (match) return match[1];
  return path.basename(transcriptPath, path.extname(transcriptPath));
}

/** Return the Codex title index file path (`session_index.jsonl` or `state_5.sqlite`) for cache invalidation. */
export function getCodexAnnotationPath(codexHome: string): string | null {
  if (!codexHome) return null;
  const dbPath = path.join(codexHome, "state_5.sqlite");
  if (isFile(dbPath)) return dbPath;
  const indexPath = path.join(codexHome, "session_index.jsonl");
  if (isFile(indexPath)) return indexPath;
  return null;
}

/** Fast cached title lookup from `state_5.sqlite` or `session_index.jsonl`. */
export function readCodexAnnotationTitle(
  codexHome: string,
  conversationId: string,
): string {
  if (!codexHome || !conversationId) return "";
  const now = Date.now();
  const indexSig = fileSig(path.join(codexHome, "session_index.jsonl"));
  const dbSig = fileSig(path.join(codexHome, "state_5.sqlite"));

  let entry = titleCacheByHome.get(codexHome);
  if (
    !entry ||
    now - entry.at > TITLE_CACHE_TTL_MS ||
    entry.indexSig !== indexSig ||
    entry.dbSig !== dbSig
  ) {
    const titles = new Map<string, string>();
    for (const [id, meta] of readSessionIndexMap(codexHome).entries()) {
      const clean = sanitizeCodexTitle(meta.title ?? "");
      if (clean) titles.set(id, clean);
    }
    entry = { at: now, indexSig, dbSig, titles };
    titleCacheByHome.set(codexHome, entry);
  }

  const cached = entry.titles.get(conversationId);
  if (cached !== undefined) return cached;

  if (dbSig) {
    const meta = readCodexThreadMeta(conversationId, { codexHome });
    const title = sanitizeCodexTitle(meta?.title ?? "");
    entry.titles.set(conversationId, title);
    return title;
  }
  return "";
}

/** Parse a Codex rollout JSONL file into normalized ContextMonitor steps. */
export function parseCodexTranscript(transcriptPath: string): Dict[] {
  let content: string;
  try {
    content = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return [];
  }

  const steps: Dict[] = [];
  let sessionCwd = "";
  let sessionSource = "";
  let sessionOriginator = "";
  let isBrawnWorkerExec = false;
  let currentModel = "";
  let currentEffort = "";
  let currentContextWindow: number | null = null;
  let prevTotalUsage: RawUsage | null = null;
  let pendingToolCalls: Dict[] = [];

  const commonMeta = (timestampRaw: unknown) => ({
    timestamp: typeof timestampRaw === "string" ? timestampRaw : null,
    cwd: sessionCwd,
    host_id: "codex" as const,
    is_brawn_worker_exec: isBrawnWorkerExec,
    effort: currentEffort || null,
    contextWindow: currentContextWindow,
    context_window: currentContextWindow,
  });

  const applyUsageToStep = (
    target: Dict,
    usage: RawUsage,
    contextWindow: number | null,
    timestampRaw: unknown,
    createdAt: Date | null,
  ): void => {
    const cached = Math.min(usage.cached, usage.input > 0 ? usage.input : usage.cached);
    const uncached = Math.max(0, usage.input - cached);
    target.is_model_turn = true;
    target.has_token_data = true;
    target.model = target.model || currentModel;
    target.input_tokens = uncached;
    target.cache_read_tokens = cached;
    target.output_tokens = usage.output;
    target.reasoning_output_tokens = usage.reasoning;
    target.inputTokens = usage.input;
    target.cachedInputTokens = cached;
    target.outputTokens = usage.output;
    target.reasoningOutputTokens = usage.reasoning;
    target.contextWindow = contextWindow;
    target.context_window = contextWindow;
    if (!target.created_at && createdAt) target.created_at = createdAt;
    if (!target.timestamp && typeof timestampRaw === "string") target.timestamp = timestampRaw;
  };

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

    const topType = asString(raw.type);
    const payload = isRecord(raw.payload) ? raw.payload : {};
    const timestampRaw = raw.timestamp ?? payload.timestamp ?? null;
    const createdAt = parseTimestamp(timestampRaw);

    if (topType === "session_meta") {
      sessionCwd = asString(payload.cwd) || sessionCwd;
      sessionOriginator = asString(payload.originator) || sessionOriginator;
      if (typeof payload.source === "string") {
        sessionSource = payload.source.trim();
      } else if (isRecord(payload.source)) {
        sessionSource = Object.keys(payload.source)[0] ?? sessionSource;
      }
      isBrawnWorkerExec =
        sessionOriginator.toLowerCase() === "codex_exec" ||
        sessionOriginator.toLowerCase().includes("codex_exec") ||
        sessionSource.toLowerCase() === "exec";
      if (asString(payload.model)) currentModel = asString(payload.model);

      // Emit a SYSTEM_MESSAGE carrying `file://<cwd>` so ContextMonitor's
      // host-agnostic project inference resolves `project_root` directly.
      steps.push({
        step_index: steps.length,
        source: sessionSource || "codex",
        type: "SYSTEM_MESSAGE",
        is_model_turn: false,
        created_at: createdAt,
        model: currentModel,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        has_token_data: false,
        content: sessionCwd ? `cwd: ${cwdToFileUri(sessionCwd)}` : "",
        content_truncated: false,
        thinking: "",
        tool_calls: [],
        error: "",
        session_id: asString(payload.id) || null,
        originator: sessionOriginator || null,
        cli_version: asString(payload.cli_version) || null,
        git: isRecord(payload.git) ? payload.git : null,
        ...commonMeta(timestampRaw),
      });
      continue;
    }

    if (topType === "turn_context") {
      const model = asString(payload.model);
      if (model) currentModel = model;
      const effort = asString(payload.effort ?? payload.reasoning_effort);
      if (effort) currentEffort = effort;
      const cwd = asString(payload.cwd);
      if (cwd) sessionCwd = cwd;
      continue;
    }

    if (topType === "compacted") {
      steps.push({
        step_index: steps.length,
        source: sessionSource || "codex",
        type: "CHECKPOINT",
        is_model_turn: false,
        created_at: createdAt,
        model: currentModel,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        has_token_data: false,
        content: asString(payload.message),
        content_truncated: false,
        thinking: "",
        tool_calls: [],
        error: "",
        ...commonMeta(timestampRaw),
      });
      continue;
    }

    if (topType === "response_item") {
      const payloadType = asString(payload.type);
      if (payloadType === "function_call" || payloadType === "custom_tool_call") {
        pendingToolCalls.push({
          name: asString(payload.name),
          args: parseToolArgs(payload.arguments ?? payload.input),
          call_id: asString(payload.call_id ?? payload.id) || null,
          status: asString(payload.status),
          sub_calls: [],
        });
        continue;
      }

      if (payloadType === "message") {
        const role = asString(payload.role).toLowerCase();
        const messageText = extractMessageText(payload.content);
        if (role === "user") {
          pendingToolCalls = [];
          steps.push({
            step_index: steps.length,
            source: "user",
            type: "USER_INPUT",
            is_model_turn: false,
            created_at: createdAt,
            model: currentModel,
            input_tokens: 0,
            cache_read_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
            has_token_data: false,
            content: messageText,
            content_truncated: false,
            thinking: "",
            tool_calls: [],
            error: "",
            ...commonMeta(timestampRaw),
          });
        } else if (role === "assistant") {
          const prev = steps.length > 0 ? steps[steps.length - 1] : null;
          if (
            prev &&
            prev.type === "PLANNER_RESPONSE" &&
            prev.has_token_data === true &&
            !prev.content
          ) {
            prev.content = messageText;
            if (pendingToolCalls.length > 0) {
              prev.tool_calls = [...prev.tool_calls, ...pendingToolCalls];
              pendingToolCalls = [];
            }
          } else {
            const toolCalls = pendingToolCalls;
            pendingToolCalls = [];
            steps.push({
              step_index: steps.length,
              source: "assistant",
              type: "PLANNER_RESPONSE",
              is_model_turn: true,
              created_at: createdAt,
              model: currentModel,
              input_tokens: 0,
              cache_read_tokens: 0,
              output_tokens: 0,
              reasoning_output_tokens: 0,
              inputTokens: 0,
              cachedInputTokens: 0,
              outputTokens: 0,
              reasoningOutputTokens: 0,
              has_token_data: false,
              content: messageText,
              content_truncated: false,
              thinking: "",
              tool_calls: toolCalls,
              error: "",
              ...commonMeta(timestampRaw),
            });
          }
        }
      }
      continue;
    }

    if (topType === "event_msg") {
      const eventType = asString(payload.type);
      if (eventType === "context_compacted") {
        steps.push({
          step_index: steps.length,
          source: sessionSource || "codex",
          type: "CHECKPOINT",
          is_model_turn: false,
          created_at: createdAt,
          model: currentModel,
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
          has_token_data: false,
          content: asString(payload.message),
          content_truncated: false,
          thinking: "",
          tool_calls: [],
          error: "",
          ...commonMeta(timestampRaw),
        });
        continue;
      }

      if (eventType === "token_count") {
        const info = isRecord(payload.info) ? payload.info : null;
        if (!info) continue;

        const windowRaw = asInt(info.model_context_window, 0);
        if (windowRaw > 0) currentContextWindow = windowRaw;

        const lastUsage = readUsageBlock(info.last_token_usage);
        const totalUsage = readUsageBlock(info.total_token_usage);

        let turnUsage: RawUsage | null = null;
        if (lastUsage) {
          // Deduplicate consecutive identical token_count snapshots (e.g.
          // repeated on task_complete with the exact same cumulative totals).
          if (totalUsage && sameUsage(totalUsage, prevTotalUsage)) {
            continue;
          }
          turnUsage = lastUsage;
          if (totalUsage) prevTotalUsage = totalUsage;
        } else if (totalUsage) {
          if (sameUsage(totalUsage, prevTotalUsage)) {
            continue;
          }
          const delta: RawUsage = {
            input: Math.max(0, totalUsage.input - (prevTotalUsage?.input ?? 0)),
            cached: Math.max(0, totalUsage.cached - (prevTotalUsage?.cached ?? 0)),
            output: Math.max(0, totalUsage.output - (prevTotalUsage?.output ?? 0)),
            reasoning: Math.max(0, totalUsage.reasoning - (prevTotalUsage?.reasoning ?? 0)),
            total: Math.max(0, totalUsage.total - (prevTotalUsage?.total ?? 0)),
          };
          prevTotalUsage = totalUsage;
          if (delta.input === 0 && delta.cached === 0 && delta.output === 0 && delta.reasoning === 0) {
            continue;
          }
          turnUsage = delta;
        }

        if (!turnUsage) continue;

        // Attach to the immediately preceding assistant response if it doesn't
        // already carry token usage; otherwise emit a new model turn step.
        const prev = steps.length > 0 ? steps[steps.length - 1] : null;
        if (prev && prev.type === "PLANNER_RESPONSE" && prev.has_token_data === false) {
          applyUsageToStep(prev, turnUsage, currentContextWindow, timestampRaw, createdAt);
          if (pendingToolCalls.length > 0) {
            prev.tool_calls = [...prev.tool_calls, ...pendingToolCalls];
            pendingToolCalls = [];
          }
        } else {
          const toolCalls = pendingToolCalls;
          pendingToolCalls = [];
          const step: Dict = {
            step_index: steps.length,
            source: "assistant",
            type: "PLANNER_RESPONSE",
            is_model_turn: true,
            created_at: createdAt,
            model: currentModel,
            input_tokens: 0,
            cache_read_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
            has_token_data: true,
            content: "",
            content_truncated: false,
            thinking: "",
            tool_calls: toolCalls,
            error: "",
            ...commonMeta(timestampRaw),
          };
          applyUsageToStep(step, turnUsage, currentContextWindow, timestampRaw, createdAt);
          steps.push(step);
        }
      }
    }
  }

  // Backfill model onto earlier steps (e.g. session_meta / initial user turn) if needed.
  let activeModel = "";
  for (const step of steps) {
    if (step.model) {
      activeModel = step.model;
    } else if (step.type === "CHECKPOINT" && activeModel) {
      step.model = activeModel;
    }
  }

  return steps;
}

export function isCodexModelTurnStep(step: Dict): boolean {
  if (step.is_model_turn === true) return true;
  const stepType = typeof step.type === "string" ? step.type.toUpperCase() : "";
  return stepType === "PLANNER_RESPONSE" || stepType === "MODEL_TURN";
}

export function isCodexUsageStep(step: Dict): boolean {
  if (isCodexModelTurnStep(step)) return true;
  const stepType = typeof step.type === "string" ? step.type.toUpperCase() : "";
  return stepType === "CHECKPOINT";
}

export function isCodexCheckpointStep(step: Dict): boolean {
  return typeof step.type === "string" && step.type.toUpperCase() === "CHECKPOINT";
}

export function evaluateCodexTranscriptEntryPending(
  entry: Dict | null,
): { pending: boolean; reason: string | null } {
  if (!entry) return { pending: false, reason: null };
  const topType = asString(entry.type);
  const payload = isRecord(entry.payload) ? entry.payload : {};

  if (topType.toUpperCase() === "USER_INPUT") {
    return { pending: true, reason: "USER_INPUT" };
  }
  if (topType === "response_item") {
    const payloadType = asString(payload.type);
    if (payloadType === "message" && asString(payload.role).toLowerCase() === "user") {
      return { pending: true, reason: "USER_INPUT" };
    }
    if (payloadType === "function_call" || payloadType === "custom_tool_call") {
      return { pending: true, reason: "PENDING_TOOL_CALL" };
    }
  }
  if (topType === "event_msg") {
    const eventType = asString(payload.type);
    if (eventType === "task_started" || eventType === "user_message" || eventType === "agent_reasoning") {
      return { pending: true, reason: eventType.toUpperCase() };
    }
    if (eventType === "task_complete" || eventType === "turn_aborted") {
      return { pending: false, reason: null };
    }
  }
  return { pending: false, reason: null };
}

function walkSkillFiles(
  rootDir: string,
  source: string,
  entries: Array<[string, string]>,
  seen: Set<string>,
  maxDepth = 6,
): void {
  if (!rootDir || !isDir(rootDir)) return;
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch {
      return;
    }
    for (const name of names) {
      if (name === "node_modules" || name === ".git") continue;
      const target = path.join(dir, name);
      if (name === "SKILL.md" && isFile(target)) {
        const resolved = path.resolve(target);
        if (!seen.has(resolved)) {
          seen.add(resolved);
          entries.push([resolved, source]);
        }
      } else if (isDir(target)) {
        walk(target, depth + 1);
      }
    }
  };
  walk(rootDir, 0);
}

/** Discover `<codexHome>/skills/**\/SKILL.md` and installed plugin skills. */
export function codexSkillPaths(
  codexHome: string,
  pluginsDir: string,
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  const seen = new Set<string>();
  if (codexHome) {
    walkSkillFiles(path.join(codexHome, "skills"), "user", entries, seen, 5);
  }
  const effectivePluginsDir = pluginsDir || (codexHome ? path.join(codexHome, "plugins") : "");
  if (effectivePluginsDir && isDir(effectivePluginsDir)) {
    // Handles both `<pluginsDir>/<plugin>/skills/**/SKILL.md` and
    // `<pluginsDir>/cache/<marketplace>/<plugin>/<version>/skills/**/SKILL.md`.
    const walkPlugins = (dir: string, depth: number): void => {
      if (depth > 5) return;
      let names: string[];
      try {
        names = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      } catch {
        return;
      }
      for (const name of names) {
        if (name === "node_modules" || name === ".git") continue;
        const target = path.join(dir, name);
        if (!isDir(target)) continue;
        if (name === "skills") {
          walkSkillFiles(target, "plugin", entries, seen, 4);
        } else {
          walkPlugins(target, depth + 1);
        }
      }
    };
    walkPlugins(effectivePluginsDir, 0);
  }
  return entries;
}

/** Discover `<codexHome>/AGENTS.md` and `<projectRoot>/AGENTS.md`. */
export function codexMemoryPaths(
  codexHome: string,
  _pluginsDir: string,
  projectRoot: string | null,
): HostResourcePathEntry[] {
  const entries: HostResourcePathEntry[] = [];
  if (codexHome) {
    for (const fileName of ["AGENTS.md", "AGENTS.override.md"]) {
      const candidate = path.join(codexHome, fileName);
      if (isFile(candidate)) {
        entries.push({ path: candidate, kind: "rule" });
      }
    }
  }
  if (projectRoot) {
    const root = expandHomePath(projectRoot);
    for (const fileName of ["AGENTS.md", "AGENTS.override.md"]) {
      const candidate = path.join(root, fileName);
      if (isFile(candidate)) {
        entries.push({ path: candidate, kind: "workspace" });
      }
    }
  }
  return entries;
}

/** Strip Codex environment/instruction wrappers when forming a short user turn label. */
export function formatCodexUserTurnLabel(content: string): string {
  const stripped = asString(content)
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, " ")
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, " ")
    .replace(/<turn_aborted>[\s\S]*?<\/turn_aborted>/gi, " ");
  return sanitizeCodexTitle(stripped);
}

/** Codex implementation of `HostContextProvider`. */
export const codexContextProvider: HostContextProvider = {
  listTranscriptPaths: listCodexTranscriptPaths,
  conversationIdFromTranscriptPath: codexConversationIdFromTranscriptPath,
  getAnnotationPath: (hostDataDir: string) => getCodexAnnotationPath(hostDataDir),
  readAnnotationTitle: readCodexAnnotationTitle,
  parseTranscript: parseCodexTranscript,
  isModelTurnStep: isCodexModelTurnStep,
  isUsageStep: isCodexUsageStep,
  isCheckpointStep: isCodexCheckpointStep,
  evaluateTranscriptEntryPending: evaluateCodexTranscriptEntryPending,
  listSkillPaths: codexSkillPaths,
  listMemoryPaths: codexMemoryPaths,
  formatUserTurnLabel: formatCodexUserTurnLabel,
};
