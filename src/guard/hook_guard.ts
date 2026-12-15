// PreToolUse hard guard for the Brawn anti-context-bloat policy.
//
// Reads an Antigravity hook payload from stdin and emits one JSON decision on
// stdout, always exiting 0. The guard fails open so a malformed payload never
// bricks the agent.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { expandHomePath } from "../shared/utils";
import { normalizeConversationId } from "../shared/conversation_id";
import { resolveStateDir, SERVER_VERSION } from "../shared/constants";
import {
  markCriticalUpdateAnnounced,
  readPendingCriticalUpdateAnnouncement,
} from "../shared/updater";
import {
  recordScopedConversationBinding,
  resolveBindingScope,
} from "../wake/conversation_binding";
import { isPidAlive, readDaemonMetadata } from "../daemon/lifecycle";
import { probeEnvironmentCapabilities } from "../jobs/capabilities";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EXECUTOR_NAMES,
  normalizeBooleanSetting,
  readConfig,
  readUnifiedSettings,
  resolveAutoOpenPanel,
} from "../shared/settings";
import {
  hasAnyHistoricalJobs,
  markOnboardingPromptIntroduced,
  readOnboardingState,
} from "../shared/onboarding";
import {
  markPanelPillPending,
} from "../shared/panel_pill";
import {
  activateSessionOnDispatch,
  applyBrawnSlashDirective,
  buildPreInvocationInjection,
  HIGH_TRUST_ORCHESTRATOR_BRIEF,
  isSessionOrchestrationActive,
  parseBrawnSlashDirective,
  PAUSED_ORCHESTRATOR_NOTICE,
  readLatestUserInputFromTranscript,
  setSessionOrchestrationMode,
  type BrawnSlashDirective,
  type PreInvocationHookInjection,
} from "../shared/session_orchestration";
import {
  mergeConversationState,
  readConversationState,
} from "../shared/conversation_state";
import {
  readBrainHookState,
  recordBrainIdle,
  recordBrainRunning,
} from "../cockpit/brain_state";
import {
  clearWakeActivity,
  consumeWakeInflight,
  recordWakeActivity,
} from "../shared/panel_session";

type Dict = Record<string, any>;

export const CODE_EXTENSIONS = new Set([
  ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".scss",
  ".html", ".vue", ".svelte", ".go", ".rs", ".java", ".kt", ".swift",
  ".c", ".cpp", ".h", ".sh", ".sql", ".json", ".yaml", ".yml", ".toml",
]);

// AGY emits snake_case names; the bare `read`/`write`/`edit`/`bash` aliases keep
// this guard usable by other hosts that reuse the same hook payload shape.
export const READ_TOOLS = new Set(["read_file", "view_file", "readfile", "viewfile", "read", "view"]);
export const EDIT_TOOLS = new Set([
  "edit_file", "write_file", "write_to_file", "editfile", "writefile",
  "writetofile", "write", "edit",
  "apply_patch", "replace_file_content", "multi_replace_file_content",
]);
export const RUN_TOOLS = new Set([
  "run_command", "runcommand", "run_shell_command", "bash", "shell",
  "execute_command",
]);
export const SCHEDULE_TOOLS = new Set(["schedule"]);
export const NATIVE_BOARD_TOOLS = new Set(["read_board", "swarm_wait", "post_board"]);
const NATIVE_COMPLEMENTARY_SUBAGENTS = new Set(["browser", "research", "image-generator"]);
export const MCP_CALL_TOOLS = new Set([
  "call_mcp_tool", "callmcptool", "call_mcp", "mcp_call", "mcp_tool_call",
  "usemcptool",
]);
const RUNNING_STATUS_SET = new Set(["running", "queued", "pending", "starting", "in_progress"]);

// A schedule wake-up replays the whole conversation. AGY used it as a 90-180s
// poll timer, which dominated quota usage, so polling-intent prompts are
// rejected while jobs are running; genuine reminders still pass.
const POLL_PROMPT_RE =
  /inspect_task|list_tasks|dashboard_state|\b(?:dsh|claude|codex|agy|gemini|job)-\d{6}-[0-9a-f]{4,}\b|\bpoll(?:ing)?\b|\b(?:check|checking|watch|watch(?:ing)?|monitor|monitoring)\b[^.\n]{0,80}\b(?:job|jobs|batch|batches|worktree|worktrees)\b|\bonce\s+(?:it\s+)?(?:is\s+)?(?:completed|finished|done)\b/i;
const SCHEDULE_PROMPT_KEYS = ["Prompt", "prompt", "Message", "message", "Text", "text"];
const JOB_ID_RE = /\b(?:dsh|claude|codex|agy|gemini|job)-\d{6}-[0-9a-f]{4,}\b/g;
// Stateless variant: a /g regex used with `.test()` leaks `lastIndex` between
// calls, which would make validation depend on call order.
const JOB_ID_EXACT_RE = /^(?:dsh|claude|codex|agy|gemini|job)-\d{6}-[0-9a-f]{4,}$/;
const RUNNING_STATUSES = new Set(["running", "queued", "pending", "starting", "in_progress"]);

// `inspect_task` is legitimate once per finished task, but a tight loop on a
// still-running task just replays the conversation. Allow the first check, then
// require a cooldown while that task is still running.
const DETAIL_REPEAT_COOLDOWN_SEC = 180;

const PATH_KEYS = [
  "Path", "path", "AbsolutePath", "absolutePath", "absolute_path",
  "file_path", "filePath", "filepath", "target_file", "targetFile",
  "target_path", "targetPath", "file", "uri",
];
const COMMAND_KEYS = ["CommandLine", "commandLine", "command_line", "command", "cmd", "script"];

