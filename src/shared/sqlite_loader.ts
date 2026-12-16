// Lazy `node:sqlite` loader shared by read-only conversation database readers.
//
// `node:sqlite` is bundled with Node >= 22.5 (flagged experimental on some
// majors). Loading it lazily via `createRequire` keeps startup working on older
// hosts and in restricted sandboxes, where callers degrade to CLI or transcript
// fallbacks.

import { createRequire } from "node:module";

export type NodeSqliteModule = typeof import("node:sqlite");

const require = createRequire(import.meta.url);

let cachedSqliteModule: NodeSqliteModule | null | undefined;

/** Lazily load `node:sqlite`, caching the module or `null` when unavailable. */
export function loadNodeSqlite(): NodeSqliteModule | null {
  if (cachedSqliteModule !== undefined) {
    return cachedSqliteModule;
  }
  try {
    cachedSqliteModule = require("node:sqlite") as NodeSqliteModule;
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}
