// Read the model Codex is configured to run when dispatch does not pin one.
//
// Codex resolves `model` (and an optional `profile` override) from
// `$CODEX_HOME/config.toml`. Malformed configs fail closed (`null`) rather
// than guessing.

import * as os from "node:os";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { expandHomePath, isRecord, readBoundedFile } from "../../shared/utils";

export const CODEX_CONFIG_MAX_BYTES = 256 * 1024;

function homeDir(env: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  const configured = (env.HOME ?? "").trim();
  return configured || os.homedir();
}

/** Absolute path of the Codex config file for the supplied environment. */
export function codexConfigPath(env: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  const configured = (env.CODEX_HOME ?? "").trim();
  const home = configured ? expandHomePath(configured, homeDir(env)) : path.join(homeDir(env), ".codex");
  return path.join(home, "config.toml");
}

/** Resolve Codex's configured model, or null when unavailable/unparseable. */
export function resolveCodexConfigModel(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string | null {
  const text = readBoundedFile(codexConfigPath(env), CODEX_CONFIG_MAX_BYTES);
  return text !== null ? parseCodexConfigModel(text) : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !(value instanceof Date);
}

function parseCodexToml(text: string): Record<string, unknown> | null {
  try {
    const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    return parseToml(source);
  } catch {
    return null;
  }
}

function selectedProfileRecord(doc: Record<string, unknown>): Record<string, unknown> | null {
  const profile = typeof doc.profile === "string" ? doc.profile : null;
  if (profile && isPlainRecord(doc.profiles) && Object.hasOwn(doc.profiles, profile)) {
    const entry = doc.profiles[profile];
    if (isPlainRecord(entry)) {
      return entry;
    }
  }
  return null;
}

/** Parse top-level `model`/`profile` and the selected profile's model override. */
export function parseCodexConfigModel(text: string): string | null {
  const doc = parseCodexToml(text);
  if (!doc) return null;
  const topModel = typeof doc.model === "string" ? doc.model : null;
  const entry = selectedProfileRecord(doc);
  const selected = entry && typeof entry.model === "string" ? entry.model : undefined;
  const model = (selected ?? topModel ?? "").trim();
  return model || null;
}

export interface CodexConfigAuthSummary {
  modelProvider: string | null;
  openaiBaseUrl: string | null;
  usesCustomProvider: boolean;
}

/**
 * Inspect `model_provider` and `openai_base_url` (top-level or active profile)
 * to detect custom API gateways such as local `magpie` proxies.
 */
export function parseCodexConfigAuth(text: string): CodexConfigAuthSummary | null {
  const doc = parseCodexToml(text);
  if (!doc) return null;
  const entry = selectedProfileRecord(doc);
  const topProvider = typeof doc.model_provider === "string" ? doc.model_provider.trim() : "";
  const profileProvider =
    entry && typeof entry.model_provider === "string" ? entry.model_provider.trim() : "";
  const topBaseUrl = typeof doc.openai_base_url === "string" ? doc.openai_base_url.trim() : "";
  const profileBaseUrl =
    entry && typeof entry.openai_base_url === "string" ? entry.openai_base_url.trim() : "";

  const modelProvider = (profileProvider || topProvider) || null;
  const openaiBaseUrl = (profileBaseUrl || topBaseUrl) || null;
  const usesCustomProvider = Boolean(
    (modelProvider && modelProvider.toLowerCase() !== "openai") || openaiBaseUrl,
  );
  return {
    modelProvider,
    openaiBaseUrl,
    usesCustomProvider,
  };
}

/** Read Codex auth provider configuration from `$CODEX_HOME/config.toml`, or null if absent/invalid. */
export function inspectCodexConfigAuth(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): CodexConfigAuthSummary | null {
  const text = readBoundedFile(codexConfigPath(env), CODEX_CONFIG_MAX_BYTES);
  return text !== null ? parseCodexConfigAuth(text) : null;
}
