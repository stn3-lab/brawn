// Atomic `config.json` IO, inter-process locking, and warning deduplication.

import * as fs from "node:fs";
import * as path from "node:path";

import { atomicWriteJson, safeRealpath, withFileLock } from "../utils";
import { isDict, type Dict } from "./types";

/** Corrupt-file and malformed-env warnings are emitted once per signature. */
const REPORTED_WARNINGS = new Set<string>();

export function reportWarning(signature: string, message: string): void {
  if (REPORTED_WARNINGS.has(signature)) return;
  // Bound the dedupe set so a long-lived process cannot grow it forever.
  if (REPORTED_WARNINGS.size > 128) REPORTED_WARNINGS.clear();
  REPORTED_WARNINGS.add(signature);
  try {
    console.error(`[brawn] ${message}`);
  } catch {
    // Diagnostics must never throw (tests replace console.error).
  }
}

export function readJsonObject(target: string): Dict {
  let raw: string;
  try {
    raw = fs.readFileSync(target, "utf8");
  } catch (error) {
    // A missing config file is the normal first-run state, not corruption.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      reportWarning(
        `read:${target}:${(error as Error)?.message ?? ""}`,
        `could not read ${target}: ${(error as Error)?.message ?? String(error)}; using safe defaults`,
      );
    }
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isDict(parsed)) {
      reportWarning(
        `shape:${target}:${raw.length}`,
        `${target} must contain a JSON object; using safe defaults`,
      );
      return {};
    }
    return parsed;
  } catch (error) {
    let stamp = "";
    try {
      const stat = fs.statSync(target);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      stamp = String(raw.length);
    }
    reportWarning(
      `parse:${target}:${stamp}`,
      `${target} is not valid JSON (${(error as Error)?.message ?? String(error)}); using safe defaults`,
    );
    return {};
  }
}

export function configPath(stateDir: string): string {
  return path.join(stateDir, "config.json");
}

/** Read the persisted state config without mutating or normalizing it. */
export function readConfig(stateDir: string): Dict {
  return readJsonObject(configPath(stateDir));
}

export function readPluginConfig(pluginRoot: string | undefined): Dict {
  if (!pluginRoot) {
    return {};
  }
  try {
    return readJsonObject(safeRealpath(path.join(pluginRoot, "config.json")));
  } catch {
    return {};
  }
}

export function writeConfigAtomic(stateDir: string, data: Dict): void {
  fs.mkdirSync(stateDir, { recursive: true });
  atomicWriteJson(configPath(stateDir), data);
}

export function withConfigLock<T>(stateDir: string, fn: () => T): T {
  return withFileLock(configPath(stateDir), fn);
}
