import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

// Static Windows portability guard:
// 1. Forbids raw `fs.realpathSync(` (which does not expand Windows 8.3 short
//    names like `RUNNER~1` the way `fs.realpathSync.native` / `safeRealpath`
//    does) across `src/`, `tests/`, and `ui/src/`.
// 2. Forbids raw recursive `fs.rmSync(` / `fs.promises.rm(` in test files so
//    temporary directory teardown always uses `rmWithRetry` / `rmWithRetryAsync`
//    and survives transient Windows NTFS `EBUSY`/`EPERM` locks.

const REPO_ROOT = path.resolve(".");
const SCAN_ROOTS = ["src", "tests", "ui/src"];
const REALPATH_ALLOWLIST = new Set([
  "src/shared/utils.ts",
  "tests/vitest.setup.ts",
  "tests/unit/portability_guard.test.ts",
]);
const SELF_PATH = "tests/unit/portability_guard.test.ts";

function walkTsFiles(rootDir: string, out: string[] = []): string[] {
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.(?:ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function toRelPosix(filePath: string): string {
  return path.relative(REPO_ROOT, filePath).replaceAll(path.sep, "/");
}

/**
 * Blank out `//` and `/* ... *\/` comments while keeping newlines intact so
 * reported line numbers remain exact and prose comments never trigger false
 * positives. String literals are preserved as-is unless skipped here.
 */
function stripCommentsPreservingLines(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  let quote: string | null = null;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < len && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < len) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** Extract the argument slice inside balanced parentheses starting at `openParenIndex`. */
function extractParenArgs(text: string, openParenIndex: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openParenIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(openParenIndex + 1, i);
      }
    }
  }
  return text.slice(openParenIndex + 1);
}

test("no raw fs.realpathSync( calls remain outside safeRealpath / vitest setup", () => {
  const files = SCAN_ROOTS.flatMap((root) => walkTsFiles(path.join(REPO_ROOT, root))).sort();
  assert.ok(files.length > 0, "expected TypeScript source files to scan");

  const violations: string[] = [];
  const rawRealpathRe = /\bfs\.realpathSync\s*\(/g;

  for (const file of files) {
    const rel = toRelPosix(file);
    if (REALPATH_ALLOWLIST.has(rel)) continue;
    const raw = fs.readFileSync(file, "utf8");
    const stripped = stripCommentsPreservingLines(raw);
    for (const match of stripped.matchAll(rawRealpathRe)) {
      const line = lineNumberAt(stripped, match.index ?? 0);
      violations.push(`${rel}:${line}: use safeRealpath(...) or fs.realpathSync.native(...) instead of raw fs.realpathSync(`);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found raw fs.realpathSync( calls (breaks Windows 8.3 short paths):\n${violations.join("\n")}`,
  );
});

test("test files use rmWithRetry / rmWithRetryAsync instead of raw recursive fs.rmSync or fs.promises.rm", () => {
  const files = SCAN_ROOTS.flatMap((root) => walkTsFiles(path.join(REPO_ROOT, root)))
    .filter((file) => /\.test\.tsx?$/.test(file))
    .sort();
  assert.ok(files.length > 0, "expected test files to scan");

  const violations: string[] = [];
  const rmCallRe = /\b(?:fs\.rmSync|fs\.promises\.rm)\s*\(/g;

  for (const file of files) {
    const rel = toRelPosix(file);
    if (rel === SELF_PATH) continue;
    const raw = fs.readFileSync(file, "utf8");
    const stripped = stripCommentsPreservingLines(raw);
    for (const match of stripped.matchAll(rmCallRe)) {
      const matchIndex = match.index ?? 0;
      const openParen = stripped.indexOf("(", matchIndex);
      if (openParen < 0) continue;
      const args = extractParenArgs(stripped, openParen);
      if (/\brecursive\s*:\s*true\b/.test(args)) {
        const line = lineNumberAt(stripped, matchIndex);
        const api = match[0].replace(/\s*\($/, "");
        violations.push(`${rel}:${line}: replace recursive ${api}(...) with rmWithRetry / rmWithRetryAsync`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found raw recursive directory cleanup calls in tests (flaky on Windows NTFS locks):\n${violations.join("\n")}`,
  );
});
