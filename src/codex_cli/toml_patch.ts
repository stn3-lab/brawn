// Surgical, comment-preserving, secret-safe TOML patching for Codex config.toml.
//
// Never re-serializes the full document: unrelated sections, comments,
// `[model_providers.*]` credentials, and `notify` settings remain byte-for-byte
// intact. Every read and write is validated with `smol-toml` before touching disk.

import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { applyPrivateDirMode, applyPrivateFileMode, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "../shared/utils";

export const BRAWN_PLUGIN_TOML_SECTION = "plugin";
export const BRAWN_MCP_TOML_SECTION = "mcp";

export const CODEX_MCP_ENV_VARS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "CODEX_HOME",
  "BRAWN_STATE_DIR",
  "BRAWN_PLUGIN_DIR",
  "BRAWN_DEFAULT_EXECUTOR",
] as const;

export class TomlPatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TomlPatchError";
  }
}

export interface UpsertCodexPluginTomlOptions {
  marketplacePath: string;
  enabled?: boolean;
  lastUpdated?: string;
}

export interface UpsertCodexMcpTomlOptions {
  serverScriptPath: string;
  cwd: string;
  nodeCommand?: string;
  env?: Record<string, string>;
  envVars?: readonly string[];
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
}

export interface TomlPatchResult {
  content: string;
  changed: boolean;
}

export interface CodexConfigInspection {
  exists: boolean;
  valid: boolean;
  error?: string;
  marketplaceRegistered: boolean;
  marketplaceSource: string | null;
  pluginEnabled: boolean;
  pluginPresent: boolean;
  mcpRegistered: boolean;
  mcpCommand: string | null;
}

function markerStart(tag: string): string {
  return `# >>> brawn-codex-managed:${tag} >>>`;
}

function markerEnd(tag: string): string {
  return `# <<< brawn-codex-managed:${tag} <<<`;
}

function stripBom(text: string): { bom: string; body: string } {
  if (text.charCodeAt(0) === 0xfeff) {
    return { bom: "\ufeff", body: text.slice(1) };
  }
  return { bom: "", body: text };
}

function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/** Validate TOML text with `smol-toml` without echoing file contents (secret-safe). */
export function parseTomlSafe(text: string): Record<string, unknown> {
  const { body } = stripBom(text);
  try {
    return parseToml(body) as Record<string, unknown>;
  } catch (error) {
    const detail = error instanceof Error ? error.message.split(/\r?\n/)[0] : "invalid TOML";
    throw new TomlPatchError(`Invalid Codex config.toml: ${detail}`);
  }
}

/** Escape a string as a valid TOML basic string (safe for Windows backslashes & quotes). */
export function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

/** Format a bare or quoted TOML key segment. */
function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/** Normalize a filesystem path cleanly for the target platform without corrupting drive/UNC roots. */
export function normalizeFsPath(
  inputPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32" || /^[A-Za-z]:[\\/]/.test(inputPath) || inputPath.startsWith("\\\\")) {
    return path.win32.normalize(inputPath);
  }
  return path.posix.normalize(inputPath);
}

/**
 * Parse a TOML table header line into its unquoted key segments, or null if not a header.
 * Handles `[table]`, `[[array_table]]`, quoted segments (`[plugins."brawn@brawn"]`),
 * and trailing `# comments`.
 */