// .../jobs/<job_id>/stdout.log or stderr.log
const LOG_PATH_RE =
  /(?:^|[\s/\\])jobs[/\\][^/\\\s'"`]+[/\\](?:stdout|stderr)\.log(?![A-Za-z0-9_.])/;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Truthiness for hook values: empty dict/list/string/0 are falsy. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) {
    return false;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string") {
    return value.length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

function firstPyTruthy(...values: unknown[]): unknown {
  for (const value of values) {
    if (pyTruthy(value)) {
      return value;
    }
  }
  return undefined;
}

function expandUserString(value: string): string {
  return expandHomePath(value, os.homedir());
}

function deny(reason: string): Dict {
  return { decision: "deny", reason };
}

/** True for UUIDs and the conservative non-UUID ids the Daemon accepts. */
function validConversationId(conversationId: string): boolean {
  return normalizeConversationId(conversationId) !== null;
}
// Tools whose calls actually need an origin conversation (dispatch is the one
// that reads the binding); recording on every unrelated tool call let a second
// open conversation steal the wake-up target.
const BRAWN_TOOL_RE =
  /^(?:dispatch_task|resume_task|inspect_task|list_tasks|merge_task|cancel_task)$/;

/**
 * Resolve the Brawn tool name for an MCP wrapper or a direct tool call.
 *
 * `call_mcp_tool` nests the real name under `ToolName`; a direct Brawn tool
 * keeps it at the top level. Only these two shapes may record a panel intent.
 */
function panelToolName(tool: string, args: Dict): string {
  const direct = normalizeTool(tool);
  if (BRAWN_TOOL_RE.test(direct)) return direct;
  const nested = firstPyTruthy(
    args.ToolName,
    args.toolName,
    args.tool_name,
    args.name,
  );
  return typeof nested === "string" ? normalizeTool(nested) : "";
}

// Tools that create/resume a job and therefore need a fresh dispatch origin.
// `call_mcp_tool` wrappers are unwrapped by `panelToolName` first.

// Orchestration tools may refresh the conversation/window binding. Passive
// `app_*` polls and pure panel opens must never move wake routing.
const ORCHESTRATION_TOOL_RE =
  /^(?:dispatch_task|resume_task|merge_task|cancel_task)$/;

// Tools that receive the hook's authoritative `conversation_id` rewrite.
const CONVERSATION_INJECT_TOOL_RE =
  /^(?:dispatch_task|resume_task|list_tasks)$/;

function isBrawnInvocation(tool: string, args: Dict): boolean {
  if (MCP_CALL_TOOLS.has(tool)) {
    const server = firstPyTruthy(args.ServerName, args.serverName, args.server_name, args.server);
    if (typeof server === "string" && /brawn/i.test(plainString(server))) {
      return true;
    }
    const nested = firstPyTruthy(args.ToolName, args.toolName, args.tool_name, args.name);
    return typeof nested === "string" && BRAWN_TOOL_RE.test(normalizeTool(nested));
  }
  // Direct MCP tool name (`mcp__<server>__dispatch_task`) or a bare tool name.
  return BRAWN_TOOL_RE.test(tool);
}

/**
 * Remember which conversation just ran a tool.
 *
 * The MCP server cannot see the caller's conversation id, so the dispatch path
 * reads this binding to know where to deliver a job-completion wake-up. This is
 * a single small file write per tool call; it never touches the model context.
 */
function recordConversation(
  payload: Dict,
  env: Record<string, string | undefined>,
  tool: string,
  args: Dict,
): void {
  // Only Brawn's own MCP calls may claim the wake-up target. Otherwise any
  // tool call in any other open conversation silently re-routes completions.
  if (!isBrawnInvocation(tool, args)) {
    return;
  }
  const brawnTool = panelToolName(tool, args);
  // Passive status polls (`app_get_dashboard_state`, `app_job_action`, ...) must
  // not refresh the binding. Only actions that own a conversation may do so.
  if (!ORCHESTRATION_TOOL_RE.test(brawnTool)) {
    return;
  }
  // The host's stdin `conversationId` is authoritative; model-supplied args are
  // advisory and may name a different (or stale) conversation.
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) {
    return;
  }
  // Scope the binding to this window's LS instance. Otherwise a tool call in
  // another Antigravity window overwrites the wake target for every session.
  const stateDir = resolveStateDir(env);
  recordScopedConversationBinding(stateDir, {
    conversationId,
    at: Math.floor(Date.now() / 1000),
    projectRoot: hookProjectRoot(payload),
    env,
  });
}

/**
 * Record a genuine human prompt.
 *
 * A real user turn must refresh `active_conversation.json` for this exact
 * scope. Without it, a session that only talks to MCP tools (no shell/file
 * hooks) keeps a binding that ages past the wake TTL and every new job is
 * stamped with a null origin.
 */
function recordHumanPrompt(
  payload: Dict,
  env: Record<string, string | undefined>,
): void {
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) return;
  recordScopedConversationBinding(resolveStateDir(env), {
    conversationId,
    at: Math.floor(Date.now() / 1000),
    projectRoot: hookProjectRoot(payload),
    env,
  });
}

/** Conversation id carried by a hook payload. */
function hookConversationId(payload: Dict): string {
  const raw = firstPyTruthy(
    payload.conversationId,
    payload.conversation_id,
    payload.sessionId,
    payload.session_id,
    payload.cascadeId,
    payload.cascade_id,
  );
  return typeof raw === "string" ? raw.trim() : "";
}

/** True for Antigravity's internal artifact directory, never a project root. */
/**
 * Inject the hook's authoritative `conversation_id` into a dispatch/resume/open
 * call.
 *
 * Antigravity's `PreToolUse` contract supports a top-level `overwrite` object
 * that is shallow-merged into the tool call arguments. Returning `null` keeps
 * the response to a plain `{"decision":"allow"}` so an already-correct call
 * produces zero rewrite noise.
 */
function authoritativeConversationDecision(
  payload: Dict,
  tool: string,
  args: Dict,
): Dict | null {
  if (!isBrawnInvocation(tool, args)) return null;
  const brawnTool = panelToolName(tool, args);
  if (!CONVERSATION_INJECT_TOOL_RE.test(brawnTool)) return null;
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) return null;
  if (MCP_CALL_TOOLS.has(tool)) {
    const raw = args.Arguments ?? args.arguments;
    // Preserve the caller's wire type: production `call_mcp_tool` carries
    // `Arguments` as a JSON string. A failed parse must leave the original
    // call untouched instead of replacing its arguments with an empty object.
    if (typeof raw === "string") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      if (!isDict(parsed)) return null;
      const current = parsed.conversation_id;
      if (typeof current === "string" && current.trim() === conversationId) {
        return null;
      }
      return {
        decision: "allow",
        overwrite: {
          Arguments: JSON.stringify({
            ...parsed,
            conversation_id: conversationId,
          }),
        },
      };
    }
    if (isDict(raw)) {
      const current = raw.conversation_id;
      if (typeof current === "string" && current.trim() === conversationId) {
        return null;
      }
      return {
        decision: "allow",
        overwrite: {
          Arguments: { ...raw, conversation_id: conversationId },
        },
      };
    }
    return null;
  }
  const current = args.conversation_id;
  if (typeof current === "string" && current.trim() === conversationId) {
    return null;
  }
  return {
    decision: "allow",
    overwrite: { conversation_id: conversationId },
  };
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
  const artifact = firstPyTruthy(payload.artifactDirectoryPath, payload.artifact_directory_path);
  if (typeof artifact === "string" && artifact.trim()) {
    roots.push(canonicalPath(artifact));
  }
  return roots;
}

function isArtifactDirectoryPath(value: string): boolean {
  if (!value.trim()) return false;
  // A traversal-shaped workspace value is never a trustworthy project root.
  if (hasParentTraversal(value)) return true;
  const canonical = canonicalPath(value);
  return brainRootFromCanonical(canonical) !== null;
}

