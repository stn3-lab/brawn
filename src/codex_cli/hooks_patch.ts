// Surgical, idempotent JSON merger for optional Brawn hooks in `<codexHome>/hooks.json`.
//
// Marks every Brawn-owned hook entry deterministically with `brawn-codex-hook`
// so `uninstall` removes ONLY Brawn entries while preserving all user hooks
// and existing file formatting.

import * as fs from "node:fs";
import { isRecord } from "../shared/utils";
import { atomicWriteFilePreservingMode } from "./toml_patch";

export const BRAWN_CODEX_HOOK_MARKER = "brawn-codex-hook";

export const CODEX_HOOKS_TRUST_NOTICE =
  "Hooks were merged into hooks.json. Codex Desktop requires you to review and trust user hooks before they execute.";

export class HooksPatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HooksPatchError";
  }
}

export interface HooksPatchResult {
  content: string;
  changed: boolean;
  emptyAfterRemoval?: boolean;
}

const BRAWN_PRE_TOOL_MATCHER =
  "mcp__brawn.*|brawn[^:]*:.*|dispatch_task|resume_task|inspect_task|list_tasks|merge_task|cancel_task|wait_for_tasks|open_cockpit";

function detectJsonIndent(text: string): string {
  const match = /\r?\n([ \t]+)"/.exec(text);
  return match ? match[1] : "  ";
}

function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function normalizeCommandScriptPath(scriptPath: string): string {
  // Node and Windows shells accept forward slashes on drive paths (`C:/...`),
  // avoiding backslash-escaping pitfalls across cmd, PowerShell, and sh.
  if (scriptPath.startsWith("\\\\")) {
    return scriptPath;
  }
  return scriptPath.replace(/\\/g, "/");
}

function buildHookCommand(hookGuardScriptPath: string): string {
  const normalized = normalizeCommandScriptPath(hookGuardScriptPath).replace(/"/g, '\\"');
  return `node "${normalized}" --brawn-host=codex --brawn-marker=${BRAWN_CODEX_HOOK_MARKER}`;
}

function buildBrawnHookSpecs(hookGuardScriptPath: string): Record<string, Record<string, unknown>[]> {
  const command = buildHookCommand(hookGuardScriptPath);
  const hookDef = {
    type: "command",
    command,
    timeout: 10,
  };
  return {
    PreToolUse: [
      {
        matcher: BRAWN_PRE_TOOL_MATCHER,
        hooks: [{ ...hookDef }],
      },
    ],
    Stop: [
      {
        hooks: [{ ...hookDef }],
      },
    ],
    SessionStart: [
      {
        hooks: [{ ...hookDef }],
      },
    ],
  };
}

function isBrawnHookCommand(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.id === BRAWN_CODEX_HOOK_MARKER || value.marker === BRAWN_CODEX_HOOK_MARKER) {
    return true;
  }
  if (typeof value.command === "string" && value.command.includes(BRAWN_CODEX_HOOK_MARKER)) {
    return true;
  }
  if (typeof value.statusMessage === "string" && value.statusMessage.includes(BRAWN_CODEX_HOOK_MARKER)) {
    return true;
  }
  return false;
}

function stripBrawnFromEventArray(entries: unknown[]): { kept: unknown[]; removed: number } {
  const kept: unknown[] = [];
  let removed = 0;

  for (const entry of entries) {
    if (isBrawnHookCommand(entry)) {
      removed += 1;
      continue;
    }
    if (isRecord(entry) && Array.isArray(entry.hooks)) {
      const survivingHooks = entry.hooks.filter((hook) => !isBrawnHookCommand(hook));
      const removedHere = entry.hooks.length - survivingHooks.length;
      if (removedHere > 0) {
        removed += removedHere;
        if (survivingHooks.length === 0) {
          continue;
        }
        kept.push({ ...entry, hooks: survivingHooks });
        continue;
      }
    }
    kept.push(entry);
  }

  return { kept, removed };
}

function parseHooksJson(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid JSON";
    throw new HooksPatchError(`Invalid Codex hooks.json: ${detail}`);
  }
  if (!isRecord(parsed)) {
    throw new HooksPatchError("Invalid Codex hooks.json: root must be a JSON object");
  }
  return parsed;
}

function serializeJson(doc: Record<string, unknown>, indent: string, eol: "\r\n" | "\n"): string {
  const serialized = `${JSON.stringify(doc, null, indent)}\n`;
  return eol === "\r\n" ? serialized.replace(/\n/g, "\r\n") : serialized;
}

/** Return true if `hooks.json` text contains any Brawn-marked hook entry. */
export function hasCodexBrawnHooks(existingContent: string): boolean {
  if (!existingContent.trim()) return false;
  let root: Record<string, unknown>;
  try {
    root = parseHooksJson(existingContent);
  } catch {
    return false;
  }
  const containers: Record<string, unknown>[] = [];
  if (isRecord(root.hooks)) {
    containers.push(root.hooks);
  }
  containers.push(root);

  for (const container of containers) {
    for (const value of Object.values(container)) {
      if (!Array.isArray(value)) continue;
      const { removed } = stripBrawnFromEventArray(value);
      if (removed > 0) return true;
    }
  }
  return false;
}