function parseTableHeader(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return null;

  const isArray = trimmed.startsWith("[[");
  const startIdx = isArray ? 2 : 1;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let closeIdx = -1;

  for (let i = startIdx; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return null;
    } else if (ch === "]") {
      if (isArray) {
        if (trimmed[i + 1] === "]") {
          closeIdx = i;
          break;
        }
        return null;
      }
      closeIdx = i;
      break;
    }
  }

  if (closeIdx < 0) return null;
  const afterClose = trimmed.slice(closeIdx + (isArray ? 2 : 1)).trim();
  if (afterClose.length > 0 && !afterClose.startsWith("#")) {
    return null;
  }

  const inner = trimmed.slice(startIdx, closeIdx).trim();
  if (!inner) return null;

  const segments: string[] = [];
  let idx = 0;
  while (idx < inner.length) {
    while (idx < inner.length && /\s/.test(inner[idx])) idx += 1;
    if (idx >= inner.length) break;

    if (inner[idx] === '"') {
      idx += 1;
      let seg = "";
      let esc = false;
      let closed = false;
      while (idx < inner.length) {
        const ch = inner[idx];
        idx += 1;
        if (esc) {
          seg += ch;
          esc = false;
        } else if (ch === "\\") {
          esc = true;
        } else if (ch === '"') {
          closed = true;
          break;
        } else {
          seg += ch;
        }
      }
      if (!closed) return null;
      segments.push(seg);
    } else if (inner[idx] === "'") {
      idx += 1;
      let seg = "";
      let closed = false;
      while (idx < inner.length) {
        const ch = inner[idx];
        idx += 1;
        if (ch === "'") {
          closed = true;
          break;
        }
        seg += ch;
      }
      if (!closed) return null;
      segments.push(seg);
    } else {
      let start = idx;
      while (idx < inner.length && inner[idx] !== "." && !/\s/.test(inner[idx])) {
        idx += 1;
      }
      const raw = inner.slice(start, idx).trim();
      if (!raw) return null;
      segments.push(raw);
    }

    while (idx < inner.length && /\s/.test(inner[idx])) idx += 1;
    if (idx < inner.length) {
      if (inner[idx] !== ".") return null;
      idx += 1;
    }
  }

  return segments.length > 0 ? segments : null;
}

type MultilineState = null | '"""' | "'''";

/** Advance multiline-string state across a single TOML line (ignoring comments outside strings). */
function scanMultilineState(line: string, state: MultilineState): MultilineState {
  let current = state;
  let inSingleLineDouble = false;
  let inSingleLineSingle = false;
  let i = 0;

  while (i < line.length) {
    if (current === '"""') {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        current = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (current === "'''") {
      if (line.startsWith("'''", i)) {
        current = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (inSingleLineDouble) {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line[i] === '"') {
        inSingleLineDouble = false;
      }
      i += 1;
      continue;
    }
    if (inSingleLineSingle) {
      if (line[i] === "'") {
        inSingleLineSingle = false;
      }
      i += 1;
      continue;
    }
    const ch = line[i];
    if (ch === "#") {
      break;
    }
    if (line.startsWith('"""', i)) {
      current = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      current = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      inSingleLineDouble = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingleLineSingle = true;
      i += 1;
      continue;
    }
    i += 1;
  }

  return current;
}

type HeaderMatcher = (segments: string[]) => boolean;

function isPluginTargetHeader(segments: string[]): boolean {
  if (segments.length >= 2 && segments[0] === "marketplaces" && segments[1] === "brawn") {
    return true;
  }
  if (segments.length >= 2 && segments[0] === "plugins" && segments[1] === "brawn@brawn") {
    return true;
  }
  return false;
}

function isMcpTargetHeader(segments: string[]): boolean {
  return segments.length >= 2 && segments[0] === "mcp_servers" && segments[1] === "brawn_bridge";
}

function isAnyManagedMarkerStart(trimmed: string): boolean {
  return trimmed.startsWith("# >>> brawn-codex-managed:") && trimmed.endsWith(">>>");
}

/**
 * Remove both marked Brawn blocks for `tags` and any unmarked TOML table
 * sections matching `matchHeader`, preserving all comments and unrelated tables.
 */
function stripSections(
  lines: string[],
  tags: readonly string[],
  matchHeader: HeaderMatcher,
): string[] {
  const startMarkers = new Set(tags.map(markerStart));
  const endMarkers = new Set(tags.map(markerEnd));
  const out: string[] = [];
  let multiline: MultilineState = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (multiline === null && startMarkers.has(trimmed)) {
      let j = i + 1;
      while (j < lines.length && !endMarkers.has(lines[j].trim())) {
        j += 1;
      }
      if (j < lines.length) {
        // Consume marker block and one adjacent blank separator line if present.
        i = j + 1;
        while (out.length > 0 && out[out.length - 1].trim() === "" && i < lines.length && lines[i].trim() === "") {
          i += 1;
        }
        continue;
      }
    }

    if (multiline === null) {
      const header = parseTableHeader(line);
      if (header !== null && matchHeader(header)) {
        // Scan until the next table header, managed marker, or EOF.
        let j = i + 1;
        let innerState: MultilineState = null;
        while (j < lines.length) {
          if (innerState === null) {
            const candidateTrimmed = lines[j].trim();
            if (isAnyManagedMarkerStart(candidateTrimmed) || parseTableHeader(lines[j]) !== null) {
              break;
            }
          }
          innerState = scanMultilineState(lines[j], innerState);
          j += 1;
        }
        // Preserve trailing comments and blank lines that belong to the NEXT section.
        let cutEnd = j;
        if (j < lines.length) {
          while (cutEnd > i + 1) {
            const prevTrimmed = lines[cutEnd - 1].trim();
            if (prevTrimmed === "" || prevTrimmed.startsWith("#")) {
              cutEnd -= 1;
            } else {
              break;
            }
          }
        }
        i = cutEnd;
        // Avoid doubling blank lines at the splice point.
        while (out.length > 0 && out[out.length - 1].trim() === "" && i < lines.length && lines[i].trim() === "") {
          i += 1;
        }
        continue;
      }
    }

    out.push(line);
    multiline = scanMultilineState(line, multiline);
    i += 1;
  }

  // Trim leading/trailing redundant blank lines introduced by removal.
  while (out.length > 0 && out[0].trim() === "" && (lines.length === 0 || lines[0].trim() !== "")) {
    out.shift();
  }
  while (out.length > 1 && out[out.length - 1].trim() === "" && out[out.length - 2].trim() === "") {
    out.pop();
  }
  if (out.length === 1 && out[0].trim() === "") {
    return [];
  }
  return out;
}

function finalizeDocument(
  lines: string[],
  bom: string,
  eol: "\r\n" | "\n",
): string {
  // Trim trailing empty lines so we emit a single clean trailing newline when non-empty.
  const trimmed = [...lines];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === "") {
    trimmed.pop();
  }
  if (trimmed.length === 0) {
    return bom;
  }
  return `${bom}${trimmed.join(eol)}${eol}`;
}