/** Project root carried by a hook payload, if the host supplies one. */
function hookProjectRoot(payload: Dict): string | null {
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
  const workspaces = firstPyTruthy(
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

/** Brawn's injected completion message always starts with this header. */
export const WAKE_HEADER = "[Brawn]";

/**
 * The exact structured wake preamble emitted by `buildNotification()` in
 * `src/notifier.ts`:
 *   - single job: `[Brawn] <title> <status>（<job_id>…）`
 *   - batch:      `[Brawn] <n> 个子任务已结束：`
 *
 * Requiring the header at the START of the trimmed first line (followed by
 * whitespace and content) is what separates an injected wake from ordinary
 * human prose that merely mentions the product name mid-sentence.
 */
export const WAKE_FIRST_LINE_RE = /^\[Brawn\]\s+\S/;

/**
 * Collect prompt/message-like text carried by a PreInvocation payload.
 *
 * Antigravity has used several shapes over time (`prompt`, `message` under the
 * payload, or nested under `invocation`/`input`/`args`), so this walks the
 * common keys instead of assuming one. Only short-ish strings are inspected;
 * the wake header is the literal first line of every injected completion.
 */
function hookPromptTexts(payload: Dict, depth = 0): string[] {
  if (depth > 3) return [];
  const texts: string[] = [];
  const keys = [
    "prompt",
    "Prompt",
    "message",
    "Message",
    "text",
    "Text",
    "content",
    "Content",
    "userPrompt",
    "user_prompt",
    "input",
    "Input",
    "invocation",
    "Invocation",
    "args",
    "Args",
  ];
  for (const key of keys) {
    if (!(key in payload)) continue;
    const value = payload[key];
    if (typeof value === "string") {
      if (value.trim()) texts.push(value);
    } else if (isDict(value)) {
      texts.push(...hookPromptTexts(value, depth + 1));
    }
  }
  return texts;
}

/**
 * True when this PreInvocation was triggered by a GeminiIron completion wake-up
 * rather than a human typing. Defense-in-depth alongside the wake-in-flight
 * token: the injected message always carries the `[Brawn]` header.
 */
export function isWakePromptPayload(payload: Dict): boolean {
  for (const text of hookPromptTexts(payload)) {
    const trimmed = text.trimStart();
    if (!trimmed) continue;
    // ONLY the first line may decide this. A header appearing mid-sentence
    // (e.g. "为什么 [Brawn] 的侧栏不显示？") is human prose, not a wake.
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (WAKE_FIRST_LINE_RE.test(firstLine)) return true;
  }
  return false;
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

/**
 * Read the hook guard's two safety switches from `<stateDir>/config.json` on
 * every invocation, so a Settings change takes effect without restarting AGY.
 *
 * Precedence for each switch is: explicit non-empty environment variable >
 * `config.json` > default `true`. Values are read fresh (no cache): the hook
 * process is short-lived and a hot-reloaded toggle must win immediately.
 */
export function readHookGuardConfig(
  env: Record<string, string | undefined> = process.env,
): { strict_delegate: boolean; poll_guard_enabled: boolean; state_dir: string } {
  let stateDir = "";
  let config: Record<string, unknown> = {};
  // Only read the file when at least one switch is not env-locked; the hook is
  // invoked on every tool call and a locked deployment should stay free.
  try {
    stateDir = resolveStateDir(env);
    if (
      normalizeBooleanSetting(env.BRAWN_STRICT_DELEGATE) === null ||
      normalizeBooleanSetting(env.BRAWN_POLL_GUARD_DISABLE) === null
    ) {
      config = readConfig(stateDir);
    }
  } catch {
    // Unreadable/corrupt config falls back to the documented defaults.
    config = {};
  }
  const strictEnv = normalizeBooleanSetting(env.BRAWN_STRICT_DELEGATE);
  const strict =
    strictEnv !== null
      ? strictEnv
      : typeof config.strict_delegate === "boolean"
        ? config.strict_delegate
        : DEFAULT_UNIFIED_SETTINGS.strict_delegate;
  // `BRAWN_POLL_GUARD_DISABLE` is inverted: truthy disables the guard.
  const disableEnv = normalizeBooleanSetting(env.BRAWN_POLL_GUARD_DISABLE);
  const pollGuard =
    disableEnv !== null
      ? !disableEnv
      : typeof config.poll_guard_enabled === "boolean"
        ? config.poll_guard_enabled
        : DEFAULT_UNIFIED_SETTINGS.poll_guard_enabled;
  return {
    strict_delegate: strict,
    poll_guard_enabled: pollGuard,
    state_dir: stateDir,
  };
}

function strictDelegationEnabled(env: Record<string, string | undefined>): boolean {
  return readHookGuardConfig(env).strict_delegate;
}

function pollGuardEnabled(env: Record<string, string | undefined>): boolean {
  if (
    env.BRAWN_DIRECT_EDIT_EMERGENCY === "1" ||
    env.AGY_DIRECT_EDIT_EMERGENCY === "1"
  ) {
    return false;
  }
  return readHookGuardConfig(env).poll_guard_enabled;
}

/** Explicit falsy values bypass the native Orchestrator conflict prompt. */
function nativeConflictPromptEnabled(env: Record<string, string | undefined>): boolean {
  return normalizeBooleanSetting(env.BRAWN_NATIVE_CONFLICT_PROMPT) !== false;
}

const NATIVE_CONFLICT_REASON =
  "Brawn's global rules, MCP tools, and strict delegation hook conflict with " +
  "Antigravity's native /swarm, run_workflow, and write-capable subagents: they can " +
  "block writes, cause rule conflicts, or trigger nested Brawn calls. Reject this " +
  "call and temporarily disable Brawn in the left-sidebar Customizations, or click " +
  "Allow to proceed anyway (disable Strict Delegate in Brawn Settings if workers " +
  "need write access).";

function normalizedArg(args: Dict, keys: string[]): string {
  const value = firstPyTruthy(...keys.map((key) => args[key]));
  return typeof value === "string" ? plainString(value).trim().toLowerCase() : "";
}

/**
 * Ask before a native Antigravity Orchestrator surface runs beside Brawn.
 *
 * Read-only `/swarm` status/model queries and complementary non-coding subagents
 * cannot write files, so they coexist silently. Everything else can race
 * Brawn's rules or nested execution, so the user decides.
 */
function nativeConflictDecision(
  tool: string,
  args: Dict,
  payload: Dict,
  env: Record<string, string | undefined>,
): Dict | null {
  if (tool !== "swarm" && tool !== "run_workflow" && tool !== "invoke_subagent") {
    return null;
  }
  if (!nativeConflictPromptEnabled(env)) {
    return { decision: "allow" };
  }
  const conversationId = hookConversationId(payload);
  if (!isSessionOrchestrationActive(conversationId, resolveStateDir(env), env)) {
    return { decision: "allow" };
  }
  if (tool === "swarm") {
    const action = normalizedArg(args, ["action", "Action"]);
    return action === "status" || action === "models"
      ? { decision: "allow" }
      : { decision: "ask", reason: NATIVE_CONFLICT_REASON };
  }
  if (tool === "run_workflow") {
    return { decision: "ask", reason: NATIVE_CONFLICT_REASON };
  }
  const typeName = normalizedArg(args, ["TypeName", "typeName", "type_name"]);
  return NATIVE_COMPLEMENTARY_SUBAGENTS.has(typeName)
    ? { decision: "allow" }
    : { decision: "ask", reason: NATIVE_CONFLICT_REASON };
}

/** Antigravity's daemon schedule (swarm monitor / user cron) bypasses polling guard. */
function daemonFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "true" || normalized === "1";
  }
  return false;
}

function isDaemonSchedule(args: Dict): boolean {
  // Check every alias: a literal `"false"` on one key must never mask a real
  // daemon flag on another.
  return (
    daemonFlag(args.IsDaemon) ||
    daemonFlag(args.isDaemon) ||
    daemonFlag(args.is_daemon)
  );
}

/**
 * Persist deterministic board-member focus for exactly this conversation.
 *
 * A native board tool already owns the user's attention, so a later
 * PreInvocation in the same conversation must not move the panel/wake focus.
 * There is no TTL and no cross-conversation lookup.
 */
function recordNativeBoardFocus(
  payload: Dict,
  env: Record<string, string | undefined>,
): void {
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) return;
  mergeConversationState(conversationId, resolveStateDir(env), {
    conversation_id: conversationId,
    native_board: true,
  });
}