/**
 * Surgically merge Brawn's Codex hook entries into `hooks.json`, replacing any
 * prior Brawn-marked entries idempotently while preserving all user entries.
 */
export function mergeCodexHooks(
  existingContent: string,
  hookGuardScriptPath: string,
): HooksPatchResult {
  const root = parseHooksJson(existingContent);
  const indent = detectJsonIndent(existingContent);
  const eol = detectEol(existingContent);

  if (root.hooks !== undefined && !isRecord(root.hooks)) {
    throw new HooksPatchError('Invalid Codex hooks.json: "hooks" field must be an object');
  }

  const hooksMap: Record<string, unknown> = isRecord(root.hooks) ? { ...root.hooks } : {};
  const brawnSpecs = buildBrawnHookSpecs(hookGuardScriptPath);

  for (const [eventName, brawnEntries] of Object.entries(brawnSpecs)) {
    const existingList = hooksMap[eventName];
    if (existingList !== undefined && !Array.isArray(existingList)) {
      throw new HooksPatchError(
        `Invalid Codex hooks.json: "hooks.${eventName}" must be an array`,
      );
    }
    const { kept } = stripBrawnFromEventArray(Array.isArray(existingList) ? existingList : []);
    hooksMap[eventName] = [...kept, ...brawnEntries];
  }

  const nextRoot: Record<string, unknown> = {
    ...root,
    hooks: hooksMap,
  };
  const nextContent = serializeJson(nextRoot, indent, eol);
  return {
    content: nextContent,
    changed: nextContent !== existingContent,
  };
}

/**
 * Surgically remove ONLY Brawn-marked entries from `hooks.json`, preserving all
 * third-party hooks, sibling top-level keys, and indentation style.
 */
export function removeCodexHooks(existingContent: string): HooksPatchResult {
  if (!existingContent.trim()) {
    return { content: existingContent, changed: false, emptyAfterRemoval: true };
  }
  const root = parseHooksJson(existingContent);
  const indent = detectJsonIndent(existingContent);
  const eol = detectEol(existingContent);

  let totalRemoved = 0;
  const nextRoot: Record<string, unknown> = { ...root };

  if (isRecord(nextRoot.hooks)) {
    const nextHooks: Record<string, unknown> = {};
    for (const [eventName, value] of Object.entries(nextRoot.hooks)) {
      if (!Array.isArray(value)) {
        nextHooks[eventName] = value;
        continue;
      }
      const { kept, removed } = stripBrawnFromEventArray(value);
      totalRemoved += removed;
      if (kept.length > 0 || removed === 0) {
        nextHooks[eventName] = kept;
      }
    }
    if (Object.keys(nextHooks).length === 0 && totalRemoved > 0) {
      delete nextRoot.hooks;
    } else {
      nextRoot.hooks = nextHooks;
    }
  }

  // Also clean up any legacy top-level event arrays that contain Brawn markers.
  for (const [key, value] of Object.entries(nextRoot)) {
    if (key === "hooks" || !Array.isArray(value)) continue;
    const { kept, removed } = stripBrawnFromEventArray(value);
    totalRemoved += removed;
    if (removed > 0) {
      if (kept.length === 0) {
        delete nextRoot[key];
      } else {
        nextRoot[key] = kept;
      }
    }
  }

  if (totalRemoved === 0) {
    return { content: existingContent, changed: false, emptyAfterRemoval: false };
  }

  const emptyAfterRemoval = Object.keys(nextRoot).length === 0;
  const nextContent = emptyAfterRemoval ? "" : serializeJson(nextRoot, indent, eol);
  return {
    content: nextContent,
    changed: nextContent !== existingContent,
    emptyAfterRemoval,
  };
}

/** Read, merge, and atomically write `<codexHome>/hooks.json`. */
export function installCodexHooksFile(
  hooksPath: string,
  hookGuardScriptPath: string,
  options: { dryRun?: boolean } = {},
): HooksPatchResult {
  const existing = fs.existsSync(hooksPath) ? fs.readFileSync(hooksPath, "utf8") : "";
  const result = mergeCodexHooks(existing, hookGuardScriptPath);
  if (!options.dryRun && (result.changed || !fs.existsSync(hooksPath))) {
    atomicWriteFilePreservingMode(hooksPath, result.content);
  }
  return result;
}

/** Read, remove Brawn entries, and atomically update (or delete if now empty) `<codexHome>/hooks.json`. */
export function uninstallCodexHooksFile(
  hooksPath: string,
  options: { dryRun?: boolean } = {},
): HooksPatchResult {
  if (!fs.existsSync(hooksPath)) {
    return { content: "", changed: false, emptyAfterRemoval: true };
  }
  const existing = fs.readFileSync(hooksPath, "utf8");
  const result = removeCodexHooks(existing);
  if (!options.dryRun && result.changed) {
    if (result.emptyAfterRemoval) {
      fs.unlinkSync(hooksPath);
    } else {
      atomicWriteFilePreservingMode(hooksPath, result.content);
    }
  }
  return result;
}