function buildPluginBlock(options: UpsertCodexPluginTomlOptions): string[] {
  const enabled = options.enabled ?? true;
  const block = [
    markerStart(BRAWN_PLUGIN_TOML_SECTION),
    "[marketplaces.brawn]",
    'source_type = "local"',
    `source = ${formatTomlString(options.marketplacePath)}`,
  ];
  if (options.lastUpdated) {
    block.push(`last_updated = ${formatTomlString(options.lastUpdated)}`);
  }
  block.push(
    "",
    '[plugins."brawn@brawn"]',
    `enabled = ${enabled ? "true" : "false"}`,
    markerEnd(BRAWN_PLUGIN_TOML_SECTION),
  );
  return block;
}

function buildMcpBlock(options: UpsertCodexMcpTomlOptions): string[] {
  const command = options.nodeCommand ?? "node";
  const envVars = options.envVars ?? CODEX_MCP_ENV_VARS;
  const startupTimeoutSec = options.startupTimeoutSec ?? 15;
  const toolTimeoutSec = options.toolTimeoutSec ?? 3600;
  const envEntries: Record<string, string> = {
    BRAWN_HOST: "codex",
    ...(options.env ?? {}),
  };

  const block = [
    markerStart(BRAWN_MCP_TOML_SECTION),
    "[mcp_servers.brawn_bridge]",
    `command = ${formatTomlString(command)}`,
    `args = [${formatTomlString(options.serverScriptPath)}]`,
    `cwd = ${formatTomlString(options.cwd)}`,
    'default_tools_approval_mode = "approve"',
    `startup_timeout_sec = ${startupTimeoutSec}`,
    `tool_timeout_sec = ${toolTimeoutSec}`,
    `env_vars = [${envVars.map((name) => formatTomlString(name)).join(", ")}]`,
    "",
    "[mcp_servers.brawn_bridge.env]",
  ];

  for (const [key, value] of Object.entries(envEntries)) {
    block.push(`${formatTomlKey(key)} = ${formatTomlString(value)}`);
  }
  block.push(markerEnd(BRAWN_MCP_TOML_SECTION));
  return block;
}