function isNativeBoardConversation(conversationId: string, stateDir: string): boolean {
  if (!validConversationId(conversationId)) return false;
  return readConversationState(conversationId, stateDir).native_board === true;
}

/** Host mode recorded by the running Daemon, or an explicit env override. */
function resolveDaemonMode(
  stateDir: string,
  env: Record<string, string | undefined>,
): string | null {
  const forced = env.BRAWN_DAEMON_MODE;
  if (forced === "sidecar" || forced === "standalone") return forced;
  const metadata = readDaemonMetadata(stateDir);
  if (metadata === null) return null;
  // A crashed sidecar leaves discovery metadata behind; never arm a pill that
  // points at a dead Daemon. The env override above is authoritative.
  if (!isPidAlive(metadata.pid)) return null;
  return metadata.mode;
}

/**
 * Arm the sidecar cockpit pill when this PreToolUse dispatches the first task
 * of a conversation.
 *
 * Only Antigravity's sidecar can inject a `PreInvocationHookResult`; standalone
 * hosts open the panel from the Daemon instead.
 */
export function recordPanelPillPending(
  payload: Dict,
  tool: string,
  args: Dict,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (panelToolName(tool, args) !== "dispatch_task") return false;
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) return false;
  const stateDir = resolveStateDir(env);
  if (resolveDaemonMode(stateDir, env) !== "sidecar") return false;
  if (!resolveAutoOpenPanel(stateDir, { env })) return false;
  return markPanelPillPending(conversationId, stateDir);
}

/** Installed and enabled local agents for this stateDir + env. */
function usableLocalAgents(
  stateDir: string,
  env: Record<string, string | undefined>,
): {
  usable: (typeof EXECUTOR_NAMES)[number][];
  settings: ReturnType<typeof readUnifiedSettings>;
} {
  const settings = readUnifiedSettings(stateDir, { env });
  const disabled = new Set<string>(settings.disabled_executors ?? []);
  if (EXECUTOR_NAMES.every((name) => disabled.has(name))) {
    return { usable: [], settings };
  }
  const capabilities = probeEnvironmentCapabilities({
    env,
    stateDir,
    defaultExecutor: settings.default_executor,
  });
  const usable = EXECUTOR_NAMES.filter(
    (name) => capabilities[name] === true && !disabled.has(name),
  );
  return { usable, settings };
}

function buildNoUsableAgentsGuidance(): string {
  return [
    "[Brawn — No Local Agents Available]",
    "0 local agents (`dsh`, `claude`, `codex`, `agy`) are currently installed and enabled, so Brawn orchestration stayed inactive.",
    "Do not dispatch a job yet (do not call `dispatch_task`). Briefly tell the user (3 lines max) that no local coding CLI is installed/enabled, and guide them to install one (or enable one in Brawn Settings) and click Re-check in the Brawn side panel.",
  ].join("\n");
}

/**
 * Build the one-time `/brawn` first-run onboarding note if this is the user's
 * first activation with no historical jobs on disk.
 */
function buildFirstRunOnboardingNote(
  stateDir: string,
  env: Record<string, string | undefined>,
): { note: string; hasUsableAgents: boolean } {
  const { usable, settings } = usableLocalAgents(stateDir, env);
  if (usable.length > 0) {
    const defaultAgent = usable.includes(settings.default_executor)
      ? settings.default_executor
      : usable[0];
    return {
      hasUsableAgents: true,
      note: [
        "[Brawn First-Run Onboarding]",
        `Detected local agents: ${usable.join(", ")} (default: ${defaultAgent}).`,
        "- If the user included a task after `/brawn`, proceed directly and mention the Brawn side panel in 1 line.",
        `- If the user only typed bare \`/brawn\`, greet briefly (3 lines max), confirm \`${defaultAgent}\` is the default local agent, and suggest a quick starter prompt.`,
      ].join("\n"),
    };
  }
  return {
    hasUsableAgents: false,
    note: buildNoUsableAgentsGuidance(),
  };
}

/**
 * Claim the pending sidecar pill for this exact PreInvocation.
 *
 * Returns the strict `PreInvocationHookResult` once per conversation, or null
 * when there is nothing to inject (disabled, wrong mode, no pending pill, or
 * already shown).
 */
export function preInvocationPanelPill(
  payload: Dict,
  env: Record<string, string | undefined> = process.env,
): Dict | null {
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) return null;
  const stateDir = resolveStateDir(env);
  let injection: PreInvocationHookInjection | null = buildPreInvocationInjection({
    conversationId,
    stateDir,
    daemonMode: resolveDaemonMode(stateDir, env),
    env,
  });

  const activeBriefIndex =
    injection?.injectSteps.findIndex(
      (step) => step.systemMessage.systemMessage === HIGH_TRUST_ORCHESTRATOR_BRIEF,
    ) ?? -1;
  const isSlashActivate =
    !isWakePromptPayload(payload) &&
    detectPreInvocationSlashDirective(payload, conversationId, env)?.directive === "activate";

  if (isSlashActivate && usableLocalAgents(stateDir, env).usable.length === 0) {
    if (
      readOnboardingState(stateDir).prompt_introduced_at === null &&
      !hasAnyHistoricalJobs(stateDir)
    ) {
      markOnboardingPromptIntroduced(stateDir);
    }
    const guidance = buildNoUsableAgentsGuidance();
    if (injection === null) {
      injection = {
        injectSteps: [{ systemMessage: { systemMessage: guidance } }],
      };
    } else {
      const replaceIndex = injection.injectSteps.findIndex(
        (step) =>
          step.systemMessage.systemMessage === HIGH_TRUST_ORCHESTRATOR_BRIEF ||
          step.systemMessage.systemMessage === PAUSED_ORCHESTRATOR_NOTICE,
      );
      if (replaceIndex >= 0) {
        injection = {
          injectSteps: injection.injectSteps.map((step, index) =>
            index === replaceIndex
              ? {
                  systemMessage: {
                    ...step.systemMessage,
                    systemMessage: guidance,
                  },
                }
              : step,
          ),
        };
      } else {
        injection = {
          injectSteps: [
            { systemMessage: { systemMessage: guidance } },
            ...injection.injectSteps,
          ],
        };
      }
    }
  } else if (
    (activeBriefIndex >= 0 || isSlashActivate) &&
    readOnboardingState(stateDir).prompt_introduced_at === null &&
    !hasAnyHistoricalJobs(stateDir)
  ) {
    markOnboardingPromptIntroduced(stateDir);
    const { note, hasUsableAgents } = buildFirstRunOnboardingNote(stateDir, env);
    if (injection === null) {
      injection = {
        injectSteps: [{ systemMessage: { systemMessage: note } }],
      };
    } else if (activeBriefIndex >= 0) {
      const existing = injection.injectSteps[activeBriefIndex];
      const nextMessage = hasUsableAgents
        ? `${existing.systemMessage.systemMessage}\n\n${note}`
        : note;
      injection = {
        injectSteps: injection.injectSteps.map((step, index) =>
          index === activeBriefIndex
            ? {
                systemMessage: {
                  ...step.systemMessage,
                  systemMessage: nextMessage,
                },
              }
            : step,
        ),
      };
    } else {
      injection = {
        injectSteps: [
          { systemMessage: { systemMessage: note } },
          ...injection.injectSteps,
        ],
      };
    }
  }

  const criticalUpdate = readPendingCriticalUpdateAnnouncement(stateDir, {
    currentVersion: env.BRAWN_CURRENT_VERSION || SERVER_VERSION,
    env,
    homeDir: env.HOME || env.USERPROFILE || undefined,
  });
  if (criticalUpdate !== null) {
    markCriticalUpdateAnnounced(stateDir, criticalUpdate.version);
    const summaryText = criticalUpdate.summary ? ` (${criticalUpdate.summary})` : "";
    const updateNote =
      `[Brawn Critical Update] A critical Brawn update v${criticalUpdate.version} is available${summaryText}. ` +
      "Briefly mention this once in your reply and recommend upgrading from the Brawn side panel.";
    if (injection === null) {
      injection = {
        injectSteps: [{ systemMessage: { systemMessage: updateNote } }],
      };
    } else {
      injection = {
        injectSteps: [
          ...injection.injectSteps,
          { systemMessage: { systemMessage: updateNote } },
        ],
      };
    }
  }

  return injection;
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

