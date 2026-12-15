// Path normalization, brain/artifact containment, project-root resolution,
// and direct-edit / raw-log-read guard rules.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { resolveStateDir } from "../shared/constants";
import { isSessionOrchestrationActive } from "../shared/session_orchestration";
import { expandHomePath } from "../shared/utils";
import {
  CODE_EXTENSIONS,
  type Dict,
  type HookEnv,
  collect,
  collectKnown,
  deny,
  firstNonEmpty,
  hookConversationId,
  pollGuardEnabled,
  strictDelegationEnabled,
} from "./config";

const PATH_KEYS = [
  "Path", "path", "AbsolutePath", "absolutePath", "absolute_path",
  "file_path", "filePath", "filepath", "target_file", "targetFile",
  "target_path", "targetPath", "file", "uri",
];
const COMMAND_KEYS = ["CommandLine", "commandLine", "command_line", "command", "cmd", "script"];

// .../jobs/<job_id>/stdout.log or stderr.log
const LOG_PATH_RE =
  /(?:^|[\s/\\])jobs[/\\][^/\\\s'"`]+[/\\](?:stdout|stderr)\.log(?![A-Za-z0-9_.])/;

function expandUserString(value: string): string {
  return expandHomePath(value, os.homedir());
}

function normPath(value: unknown): string {
  const text = expandUserString(String(value)).trim();
  return text.replace(/\\/g, "/");
}

/**
 * Separator-normalized path key. Case is folded only on case-insensitive
 * filesystems (Windows and the macOS default), so Linux artifact containment
 * cannot be bypassed by changing a path's case.
 */
export function pathKey(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = normPath(value).replace(/\/+$/, "");
  return platform === "win32" || platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

/** True when a path contains a raw `..` segment, regardless of separators. */
function hasParentTraversal(value: string): boolean {
  return value.replace(/\\/g, "/").split("/").includes("..");
}

/**
 * Resolve a path and, when possible, its filesystem identity.
 *
 * Existing paths use `realpathSync`; for a path that does not exist yet, the
 * nearest existing parent is resolved and the remaining segments are appended.
 * This lets symlinked brain roots compare correctly without requiring the
 * scratch file to exist at hook time.
 */
function canonicalPath(value: string): string {
  const resolved = path.resolve(expandHomePath(value, os.homedir()));
  let current = resolved;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current).replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

/** Exact path-or-child containment after separator/case normalization. */
function isWithinPath(candidate: string, root: string): boolean {
  const normalizedCandidate = pathKey(candidate).replace(/\/+$/, "");
  const normalizedRoot = pathKey(root).replace(/\/+$/, "");
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}

/** Canonical `.../.gemini/antigravity.../brain` root derived from a resolved path. */
function brainRootFromCanonical(canonical: string): string | null {
  const normalized = pathKey(canonical);
  const match = /^(.*?\/\.gemini\/antigravity[^/]*\/brain)(?:\/|$)/.exec(normalized);
  return match ? match[1] : null;
}

/** Canonical brain roots: the default Antigravity store plus host configuration. */
function brainRoots(payload: Dict): string[] {
  const roots = [path.join(os.homedir(), ".gemini", "antigravity", "brain")];
  const geminiHome = path.join(os.homedir(), ".gemini");
  try {
    for (const entry of fs.readdirSync(geminiHome, { withFileTypes: true })) {
      if (entry.isDirectory() && /^antigravity/i.test(entry.name)) {
        roots.push(path.join(geminiHome, entry.name, "brain"));
      }
    }
  } catch {
    // A missing/unreadable host config falls back to the default root.
  }
  const artifact = firstNonEmpty(payload.artifactDirectoryPath, payload.artifact_directory_path);
  if (typeof artifact === "string" && artifact.trim()) {
    roots.push(canonicalPath(artifact));
  }
  return roots;
}

/** True for Antigravity's internal artifact directory, never a project root. */
function isArtifactDirectoryPath(value: string): boolean {
  if (!value.trim()) return false;
  // A traversal-shaped workspace value is never a trustworthy project root.
  if (hasParentTraversal(value)) return true;
  const canonical = canonicalPath(value);
  return brainRootFromCanonical(canonical) !== null;
}

/** Project root carried by a hook payload, if the host supplies one. */
export function hookProjectRoot(payload: Dict): string | null {
  // Workspace/repository fields only. `artifactDirectoryPath` is the brain
  // artifact store (`.../.gemini/antigravity/brain/<uuid>`) and must never be
  // mistaken for the project checkout; when no real workspace is present the
  // value stays null so downstream job/transcript resolution can take over.
  const candidates: unknown[] = [
    payload.projectRoot,
    payload.project_root,
    payload.workspaceRoot,
    payload.workspace_root,
    payload.repositoryRoot,
    payload.repository_root,
    payload.repoRoot,
    payload.repo_root,
    payload.workspacePath,
    payload.workspace_path,
    payload.workingDirectory,
    payload.working_directory,
    payload.projectPath,
    payload.project_path,
    payload.cwd,
    payload.workspace,
  ];
  const workspaces = firstNonEmpty(
    payload.workspacePaths,
    payload.workspace_paths,
    payload.workspaces,
  );
  if (Array.isArray(workspaces)) candidates.push(...workspaces);
  for (const value of candidates) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    // Native enum values such as workspace "share" | "branch" | "inherit" are
    // not paths. Only an expanded absolute path can ever become a project root.
    const expanded = expandUserString(trimmed);
    if (!path.isAbsolute(expanded)) continue;
    if (isArtifactDirectoryPath(trimmed)) continue;
    return expanded;
  }
  return null;
}

function underBrain(rawPath: string, payload: Dict): boolean {
  // Raw traversal never earns the artifact allowlist, even when it happens to
  // resolve back inside a brain root.
  if (!rawPath.trim() || hasParentTraversal(rawPath)) return false;
  const canonical = canonicalPath(rawPath);
  for (const root of brainRoots(payload)) {
    if (isWithinPath(canonical, root)) return true;
  }
  // Keep the CLI/alternate-home variants working when their root does not exist
  // locally; the canonical marker check still enforces a path boundary.
  return brainRootFromCanonical(canonical) !== null;
}

function logReason(): string {
  return (
    "Blocked raw executor log read. Do not read Brawn " +
    "jobs/<id>/stdout.log or stderr.log directly in AGY: it floods the " +
    "context window. Use inspect_task(task_id=..., log_tail_lines=...) " +
    "for a bounded tail, or open the Brawn side panel to watch live progress."
  );
}

function editReason(filePath: string): string {
  return (
    `Blocked direct AGY code edit of ${filePath} because Brawn session ` +
    "orchestration and strict delegation are active for this conversation. " +
    "Dispatch the edit via dispatch_task (or resume_task for a follow-up), then " +
    "review the final diff; or pause Brawn for this session in the side panel. " +
    "Artifact/scratch writes under ~/.gemini/antigravity/brain/ are always " +
    "allowed. Explicit opt-out: BRAWN_STRICT_DELEGATE=0 (also false/off/no). " +
    "Emergency bypass: BRAWN_DIRECT_EDIT_EMERGENCY=1 (alias " +
    "AGY_DIRECT_EDIT_EMERGENCY=1)."
  );
}

function applyPatchReason(): string {
  return (
    "Blocked apply_patch because strict delegation could not determine which files it " +
    "would touch. Include *** Update File:, *** Add File:, or *** Delete File: headers " +
    "with real paths, or dispatch the edit via dispatch_task. Explicit opt-out: " +
    "BRAWN_STRICT_DELEGATE=0. Emergency bypass: BRAWN_DIRECT_EDIT_EMERGENCY=1."
  );
}

export function checkCommand(args: Dict, env: HookEnv): Dict | null {
  if (!pollGuardEnabled(env)) {
    return null;
  }
  const command = collect(args, COMMAND_KEYS).join(" ").replace(/\\/g, "/");
  if (!command.trim()) {
    return null;
  }
  if (LOG_PATH_RE.test(command)) {
    return deny(logReason());
  }
  return null;
}

export function checkLogRead(args: Dict, env: HookEnv): Dict | null {
  if (!pollGuardEnabled(env)) {
    return null;
  }
  for (const filePath of collect(args, PATH_KEYS)) {
    if (LOG_PATH_RE.test(normPath(filePath))) {
      return deny(logReason());
    }
  }
  return null;
}

function deniedEditPath(rawPath: string, payload: Dict): Dict | null {
  const norm = normPath(rawPath);
  if (!norm || underBrain(rawPath, payload)) return null;
  // Relative paths are compared by suffix, not resolved, so a scratch name
  // such as "notes.md" never collides with a protected source file.
  return CODE_EXTENSIONS.has(path.extname(norm).toLowerCase())
    ? deny(editReason(norm))
    : null;
}

/** Paths named by an apply_patch payload's file headers. */
function patchFilePaths(args: Dict): string[] {
  const texts: string[] = [];
  for (const key of ["patch", "Patch", "input", "Input", "text", "Text", "content", "Content"]) {
    const value = args[key];
    if (typeof value === "string") texts.push(value);
  }
  const paths: string[] = [];
  for (const text of texts) {
    for (const match of text.matchAll(/^\s*\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/gim)) {
      paths.push(match[1].replace(/^["'`]|["'`]$/g, ""));
    }
    for (const match of text.matchAll(/^\s*\*\*\*\s+Move\s+to:\s*(.+?)\s*$/gim)) {
      paths.push(match[1].replace(/^["'`]|["'`]$/g, ""));
    }
  }
  return paths;
}

export function checkEdit(
  args: Dict,
  payload: Dict,
  env: HookEnv,
  tool: string,
): Dict | null {
  if (!strictDelegationEnabled(env)) {
    return null;
  }
  if (env.BRAWN_DIRECT_EDIT_EMERGENCY === "1" || env.AGY_DIRECT_EDIT_EMERGENCY === "1") {
    return null;
  }
  const conversationId = hookConversationId(payload);
  if (!isSessionOrchestrationActive(conversationId, resolveStateDir(env), env)) {
    return null;
  }
  const declaredPaths =
    tool === "apply_patch" ? collectKnown(args, PATH_KEYS) : collect(args, PATH_KEYS);
  for (const rawPath of declaredPaths) {
    const denial = deniedEditPath(rawPath, payload);
    if (denial !== null) return denial;
  }
  if (tool !== "apply_patch") {
    return null;
  }
  const patchPaths = patchFilePaths(args);
  if (patchPaths.length === 0) {
    return deny(applyPatchReason());
  }
  for (const rawPath of patchPaths) {
    const denial = deniedEditPath(rawPath, payload);
    if (denial !== null) return denial;
  }
  return null;
}