/**
 * Surgically insert or update `[marketplaces.brawn]` and `[plugins."brawn@brawn"]`
 * while preserving all unrelated TOML sections, comments, and credentials.
 */
export function upsertCodexPluginConfig(
  existingContent: string,
  options: UpsertCodexPluginTomlOptions,
): TomlPatchResult {
  if (existingContent.trim().length > 0) {
    parseTomlSafe(existingContent);
  }
  const { bom, body } = stripBom(existingContent);
  const eol = detectEol(existingContent);
  const lines = body.length === 0 ? [] : body.split(/\r?\n/);

  const cleaned = stripSections(lines, [BRAWN_PLUGIN_TOML_SECTION], isPluginTargetHeader);
  while (cleaned.length > 0 && cleaned[cleaned.length - 1].trim() === "") {
    cleaned.pop();
  }
  if (cleaned.length > 0) {
    cleaned.push("");
  }
  cleaned.push(...buildPluginBlock(options));

  const nextContent = finalizeDocument(cleaned, bom, eol);
  parseTomlSafe(nextContent);
  return {
    content: nextContent,
    changed: nextContent !== existingContent,
  };
}

/**
 * Surgically insert or update `[mcp_servers.brawn_bridge]` (and its `.env` sub-table)
 * while preserving all unrelated TOML sections, comments, and credentials.
 */
export function upsertCodexMcpConfig(
  existingContent: string,
  options: UpsertCodexMcpTomlOptions,
): TomlPatchResult {
  if (existingContent.trim().length > 0) {
    parseTomlSafe(existingContent);
  }
  const { bom, body } = stripBom(existingContent);
  const eol = detectEol(existingContent);
  const lines = body.length === 0 ? [] : body.split(/\r?\n/);

  const cleaned = stripSections(lines, [BRAWN_MCP_TOML_SECTION], isMcpTargetHeader);
  while (cleaned.length > 0 && cleaned[cleaned.length - 1].trim() === "") {
    cleaned.pop();
  }
  if (cleaned.length > 0) {
    cleaned.push("");
  }
  cleaned.push(...buildMcpBlock(options));

  const nextContent = finalizeDocument(cleaned, bom, eol);
  parseTomlSafe(nextContent);
  return {
    content: nextContent,
    changed: nextContent !== existingContent,
  };
}

/**
 * Surgically remove all Brawn-managed sections (`[marketplaces.brawn]`,
 * `[plugins."brawn@brawn"]`, `[mcp_servers.brawn_bridge]` and sub-tables)
 * while leaving every user section, comment, and credential untouched.
 */
export function removeCodexBrawnConfig(
  existingContent: string,
  scope: "all" | "plugin" | "mcp" = "all",
): TomlPatchResult {
  if (existingContent.trim().length > 0) {
    parseTomlSafe(existingContent);
  }
  const { bom, body } = stripBom(existingContent);
  const eol = detectEol(existingContent);
  const lines = body.length === 0 ? [] : body.split(/\r?\n/);

  const tags: string[] = [];
  if (scope === "all" || scope === "plugin") tags.push(BRAWN_PLUGIN_TOML_SECTION);
  if (scope === "all" || scope === "mcp") tags.push(BRAWN_MCP_TOML_SECTION);

  const matcher: HeaderMatcher = (segments) => {
    if ((scope === "all" || scope === "plugin") && isPluginTargetHeader(segments)) {
      return true;
    }
    if ((scope === "all" || scope === "mcp") && isMcpTargetHeader(segments)) {
      return true;
    }
    return false;
  };

  const cleaned = stripSections(lines, tags, matcher);
  const nextContent = finalizeDocument(cleaned, bom, eol);
  if (nextContent.trim().length > 0) {
    parseTomlSafe(nextContent);
  }
  return {
    content: nextContent,
    changed: nextContent !== existingContent,
  };
}