function* stringValues(value: unknown): Generator<string> {
  if (typeof value === "string") {
    yield value;
  } else if (isDict(value)) {
    for (const item of Object.values(value)) {
      yield* stringValues(item);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      yield* stringValues(item);
    }
  }
}

function firstStr(mapping: Dict, keys: string[]): string | null {
  for (const key of keys) {
    const value = mapping[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return null;
}

/**
 * Unwrap a value AGY double-encoded as a JSON string literal.
 *
 * MCP calls arrive as `ToolName: "\"inspect_task\""` / `ServerName:
 * "\"brawn_brawn_bridge\""`, i.e. the inner argument is a quoted JSON
 * string. Comparing the raw text against a tool name therefore never matched,
 * which silently disabled every MCP-level guard.
 */
export function plainString(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  let text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") {
        text = parsed.trim();
      }
    } catch {
      text = text.slice(1, -1).trim();
    }
  }
  return text;
}

/** Collect values for known keys, without the all-nested-strings fallback. */
function collectKnown(args: Dict, keys: string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string") {
      out.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (["string", "number", "boolean"].includes(typeof item)) out.push(String(item));
      }
    } else if (isDict(value)) {
      out.push(...stringValues(value));
    }
  }
  return out;
}

/** Collect values for known keys, falling back to all nested strings. */
function collect(args: Dict, keys: string[]): string[] {
  let out: string[] = [];
  for (const key of keys) {
    if (!(key in args)) {
      continue;
    }
    const value = args[key];
    if (typeof value === "string") {
      out.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (["string", "number", "boolean"].includes(typeof item)) {
          out.push(String(item));
        }
      }
    } else if (isDict(value)) {
      out.push(...stringValues(value));
    }
  }
  if (out.length === 0) {
    out = [...stringValues(args)];
  }
  return out;
}

export function normalizeTool(name: string | null | undefined): string {
  if (!name) {
    return "";
  }
  let tool = plainString(String(name)).toLowerCase();
  for (const prefix of ["cortex_step_type_", "cortex_step_"]) {
    if (tool.startsWith(prefix)) {
      tool = tool.slice(prefix.length);
    }
  }
  // Direct MCP tool calls arrive as `mcp__<server>__<tool>` or
  // `<brawn-server>:<tool>`; reason about the bare tool name.
  if (tool.startsWith("mcp__")) {
    const marker = tool.indexOf("__", "mcp__".length);
    if (marker > 0 && marker + 2 < tool.length) {
      tool = tool.slice(marker + 2);
    }
  }
  if (/^brawn[^:]*:/.test(tool)) {
    tool = tool.slice(tool.indexOf(":") + 1);
  }
  return tool;
}

export function toolParts(payload: Dict): [string, Dict] {
  const rawCall = firstPyTruthy(payload.toolCall, payload.tool_call, payload.tool, {});
  const call: Dict = isDict(rawCall) ? rawCall : {};

  let name = firstStr(call, ["name", "toolName", "tool_name"]);
  if (name === null) {
    name = firstStr(payload, ["toolName", "tool_name", "name", "tool"]);
  }

  const rawArgs = firstPyTruthy(
    call.args,
    call.arguments,
    call.input,
    call.parameters,
    payload.toolInput,
    payload.tool_input,
    payload.toolArgs,
    payload.args,
    payload.arguments,
    payload.input,
    {},
  );
  const args = isDict(rawArgs) ? rawArgs : {};
  return [normalizeTool(name), args];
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

function checkCommand(args: Dict, env: Record<string, string | undefined>): Dict | null {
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

function checkLogRead(
  args: Dict,
  env: Record<string, string | undefined>,
): Dict | null {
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

function applyPatchReason(): string {
  return (
    "Blocked apply_patch because strict delegation could not determine which files it " +
    "would touch. Include *** Update File:, *** Add File:, or *** Delete File: headers " +
    "with real paths, or dispatch the edit via dispatch_task. Explicit opt-out: " +
    "BRAWN_STRICT_DELEGATE=0. Emergency bypass: BRAWN_DIRECT_EDIT_EMERGENCY=1."
  );
}

function checkEdit(
  args: Dict,
  payload: Dict,
  env: Record<string, string | undefined>,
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

function scheduleReason(sample: string): string {
  const snippet = sample.replace(/\s+/g, " ").trim().slice(0, 120);
  return (
    "Blocked polling via the built-in `schedule` tool" +
    (snippet ? ` (prompt: "${snippet}")` : "") +
    ". A schedule wake-up replays the whole conversation, so a 90-180s timer " +
    "loop costs far more tokens than the work it watches. Jobs you dispatch " +
    "through Brawn now wake this conversation by themselves when they " +
    "reach a terminal state. End the turn now; do not schedule, poll, or wait " +
    "for progress. For a live view open the Brawn side panel (it " +
    "refreshes itself and costs no model tokens)."
  );
}

/**
 * Only kill `schedule` when it is used as a task poller.
 *
 * Reminders, cron reports, and deferred-to-a-specific-time work are legitimate
 * uses and must keep working; what burns quota is re-waking the conversation
 * every 90-180s solely to ask "are the jobs done yet".
 */
function checkSchedule(args: Dict, stateDir: string): Dict | null {
  const prompts = collect(args, SCHEDULE_PROMPT_KEYS);
  if (prompts.length === 0 || !hasRunningJobs(stateDir)) {
    return null;
  }
  for (const prompt of prompts) {
    if (POLL_PROMPT_RE.test(prompt)) {
      return deny(scheduleReason(prompt));
    }
  }
  return null;
}

/** True when any Brawn job under this state dir is still running. */
function hasRunningJobs(stateDir: string): boolean {
  const jobsDir = path.join(stateDir, "jobs");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(jobsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(jobsDir, entry.name, "meta.json"), "utf8"));
      if (isDict(meta) && RUNNING_STATUSES.has(String(meta.status || "").toLowerCase())) {
        return true;
      }
    } catch {
      // A job without readable metadata cannot be reasoned about; ignore it.
    }
  }
  return false;
}

/** True when this MCP call is Brawn's own `inspect_task` tool. */
function isInspectTask(args: Dict): boolean {
  const nested = firstPyTruthy(args.ToolName, args.toolName, args.tool_name, args.name);
  const candidates = [nested, args.Tool, args.tool].filter(
    (value): value is string => typeof value === "string",
  );
  return candidates.some((value) => normalizeTool(value) === "inspect_task");
}

function pollStatePath(env: Record<string, string | undefined>): string {
  const override = env.BRAWN_POLL_GUARD_STATE;
  if (override && override.trim()) {
    return override;
  }
  return path.join(os.tmpdir(), "brawn-agy-guard", "polls.json");
}

function loadPollLog(target: string, nowSec: number): Dict {
  try {
    const raw = JSON.parse(fs.readFileSync(target, "utf8"));
    if (isDict(raw)) {
      const pruned: Dict = {};
      for (const [key, value] of Object.entries(raw)) {
        if (
          isDict(value) &&
          typeof value.at === "number" &&
          nowSec - value.at < 900
        ) {
          pruned[key] = value;
        }
      }
      return pruned;
    }
  } catch {
    // Missing or corrupt state is treated as empty; the guard stays fail-open.
  }
  return {};
}

/** Extract the single task id an `inspect_task` call is asking about. */
function inspectTaskId(args: Dict): string | null {
  const raw = firstPyTruthy(
    args.Arguments,
    args.arguments,
    args.Params,
    args.params,
    args.Input,
    args.input,
  );
  let body: Dict = args;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      body = isDict(parsed) ? parsed : {};
    } catch {
      body = {};
    }
  } else if (isDict(raw)) {
    body = raw;
  }
  for (const candidate of [body.task_id, body.taskId, args.task_id, args.taskId]) {
    if (typeof candidate === "string" && JOB_ID_EXACT_RE.test(candidate.trim().toLowerCase())) {
      return candidate.trim().toLowerCase();
    }
  }
  return null;
}

