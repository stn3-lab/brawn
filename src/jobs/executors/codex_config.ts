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

/** Parse top-level `model`/`profile` and the selected profile's model override. */
export function parseCodexConfigModel(text: string): string | null {
  let doc: Record<string, unknown>;
  try {
    const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    doc = parseToml(source);
  } catch {
    return null;
  }
  const topModel = typeof doc.model === "string" ? doc.model : null;
  const profile = typeof doc.profile === "string" ? doc.profile : null;
  let selected: string | undefined;
  if (profile && isPlainRecord(doc.profiles) && Object.hasOwn(doc.profiles, profile)) {
    const entry = doc.profiles[profile];
    if (isPlainRecord(entry) && typeof entry.model === "string") {
      selected = entry.model;
    }
  }
  const model = (selected ?? topModel ?? "").trim();
  return model || null;
}