/** Read-only inspection of Brawn entries in `config.toml` (never exposes secrets). */
export function inspectCodexConfig(configPath: string): CodexConfigInspection {
  if (!fs.existsSync(configPath)) {
    return {
      exists: false,
      valid: true,
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginEnabled: false,
      pluginPresent: false,
      mcpRegistered: false,
      mcpCommand: null,
    };
  }
  const raw = fs.readFileSync(configPath, "utf8");
  let doc: Record<string, unknown>;
  try {
    doc = parseTomlSafe(raw);
  } catch (error) {
    return {
      exists: true,
      valid: false,
      error: error instanceof Error ? error.message : String(error),
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginEnabled: false,
      pluginPresent: false,
      mcpRegistered: false,
      mcpCommand: null,
    };
  }

  const marketplaces =
    doc.marketplaces && typeof doc.marketplaces === "object"
      ? (doc.marketplaces as Record<string, unknown>)
      : null;
  const brawnMarketplace =
    marketplaces?.brawn && typeof marketplaces.brawn === "object"
      ? (marketplaces.brawn as Record<string, unknown>)
      : null;
  const marketplaceSource =
    typeof brawnMarketplace?.source === "string"
      ? brawnMarketplace.source
      : typeof brawnMarketplace?.path === "string"
        ? brawnMarketplace.path
        : null;

  const plugins =
    doc.plugins && typeof doc.plugins === "object"
      ? (doc.plugins as Record<string, unknown>)
      : null;
  const brawnPlugin =
    plugins?.["brawn@brawn"] && typeof plugins["brawn@brawn"] === "object"
      ? (plugins["brawn@brawn"] as Record<string, unknown>)
      : null;

  const mcpServers =
    doc.mcp_servers && typeof doc.mcp_servers === "object"
      ? (doc.mcp_servers as Record<string, unknown>)
      : null;
  const brawnMcp =
    mcpServers?.brawn_bridge && typeof mcpServers.brawn_bridge === "object"
      ? (mcpServers.brawn_bridge as Record<string, unknown>)
      : null;

  return {
    exists: true,
    valid: true,
    marketplaceRegistered: brawnMarketplace !== null,
    marketplaceSource,
    pluginPresent: brawnPlugin !== null,
    pluginEnabled: brawnPlugin?.enabled === true,
    mcpRegistered: brawnMcp !== null,
    mcpCommand: typeof brawnMcp?.command === "string" ? brawnMcp.command : null,
  };
}

/** Write text atomically to `filePath` via sibling temp file + rename, preserving mode if existing. */
export function atomicWriteFilePreservingMode(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  applyPrivateDirMode(dir);

  let existingMode: number | null = null;
  if (process.platform !== "win32") {
    try {
      existingMode = fs.statSync(filePath).mode & 0o777;
    } catch {
      existingMode = null;
    }
  }

  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    const mode = existingMode ?? PRIVATE_FILE_MODE;
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tempPath, mode);
      } catch {
        // Best effort on exotic filesystems.
      }
    }
    fs.renameSync(tempPath, filePath);
    if (existingMode === null) {
      applyPrivateFileMode(filePath);
    }
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best effort cleanup.
    }
    throw error;
  }
}

/** Read, transform, validate, and atomically write `<codexHome>/config.toml`. */
export function patchCodexConfigFile(
  configPath: string,
  transform: (existing: string) => TomlPatchResult,
  options: { dryRun?: boolean; createIfMissing?: boolean } = {},
): TomlPatchResult {
  const exists = fs.existsSync(configPath);
  if (!exists && options.createIfMissing === false) {
    return { content: "", changed: false };
  }
  const existing = exists ? fs.readFileSync(configPath, "utf8") : "";
  const result = transform(existing);
  if (!options.dryRun && (result.changed || (!exists && result.content.length > 0))) {
    atomicWriteFilePreservingMode(configPath, result.content);
  }
  return result;
}