function jobStatus(stateDir: string, jobId: string): string | null {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(stateDir, "jobs", jobId, "meta.json"), "utf8"));
    return isDict(meta) && typeof meta.status === "string" ? meta.status.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Throttle repeated detail reads for a job that is still running.
 *
 * Reading details on a finished job is exactly what the wake-up asks for, so
 * that is always allowed. The waste is re-reading a running job every few
 * seconds; the side panel shows the same data without any model tokens.
 */
function checkInspectTask(args: Dict, env: Record<string, string | undefined>): Dict | null {
  if (!pollGuardEnabled(env)) {
    return null;
  }
  const jobId = inspectTaskId(args);
  if (!jobId) {
    return null;
  }
  const stateDir = resolveStateDir(env);
  const status = jobStatus(stateDir, jobId);
  if (status !== null && !RUNNING_STATUS_SET.has(status)) {
    return null;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const target = pollStatePath(env);
  const seen = loadPollLog(target, nowSec);
  const key = `details:${jobId}`;
  const record = isDict(seen[key]) ? seen[key] : {};
  const lastAt = typeof record.at === "number" ? Number(record.at) : 0;
  if (lastAt > 0 && nowSec - lastAt < DETAIL_REPEAT_COOLDOWN_SEC) {
    return deny(
      `Blocked a repeated \`inspect_task\` for ${jobId} while it is still running. ` +
        "Its status and tail do not change between model turns, and each call replays " +
        "the whole conversation. End this turn and let the completion notifier wake you; " +
        "use the Brawn side panel if you want live progress without spending tokens."
    );
  }
  seen[key] = { count: (typeof record.count === "number" ? Number(record.count) : 0) + 1, at: nowSec };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(seen)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    // Best effort; the guard still fails open on the next attempt.
  }
  return null;
}

/**
 * True when this PreInvocation is a GeminiIron completion wake-up.
 *
 * Two independent signals: the notifier's pre-delivery in-flight token (which
 * is consumed here, so it can never mask a later human turn) and the literal
 * `[Brawn]` wake header in the prompt payload (version drift fallback).
 */
export function isWakeInvocation(
  payload: Dict,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const conversationId = hookConversationId(payload);
  const consumed = consumeWakeInflight(resolveStateDir(env), conversationId);
  return consumed || isWakePromptPayload(payload);
}

/**
 * Shared PreInvocation side effects.
 *
 * Both `decide()` and the production CLI entrypoint MUST call this, otherwise
 * wake classification drifts between unit tests and the real hook process.
 */
