// Read the model Codex is configured to run when dispatch does not pin one.
//
// Codex resolves `model` (and an optional `profile` override) from
// `$CODEX_HOME/config.toml`. Malformed configs fail closed (`null`) rather
// than guessing.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";

export const CODEX_CONFIG_MAX_BYTES = 256 * 1024;

function homeDir(env: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  const configured = (env.HOME ?? "").trim();
  return configured || os.homedir();
}

function expandHome(value: string, env: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  const home = homeDir(env);
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
  return value;
}

/** Absolute path of the Codex config file for the supplied environment. */
export function codexConfigPath(env: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  const configured = (env.CODEX_HOME ?? "").trim();
  const home = configured ? expandHome(configured, env) : path.join(homeDir(env), ".codex");
  return path.join(home, "config.toml");
}

/** Resolve Codex's configured model, or null when unavailable/unparseable. */
export function resolveCodexConfigModel(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string | null {
  const configPath = codexConfigPath(env);
  let fd: number | null = null;
  try {
    fd = fs.openSync(configPath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > CODEX_CONFIG_MAX_BYTES) {
      return null;
    }
    const buffer = Buffer.allocUnsafe(CODEX_CONFIG_MAX_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = fs.readSync(fd, buffer, total, buffer.length - total, total);
      if (read === 0) break;
      total += read;
    }
    if (total > CODEX_CONFIG_MAX_BYTES) {
      return null;
    }
    return parseCodexConfigModel(buffer.toString("utf8", 0, total));
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // A close failure cannot recover a readable config.
      }
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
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