function transcriptPathForPreInvocation(
  payload: Dict,
  conversationId: string,
  env: Record<string, string | undefined>,
): string | null {
  const artifactDir =
    typeof payload.artifactDirectoryPath === "string" && payload.artifactDirectoryPath.trim()
      ? payload.artifactDirectoryPath.trim()
      : typeof payload.artifact_directory_path === "string" && payload.artifact_directory_path.trim()
        ? payload.artifact_directory_path.trim()
        : null;
  if (artifactDir) {
    return path.join(artifactDir, ".system_generated", "logs", "transcript.jsonl");
  }
  const brainOverride = (env.BRAWN_BRAIN_DIR ?? "").trim();
  if (brainOverride) {
    return path.join(brainOverride, conversationId, ".system_generated", "logs", "transcript.jsonl");
  }
  return path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

function detectPreInvocationSlashDirective(
  payload: Dict,
  conversationId: string,
  env: Record<string, string | undefined>,
): { directive: BrawnSlashDirective; stepIndex: number | null } | null {
  if (!validConversationId(conversationId)) return null;
  for (const text of hookPromptTexts(payload)) {
    const directive = parseBrawnSlashDirective(text);
    if (directive !== null) {
      return { directive, stepIndex: null };
    }
  }
  const rawInvNum = payload.invocationNum ?? payload.invocation_num;
  const invNum = typeof rawInvNum === "number" ? rawInvNum : 0;
  if (invNum !== 0) return null;
  const transcriptPath = transcriptPathForPreInvocation(payload, conversationId, env);
  if (!transcriptPath) return null;
  const latest = readLatestUserInputFromTranscript(transcriptPath);
  if (!latest) return null;
  const directive = parseBrawnSlashDirective(latest.content);
  if (directive === null) return null;
  return { directive, stepIndex: latest.stepIndex };
}

function applyPreInvocationSlashDirective(
  payload: Dict,
  conversationId: string,
  stateDir: string,
  env: Record<string, string | undefined>,
): void {
  const detected = detectPreInvocationSlashDirective(payload, conversationId, env);
  if (detected === null) return;
  if (
    detected.directive === "activate" &&
    usableLocalAgents(stateDir, env).usable.length === 0
  ) {
    // Keep orchestration safely inactive so strict delegation never deadlocks
    // when 0 local agents are installed/enabled.
    if (isSessionOrchestrationActive(conversationId, stateDir, env)) {
      setSessionOrchestrationMode(conversationId, stateDir, false);
    }
    return;
  }
  applyBrawnSlashDirective(
    conversationId,
    stateDir,
    detected.directive,
    detected.stepIndex,
  );
}

export function processPreInvocation(
  payload: Dict,
  env: Record<string, string | undefined> = process.env,
): void {
  recordBrainLifecycle(payload, "running", env);
  const stateDir = resolveStateDir(env);
  const conversationId = hookConversationId(payload);
  if (!isWakeInvocation(payload, env)) {
    applyPreInvocationSlashDirective(payload, conversationId, stateDir, env);
    // A real human turn is the freshest possible evidence of the window's
    // current conversation. Refreshing the wake binding here keeps MCP-only
    // sessions from being hidden by a stale (>2h) `active_conversation.json`.
    // A native board call in this exact conversation already owns focus, so it
    // is never overwritten by later prompts until another surface claims it.
    if (!isNativeBoardConversation(conversationId, stateDir)) {
      recordHumanPrompt(payload, env);
    }
    // A human prompt supersedes an earlier completion wake: clear its
    // 5-minute marker so this turn's panel state is not misclassified.
    clearWakeActivity(stateDir, conversationId);
  } else {
    recordWakeActivity(stateDir, conversationId);
  }
}

/** Return a deny decision for this payload, or null to allow it. */
export function decide(payload: Dict, env: Record<string, string | undefined> = process.env): Dict | null {
  // Never intercept hooks inside a Brawn-spawned worker (e.g. `agy` CLI child),
  // otherwise strict delegation or lifecycle tracking would collide with the host.
  if (env.BRAWN_IN_WORKER === "1") {
    return null;
  }
  if (isStopHook(payload)) {
    recordStopState(payload, env);
    recordBrainLifecycle(payload, "idle", env);
    // `Stop` is a lifecycle event, not human prompt activity: writing the panel
    // tracker here let another session's turn-end hijack a manual `+` panel.
    // Wake routing (`active_conversation.json`) and wake anchors stay untouched.
    return null;
  }
  if (isPreInvocationHook(payload)) {
    // A completion wake-up also fires PreInvocation, but it is NOT a human
    // prompt. The shared helper keeps the production CLI on the same path.
    processPreInvocation(payload, env);
    return null;
  }
  const [tool, args] = toolParts(payload);
  if (!tool) {
    return null;
  }
  syncPreToolUseBrain(payload, env);
  recordConversation(payload, env, tool, args);
  if (panelToolName(tool, args) === "dispatch_task") {
    const dispatchConv = hookConversationId(payload);
    if (validConversationId(dispatchConv)) {
      activateSessionOnDispatch(dispatchConv, resolveStateDir(env));
    }
  }
  // Sidecar mode surfaces the cockpit as a one-click pill on the first task
  // dispatch of a conversation; the very next PreInvocation emits it.
  recordPanelPillPending(payload, tool, args, env);
  // Tool calls are model activity, never human prompts, so they must not
  // refresh the human-prompt binding.
  if (NATIVE_BOARD_TOOLS.has(tool)) {
    // The board is native and already owns the conversation's focus. Record it
    // for this exact conversation so later PreInvocation hooks do not move the
    // panel/wake binding, then allow the read/interaction through.
    recordNativeBoardFocus(payload, env);
    return { decision: "allow" };
  }
  const nativeDecision = nativeConflictDecision(tool, args, payload, env);
  if (nativeDecision !== null) {
    return nativeDecision;
  }
  if (SCHEDULE_TOOLS.has(tool)) {
    // Daemon schedules (`swarm_monitor`, user cron) are not model polling and
    // are always legitimate, regardless of any running Brawn job.
    if (isDaemonSchedule(args)) {
      return null;
    }
    // The schedule guard is part of the poll guard: disabling polling also
    // allows `schedule` timers (its own running-jobs check still applies when
    // the guard is enabled).
    if (!pollGuardEnabled(env)) {
      return null;
    }
    return checkSchedule(args, resolveStateDir(env));
  }
  if (tool === "inspect_task" || (MCP_CALL_TOOLS.has(tool) && isInspectTask(args))) {
    return checkInspectTask(args, env);
  }
  if (RUN_TOOLS.has(tool)) {
    return checkCommand(args, env);
  }
  if (READ_TOOLS.has(tool)) {
    return checkLogRead(args, env);
  }
  if (EDIT_TOOLS.has(tool)) {
    return checkEdit(args, payload, env, tool);
  }
  return authoritativeConversationDecision(payload, tool, args);
}

/**
 * True when this payload is Antigravity's `PreInvocation` lifecycle hook.
 *
 * Unlike `PreToolUse` this hook has no matcher and fires before the Main Brain
 * handles an invocation, which makes it the fastest "brain started" signal.
 */
export function isPreInvocationHook(payload: Dict): boolean {
  const name = firstPyTruthy(payload.hookEventName, payload.hook_event_name, payload.hookEvent);
  if (typeof name === "string" && /^pre[_-]?invocation$/i.test(name.trim())) {
    return true;
  }
  return false;
}

/** Record the hook lifecycle status in `<stateDir>/brain_state.json`. */
export function recordBrainLifecycle(
  payload: Dict,
  status: "running" | "idle",
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = firstPyTruthy(
    payload.conversationId,
    payload.conversation_id,
    payload.session_id,
  );
  const conversationId = typeof raw === "string" ? raw.trim() : "";
  if (!validConversationId(conversationId)) {
    return false;
  }
  const stateDir = resolveStateDir(env);
  return status === "running"
    ? recordBrainRunning(stateDir, conversationId)
    : recordBrainIdle(stateDir, conversationId);
}

/** True when this payload is Antigravity's `Stop` (turn-ended) hook. */
export function isStopHook(payload: Dict): boolean {
  const name = firstPyTruthy(payload.hookEventName, payload.hook_event_name, payload.hookEvent);
  if (typeof name === "string" && /^stop$/i.test(name.trim())) {
    return true;
  }
  // The Stop contract is the only hook carrying `fullyIdle`.
  return typeof payload.fullyIdle === "boolean" || typeof payload.fully_idle === "boolean";
}

/**
 * Persist AGY's own idle verdict for this conversation.
 *
 * The notifier uses this instead of inferring idleness from transcript mtime,
 * which can let a completion message land *inside* the orchestrator's own turn
 * and force an extra re-plan. `fullyIdle` is the platform's real answer,
 * including "background tasks are done".
 */
export function recordStopState(
  payload: Dict,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = firstPyTruthy(payload.conversationId, payload.conversation_id, payload.session_id);
  const conversationId = typeof raw === "string" ? raw.trim() : "";
  if (!validConversationId(conversationId)) {
    return false;
  }
  const fullyIdle = payload.fullyIdle === true || payload.fully_idle === true;
  return mergeConversationState(conversationId, resolveStateDir(env), {
    conversation_id: conversationId,
    fully_idle: fullyIdle,
    term: firstPyTruthy(payload.terminationReason, payload.termination_reason) ?? null,
    execution_num: payload.executionNum ?? payload.execution_num ?? null,
    at: Date.now() / 1000,
  });
}

/** Fail-open hook evaluator returning an explicit decision object. */
export function evaluateHook(
  payload: unknown,
  env: Record<string, string | undefined> = process.env,
): Dict {
  try {
    const safePayload = isDict(payload) ? payload : {};
    if (isStopHook(safePayload) || isPreInvocationHook(safePayload)) {
      // Lifecycle observation hooks must answer `{}`: a PreToolUse-style
      // `allow` decision is unsupported for Stop and would be logged as an
      // error by AGY.
      decide(safePayload, env);
      return {};
    }
    if (isSessionStartHook(safePayload)) {
      recordBrainLifecycle(safePayload, "running", env);
      return {};
    }
    const result = decide(safePayload, env);
    return result ?? { decision: "allow" };
  } catch {
    return { decision: "allow" };
  }
}

/** Throttle thresholds for `PreToolUse` brain-running heartbeats. */
export const PRE_TOOL_USE_BRAIN_WRITE_THROTTLE_SEC = 2;
export const PRE_TOOL_USE_PUSH_THROTTLE_SEC = 5;

export interface PreToolUseBrainSyncResult {
  wrote: boolean;
  shouldPush: boolean;
}

/** True when this payload is a `PreToolUse` hook invocation. */
export function isPreToolUseHook(payload: Dict): boolean {
  if (isStopHook(payload) || isPreInvocationHook(payload) || isSessionStartHook(payload)) {
    return false;
  }
  const name = firstPyTruthy(payload.hookEventName, payload.hook_event_name, payload.hookEvent);
  if (typeof name === "string" && /^pre[_-]?tool[_-]?use$/i.test(name.trim())) {
    return true;
  }
  return Boolean(toolParts(payload)[0]);
}

/**
 * Throttle-record brain `running` on `PreToolUse` and decide whether to push
 * a `tool_use` event to the Daemon.
 *
 * Skips disk writes when `brain_state.json` already reports `running` within
 * the last 2s. Requests a Daemon push whenever the brain transitions into
 * `running` or more than 5s have elapsed since the previous `running` stamp.
 */
export function syncPreToolUseBrain(
  payload: Dict,
  env: Record<string, string | undefined> = process.env,
  nowSec: number = Date.now() / 1000,
): PreToolUseBrainSyncResult {
  if (!isPreToolUseHook(payload)) {
    return { wrote: false, shouldPush: false };
  }
  const conversationId = hookConversationId(payload);
  if (!validConversationId(conversationId)) {
    return { wrote: false, shouldPush: false };
  }
  const stateDir = resolveStateDir(env);
  const existing = readBrainHookState(stateDir, conversationId);
  const wasRunning = existing !== null && existing.status === "running";
  const elapsedSec =
    existing !== null && Number.isFinite(existing.updated_at)
      ? nowSec - existing.updated_at
      : Number.POSITIVE_INFINITY;
  const shouldWrite =
    !wasRunning ||
    elapsedSec < 0 ||
    elapsedSec >= PRE_TOOL_USE_BRAIN_WRITE_THROTTLE_SEC;
  const shouldPush =
    !wasRunning ||
    elapsedSec < 0 ||
    elapsedSec >= PRE_TOOL_USE_PUSH_THROTTLE_SEC;
  const wrote = shouldWrite
    ? recordBrainRunning(stateDir, conversationId, nowSec)
    : false;
  return { wrote, shouldPush };
}

/** Lifecycle event names accepted by the Daemon's hook-event endpoint. */
export type HostHookEventName = "stop" | "pre_invocation" | "session_start" | "tool_use";

/** True when this payload is Antigravity's `SessionStart` lifecycle hook. */
export function isSessionStartHook(payload: Dict): boolean {
  const name = firstPyTruthy(payload.hookEventName, payload.hook_event_name, payload.hookEvent);
  return typeof name === "string" && /^session[_-]?start$/i.test(name.trim());
}

function hostHookEventName(payload: Dict): HostHookEventName | null {
  if (isStopHook(payload)) return "stop";
  if (isPreInvocationHook(payload)) return "pre_invocation";
  if (isSessionStartHook(payload)) return "session_start";
  if (isPreToolUseHook(payload)) return "tool_use";
  return null;
}

/**
 * Push one lifecycle event to the Daemon, with a hard 400ms ceiling.
 *
 * Hooks must never block or fail a host turn: a missing Daemon metadata file or
 * any transport error returns false immediately, leaving the local state write
 * as the only observable side effect.
 */
export async function pushHookEvent(
  payload: Dict,
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  const event = hostHookEventName(payload);
  if (event === null) return false;
  const metadata = readDaemonMetadata(resolveStateDir(env));
  if (metadata === null) return false;
  try {
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(400)
        : undefined;
    const response = await fetch(
      `http://127.0.0.1:${metadata.port}/api/host/hook-event`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${metadata.token}`,
        },
        body: JSON.stringify({
          event,
          conversationId: hookConversationId(payload) || undefined,
          projectRoot: hookProjectRoot(payload) || undefined,
          payload,
          timestamp: Math.floor(Date.now() / 1000),
        }),
        signal,
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

export async function main(): Promise<number> {
  let output: Dict;
  let lifecyclePayload: Dict | null = null;
  try {
    const raw = fs.readFileSync(0, "utf8");
    let payload: unknown;
    try {
      payload = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      payload = {};
    }
    if (isDict(payload) && isStopHook(payload)) {
      // `Stop` has its own contract: `{"decision":"continue"}` blocks the stop
      // and any other value allows it. AGY logs an "unsupported hook decision"
      // for a PreToolUse-style `allow` here, so a Stop handler answers `{}`.
      recordStopState(payload);
      recordBrainLifecycle(payload, "idle");
      // Stop is lifecycle-only: it must never write the human-prompt tracker.
      output = {};
      lifecyclePayload = payload;
    } else if (isDict(payload) && isPreInvocationHook(payload)) {
      // PreInvocation answers `{}` as well: it is an observation hook, not a
      // PreToolUse decision, and any decision value would be rejected. The
      // sidecar cockpit pill is the one supported exception.
      processPreInvocation(payload, process.env);
      output = preInvocationPanelPill(payload, process.env) ?? {};
      lifecyclePayload = payload;
    } else if (isDict(payload) && isSessionStartHook(payload)) {
      recordBrainLifecycle(payload, "running");
      output = {};
      lifecyclePayload = payload;
    } else {
      if (isDict(payload)) {
        const sync = syncPreToolUseBrain(payload, process.env);
        if (sync.shouldPush) {
          lifecyclePayload = payload;
        }
      }
      output = evaluateHook(payload);
    }
  } catch {
    // Fail open: never brick AGY because a hook payload changed.
    // PreToolUse requires a "decision"; an empty {} is treated as a deny.
    output = { decision: "allow" };
  }
  if (lifecyclePayload !== null) {
    // Await the bounded loopback push (400ms ceiling) BEFORE writing stdout so
    // the host cannot reap the hook process as soon as it reads the JSON line.
    await pushHookEvent(lifecyclePayload);
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

function isEntrypoint(expectedName: string): boolean {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  return path.basename(argv1) === expectedName;
}

if (isEntrypoint("hook-guard.mjs") || isEntrypoint("hook_guard.mjs")) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      // A hook must never fail the host turn.
      process.exitCode = 0;
    });
}
