// PreToolUse hard guard for the GeminIron anti-context-bloat policy.
//
// Reads an Antigravity hook payload from stdin and emits one JSON decision on
// stdout, always exiting 0. The guard fails open so a malformed payload never
// bricks the agent.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { expandHomePath } from "../shared/utils";
import { CONVERSATION_UUID_RE } from "../shared/conversation_id";
import { conversationIdlePath, resolveStateDir } from "../shared/constants";
import {
  recordDispatchOrigin,
  recordScopedConversationBinding,
  resolveBindingScope,
} from "../wake/conversation_binding";
import { pidAlive } from "../wake/ls_hub";
import {
  DEFAULT_UNIFIED_SETTINGS,
  normalizeBooleanSetting,
  readConfig,
} from "../shared/settings";
import { recordBrainIdle, recordBrainRunning } from "../cockpit/brain_state";
import {
  clearWakeActivity,
  consumeWakeInflight,
  recordPanelActiveSession,
  recordPanelOpenIntent,
  recordWakeActivity,
} from "../shared/panel_session";

type Dict = Record<string, any>;

export const CODE_EXTENSIONS = new Set([
  ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".scss",
  ".html", ".vue", ".svelte", ".go", ".rs", ".java", ".kt", ".swift",
  ".c", ".cpp", ".h", ".sh", ".sql", ".json", ".yaml", ".yml", ".toml",
]);

export const READ_TOOLS = new Set(["read_file", "view_file", "readfile", "viewfile", "read", "view"]);
export const EDIT_TOOLS = new Set([
  "edit_file", "write_file", "write_to_file", "editfile", "writefile",
  "writetofile",
  "apply_patch", "replace_file_content", "multi_replace_file_content",
]);
export const RUN_TOOLS = new Set([
  "run_command", "runcommand", "run_shell_command", "bash", "shell",
  "execute_command",
]);
export const SCHEDULE_TOOLS = new Set(["schedule"]);
export const MCP_CALL_TOOLS = new Set([
  "call_mcp_tool", "callmcptool", "call_mcp", "mcp_call", "mcp_tool_call",
  "usemcptool",
]);
const RUNNING_STATUS_SET = new Set(["running", "queued", "pending", "starting", "in_progress"]);

// A schedule wake-up replays the whole conversation. AGY used it as a 90-180s
// poll timer, which dominated quota usage, so polling-intent prompts are
// rejected while jobs are running; genuine reminders still pass.
const POLL_PROMPT_RE =
  /wait_or_poll|wait-or-poll|get_task_details|dashboard_state|app_job_action|\b(?:dsh|claude|codex|gemini|job)-\d{6}-[0-9a-f]{4,}\b|\bpoll(?:ing)?\b|\b(?:check|checking|watch|watch(?:ing)?|monitor|monitoring)\b[^.\n]{0,80}\b(?:job|jobs|batch|batches|worktree|worktrees)\b|\bonce\s+(?:it\s+)?(?:is\s+)?(?:completed|finished|done)\b/i;
const SCHEDULE_PROMPT_KEYS = ["Prompt", "prompt", "Message", "message", "Text", "text"];
const JOB_ID_RE = /\b(?:dsh|claude|codex|gemini|job)-\d{6}-[0-9a-f]{4,}\b/g;
// Stateless variant: a /g regex used with `.test()` leaks `lastIndex` between
// calls, which would make validation depend on call order.
const JOB_ID_EXACT_RE = /^(?:dsh|claude|codex|gemini|job)-\d{6}-[0-9a-f]{4,}$/;
const RUNNING_STATUSES = new Set(["running", "queued", "pending", "starting", "in_progress"]);

// At most one wait_or_poll per job set per window; a second call is a loop.
// This is a circuit breaker for the burning case only (a model stuck in a
// poll loop); a single legitimate wait still passes.
const POLL_WINDOW_SEC = 900;
const MAX_POLLS_PER_SIGNATURE = 1;
// `get_task_details` is legitimate once per finished job, but a tight loop on a
// still-running job just replays the conversation. Allow the first check, then
// require a cooldown while that job is still running.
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
const BRAIN_RE = /\/\.gemini\/antigravity[^/]*\/brain\//;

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

const CONVERSATION_ID_RE = CONVERSATION_UUID_RE;
// Tools whose calls actually need an origin conversation (dispatch is the one
// that reads the binding); recording on every unrelated tool call let a second
// open conversation steal the wake-up target.
const GEMINIRON_TOOL_RE =
  /^(?:dispatch_task|dispatch_tasks|wait_or_poll|get_task_details|resume_task|merge_worktree|open_side_panel|manage_job|set_delegation_granularity)$/;

// Read-only status/detail polls must never move the panel tracker. Only real
// orchestration/open actions may adopt an explicit conversation id, so a model
// (or wrapped UI call) polling status cannot overwrite the live hook focus.
const PANEL_RECORD_TOOL_RE =
  /^(?:dispatch_task|dispatch_tasks|resume_task|merge_worktree|manage_job|set_delegation_granularity|open_side_panel)$/;

/**
 * Resolve the GeminIron tool name for an MCP wrapper or a direct tool call.
 *
 * `call_mcp_tool` nests the real name under `ToolName`; a direct GeminIron tool
 * keeps it at the top level. Only these two shapes may record a panel intent.
 */
function panelToolName(tool: string, args: Dict): string {
  if (PANEL_RECORD_TOOL_RE.test(tool)) return tool;
  const nested = firstPyTruthy(
    args.ToolName,
    args.toolName,
    args.tool_name,
    args.name,
  );
  return typeof nested === "string" ? plainString(nested) : "";
}

const PANEL_OPEN_TOOL_RE = /^open_side_panel$/;

// Tools that create/resume a job and therefore need a fresh dispatch origin.
// `call_mcp_tool` wrappers are unwrapped by `panelToolName` first.
const DISPATCH_ORIGIN_TOOL_RE = /^(?:dispatch_task|dispatch_tasks|resume_task)$/;

// Orchestration tools may refresh the conversation/window binding. Passive
// `app_*` polls and pure panel opens must never move wake routing.
const ORCHESTRATION_TOOL_RE =
  /^(?:dispatch_task|dispatch_tasks|resume_task|manage_job|merge_worktree)$/;

// Tools that receive the hook's authoritative `conversation_id` rewrite.
const CONVERSATION_INJECT_TOOL_RE =
  /^(?:dispatch_task|dispatch_tasks|resume_task|open_side_panel)$/;

function isGeminironInvocation(tool: string, args: Dict): boolean {
  if (MCP_CALL_TOOLS.has(tool)) {
    const server = firstPyTruthy(args.ServerName, args.serverName, args.server_name, args.server);
    if (typeof server === "string" && /geminiron/i.test(plainString(server))) {
      return true;
    }
    const nested = firstPyTruthy(args.ToolName, args.toolName, args.tool_name, args.name);
    return typeof nested === "string" && GEMINIRON_TOOL_RE.test(plainString(nested));
  }
  // Direct MCP tool name (`mcp__<server>__dispatch_task`) or a bare tool name.
  return GEMINIRON_TOOL_RE.test(tool);
}

/** The argument object actually addressed by a wrapper or direct MCP call. */
function invocationArguments(tool: string, args: Dict): Dict {
  return MCP_CALL_TOOLS.has(tool) ? mcpArgumentBody(args) : args;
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
  // Only GeminIron's own MCP calls may claim the wake-up target. Otherwise any
  // tool call in any other open conversation silently re-routes completions.
  if (!isGeminironInvocation(tool, args)) {
    return;
  }
  const geminironTool = panelToolName(tool, args);
  // Passive status polls (`app_get_dashboard_state`, `app_job_action`, ...) must
  // not refresh the binding. Only actions that own a conversation may do so.
  if (!ORCHESTRATION_TOOL_RE.test(geminironTool)) {
    return;
  }
  // The host's stdin `conversationId` is authoritative; model-supplied args are
  // advisory and may name a different (or stale) conversation.
  const conversationId = hookConversationId(payload);
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    return;
  }
  // Scope the binding to this window's LS instance. Otherwise a tool call in
  // another Antigravity window overwrites the wake target for every session.
  const stateDir = resolveStateDir(env);
  const binding = recordScopedConversationBinding(stateDir, {
    conversationId,
    at: Math.floor(Date.now() / 1000),
    projectRoot: hookProjectRoot(payload),
    env,
  });
  // Dispatch provenance: the MCP server's startup env conversation id is frozen
  // for the life of the process, so a same-window chat switch would otherwise
  // stamp every new job with the old chat. This record is written milliseconds
  // before `dispatch_task` / `resume_task` and is consumed by that exact scope.
  if (binding && DISPATCH_ORIGIN_TOOL_RE.test(geminironTool)) {
    recordDispatchOrigin(stateDir, {
      conversationId,
      scopeKey: binding.scope_key ?? null,
      ownerPpid: process.ppid,
      at: Math.floor(Date.now() / 1000),
    });
  }
}

/**
 * Record a genuine human prompt.
 *
 * Besides the panel tracker, a real user turn must refresh
 * `active_conversation.json` for this exact scope. Without it, a session that
 * only talks to MCP tools (no shell/file hooks) keeps a binding that ages past
 * the wake TTL and every new job is stamped with a null origin.
 */
function recordHumanPrompt(
  payload: Dict,
  env: Record<string, string | undefined>,
): void {
  const conversationId = hookConversationId(payload);
  if (!CONVERSATION_ID_RE.test(conversationId)) return;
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

/** Unwrap MCP-call arguments that are sent as a JSON string literal. */
function mcpArgumentBody(args: Dict): Dict {
  const raw = firstPyTruthy(
    args.Arguments,
    args.arguments,
    args.Params,
    args.params,
    args.Input,
    args.input,
  );
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return isDict(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isDict(raw) ? raw : {};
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
  if (!isGeminironInvocation(tool, args)) return null;
  const geminironTool = panelToolName(tool, args);
  if (!CONVERSATION_INJECT_TOOL_RE.test(geminironTool)) return null;
  const conversationId = hookConversationId(payload);
  if (!CONVERSATION_ID_RE.test(conversationId)) return null;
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

function isArtifactDirectoryPath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  // `.gemini/antigravity/brain/<uuid>` (and the CLI variant). The artifact
  // directory contains transcript/scratch files, not a workspace checkout.
  return /(?:^|\/)\.gemini\/antigravity[^/]*\/brain(?:\/|$)/.test(normalized);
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
    if (!trimmed || isArtifactDirectoryPath(trimmed)) continue;
    return trimmed;
  }
  return null;
}

/**
 * Record the conversation the panel should follow without touching the
 * wake-routing binding in `active_conversation.json`.
 */
function recordPanelSession(
  payload: Dict,
  env: Record<string, string | undefined>,
  options: {
    conversationId?: string | null;
    projectRoot?: string | null;
    source?: "hook" | "mcp" | "host";
    cause?: "user_prompt";
  } = {},
): boolean {
  const conversationId =
    typeof options.conversationId === "string" && options.conversationId.trim()
      ? options.conversationId.trim()
      : hookConversationId(payload);
  if (!conversationId) return false;
  const panelProject =
    typeof options.projectRoot === "string" &&
    options.projectRoot.trim() &&
    !isArtifactDirectoryPath(options.projectRoot)
      ? options.projectRoot
      : hookProjectRoot(payload);
  // Scope must come only from this process's own LS env/hub/ppid. A project
  // root is shared by every window in the repo and must never pick the scope.
  const identity = resolveBindingScope({
    env,
    conversationId,
    ppid: process.ppid,
  });
  const entry = recordPanelActiveSession(resolveStateDir(env), {
    conversationId,
    projectRoot: panelProject,
    source: options.source ?? "hook",
    cause: options.cause ?? "user_prompt",
    scopeKey: identity.scopeKey,
    ownerPpid: process.ppid,
    // Real runtime only: prune scopes whose LS pid is provably gone. Tests
    // with synthetic scope keys never pass a probe, so fixtures stay intact.
    isPidAlive: pidAlive,
  });
  return entry !== null;
}

/** GeminIron's injected completion message always starts with this header. */
export const WAKE_HEADER = "[GeminIron]";

/**
 * The exact structured wake preamble emitted by `buildNotification()` in
 * `src/notifier.ts`:
 *   - single job: `[GeminIron] <title> <status>（<job_id>…）`
 *   - batch:      `[GeminIron] <n> 个子任务已结束：`
 *
 * Requiring the header at the START of the trimmed first line (followed by
 * whitespace and content) is what separates an injected wake from ordinary
 * human prose that merely mentions the product name mid-sentence.
 */
export const WAKE_FIRST_LINE_RE = /^\[GeminIron\]\s+\S/;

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
 * token: the injected message always carries the `[GeminIron]` header.
 */
export function isWakePromptPayload(payload: Dict): boolean {
  for (const text of hookPromptTexts(payload)) {
    const trimmed = text.trimStart();
    if (!trimmed) continue;
    // ONLY the first line may decide this. A header appearing mid-sentence
    // (e.g. "为什么 [GeminIron] 的侧栏不显示？") is human prose, not a wake.
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (WAKE_FIRST_LINE_RE.test(firstLine)) return true;
  }
  return false;
}

function logReason(): string {
  return (
    "Blocked raw executor log read. Do not read GeminIron " +
    "jobs/<id>/stdout.log or stderr.log directly in AGY: it floods the " +
    "context window. Use get_task_details(job_id=..., log_tail_lines=...) " +
    "for a bounded tail, or open the side panel to watch live progress."
  );
}

function editReason(filePath: string): string {
  return (
    `Blocked direct AGY code edit of ${filePath} because strict delegation is ` +
    "on by default. Dispatch the edit to `dsh` (the default executor) via " +
    "dispatch_task (or resume_task for a follow-up), then review the result. " +
    "Artifact/scratch writes under ~/.gemini/antigravity/brain/ are always " +
    "allowed. Explicit opt-out: GEMINIRON_STRICT_DELEGATE=0 (also false/off/no). " +
    "Emergency bypass: GEMINIRON_DIRECT_EDIT_EMERGENCY=1 (alias " +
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
      normalizeBooleanSetting(env.GEMINIRON_STRICT_DELEGATE) === null ||
      normalizeBooleanSetting(env.GEMINIRON_POLL_GUARD_DISABLE) === null
    ) {
      config = readConfig(stateDir);
    }
  } catch {
    // Unreadable/corrupt config falls back to the documented defaults.
    config = {};
  }
  const strictEnv = normalizeBooleanSetting(env.GEMINIRON_STRICT_DELEGATE);
  const strict =
    strictEnv !== null
      ? strictEnv
      : typeof config.strict_delegate === "boolean"
        ? config.strict_delegate
        : DEFAULT_UNIFIED_SETTINGS.strict_delegate;
  // `GEMINIRON_POLL_GUARD_DISABLE` is inverted: truthy disables the guard.
  const disableEnv = normalizeBooleanSetting(env.GEMINIRON_POLL_GUARD_DISABLE);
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
    env.GEMINIRON_DIRECT_EDIT_EMERGENCY === "1" ||
    env.AGY_DIRECT_EDIT_EMERGENCY === "1"
  ) {
    return false;
  }
  return readHookGuardConfig(env).poll_guard_enabled;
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
 * MCP calls arrive as `ToolName: "\"get_task_details\""` / `ServerName:
 * "\"geminiron_geminiron_bridge\""`, i.e. the inner argument is a quoted JSON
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
  // Direct MCP tool calls arrive as `mcp__<server>__<tool>`; the guard must
  // reason about the bare GeminIron tool name, not the transport prefix.
  if (tool.startsWith("mcp__")) {
    const marker = tool.indexOf("__", "mcp__".length);
    if (marker > 0 && marker + 2 < tool.length) {
      tool = tool.slice(marker + 2);
    }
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

function underBrain(normalizedPath: string, payload: Dict): boolean {
  // Compare lower-cased, separator-normalized keys so `C:\...` and `c:/...`
  // describe the same location on Windows.
  const norm = pathKey(normalizedPath);
  if (BRAIN_RE.test(`/${norm.replace(/^\/+/, "")}/`)) {
    return true;
  }
  const artifact = firstPyTruthy(payload.artifactDirectoryPath, payload.artifact_directory_path);
  if (typeof artifact === "string" && artifact.trim()) {
    const art = pathKey(artifact);
    if (norm === art || norm.startsWith(`${art}/`)) {
      return true;
    }
  }
  return false;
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

function checkEdit(args: Dict, payload: Dict, env: Record<string, string | undefined>): Dict | null {
  if (!strictDelegationEnabled(env)) {
    return null;
  }
  if (env.GEMINIRON_DIRECT_EDIT_EMERGENCY === "1" || env.AGY_DIRECT_EDIT_EMERGENCY === "1") {
    return null;
  }
  for (const rawPath of collect(args, PATH_KEYS)) {
    const norm = normPath(rawPath);
    if (!norm) {
      continue;
    }
    if (underBrain(norm, payload)) {
      continue;
    }
    // Relative paths are compared by suffix, not resolved, so a scratch name
    // such as "notes.md" never collides with a protected source file.
    const suffix = path.extname(norm).toLowerCase();
    if (CODE_EXTENSIONS.has(suffix)) {
      return deny(editReason(norm));
    }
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
    "through GeminIron now wake this conversation by themselves when they " +
    "reach a terminal state. End the turn now; do not schedule, poll, or wait " +
    "for progress. For a live view use `open_side_panel` (the GeminIron " +
    "canvas refreshes itself and costs no model tokens)."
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

/** True when any GeminIron job under this state dir is still running. */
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

/** True when this MCP call is GeminIron's own `wait_or_poll` tool. */
function isWaitOrPoll(args: Dict): boolean {
  const nested = firstPyTruthy(args.ToolName, args.toolName, args.tool_name, args.name);
  const candidates = [nested, args.Tool, args.tool].filter(
    (value): value is string => typeof value === "string",
  );
  return candidates.some((value) => /(^|[^a-z0-9])wait_or_poll$/i.test(plainString(value)));
}

/** True when this MCP call is GeminIron's own `get_task_details` tool. */
function isGetTaskDetails(args: Dict): boolean {
  const nested = firstPyTruthy(args.ToolName, args.toolName, args.tool_name, args.name);
  const candidates = [nested, args.Tool, args.tool].filter(
    (value): value is string => typeof value === "string",
  );
  return candidates.some((value) => /(^|[^a-z0-9])get_task_details$/i.test(plainString(value)));
}

function pollSignature(args: Dict): string {
  const raw = firstPyTruthy(
    args.Arguments,
    args.arguments,
    args.Params,
    args.params,
    args.Input,
    args.input,
  );
  let body: Dict = {};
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
  const ids = firstPyTruthy(body.job_ids, body.jobIds, args.job_ids, args.jobIds);
  const list = Array.isArray(ids)
    ? ids.map((value) => String(value).trim().toLowerCase()).filter(Boolean)
    : [];
  list.sort();
  if (list.length > 0) {
    return `jobs:${list.join(",")}`;
  }
  // Fall back to job ids anywhere in the serialized arguments so a differently
  // shaped payload still deduplicates on the same target set.
  const text = `${JSON.stringify(args)}`.toLowerCase();
  const found = text.match(JOB_ID_RE);
  return found && found.length > 0 ? `jobs:${[...new Set(found)].sort().join(",")}` : "";
}

function pollStatePath(env: Record<string, string | undefined>): string {
  const override = env.GEMINIRON_POLL_GUARD_STATE;
  if (override && override.trim()) {
    return override;
  }
  return path.join(os.tmpdir(), "geminiron-agy-guard", "polls.json");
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
          nowSec - value.at < POLL_WINDOW_SEC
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

function checkWaitOrPoll(args: Dict, env: Record<string, string | undefined>): Dict | null {
  if (!pollGuardEnabled(env)) {
    return null;
  }
  const signature = pollSignature(args);
  const nowSec = Math.floor(Date.now() / 1000);
  const target = pollStatePath(env);
  const seen = loadPollLog(target, nowSec);
  const key = signature || `jobs:*:${nowSec}`;
  const record = isDict(seen[key]) ? seen[key] : {};
  const count = typeof record.count === "number" ? Number(record.count) : 0;
  if (count >= MAX_POLLS_PER_SIGNATURE) {
    return deny(
      "Blocked repeated `wait_or_poll` for the same job set. `wait_or_poll` only " +
        "blocks 15-30 seconds, so polling it in a loop repeats the whole " +
        "conversation and burns quota without making progress. End the turn and " +
        "let the completion notifier wake you once when the jobs finish. Use " +
        "`open_side_panel` to watch live progress without model calls."
    );
  }
  seen[key] = { count: count + 1, at: nowSec };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Best-effort bookkeeping: a write failure must never block a tool call.
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(seen)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    // Ignore: the guard still fails open.
  }
  return null;
}

/** Extract the single job id a `get_task_details` call is asking about. */
function detailJobId(args: Dict): string | null {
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
  for (const candidate of [body.job_id, body.jobId, args.job_id, args.jobId]) {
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
function checkGetTaskDetails(args: Dict, env: Record<string, string | undefined>): Dict | null {
  if (!pollGuardEnabled(env)) {
    return null;
  }
  const jobId = detailJobId(args);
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
      `Blocked a repeated \`get_task_details\` for ${jobId} while it is still running. ` +
        "Its status and tail do not change between model turns, and each call replays " +
        "the whole conversation. End this turn and let the completion notifier wake you; " +
        "use `open_side_panel` if you want live progress without spending tokens."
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
 * `[GeminIron]` wake header in the prompt payload (version drift fallback).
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
export function processPreInvocation(
  payload: Dict,
  env: Record<string, string | undefined> = process.env,
): void {
  recordBrainLifecycle(payload, "running", env);
  if (!isWakeInvocation(payload, env)) {
    recordPanelSession(payload, env, { source: "hook", cause: "user_prompt" });
    // A real human turn is the freshest possible evidence of the window's
    // current conversation. Refreshing the wake binding here keeps MCP-only
    // sessions from being hidden by a stale (>2h) `active_conversation.json`.
    recordHumanPrompt(payload, env);
    // A human prompt supersedes an earlier completion wake: clear its
    // 5-minute marker so this turn's `open_side_panel` is not misclassified.
    clearWakeActivity(resolveStateDir(env), hookConversationId(payload));
  } else {
    recordWakeActivity(resolveStateDir(env), hookConversationId(payload));
  }
}

/** Return a deny decision for this payload, or null to allow it. */
export function decide(payload: Dict, env: Record<string, string | undefined> = process.env): Dict | null {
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
  recordConversation(payload, env, tool, args);
  // An explicit `conversation_id` argument is fresher than the hook payload and
  // lets the panel pin the session the caller named. MCP wrappers nest the real
  // arguments under `Arguments` as a JSON string.
  //
  // NOTE: tool calls are model activity, never human prompts, so they must not
  // write `panel_active_session.json` at all. `panel_open_intent.json` below is
  // what binds a model-initiated `open_side_panel` to its owning conversation;
  // explicit conversation_id opens bind that calling panel directly in the
  // server without moving any other session's tracker.
  const explicitArgs = invocationArguments(tool, args);
  const explicitConversation = firstPyTruthy(
    explicitArgs.conversation_id,
    explicitArgs.conversationId,
    explicitArgs.cascade_id,
    explicitArgs.cascadeId,
    explicitArgs.session_id,
    explicitArgs.sessionId,
  );
  // `open_side_panel`: remember exactly which conversation is
  // about to open the panel. Aux-pane MCP calls carry no `_meta.cascadeId`, and
  // passive tab clicks emit no event, so this intent is the only reliable
  // binding for a model-initiated open. Written only for the open tools and
  // never for read-only `app_*` polls.
  if (PANEL_OPEN_TOOL_RE.test(panelToolName(tool, args))) {
    const hookConversation = hookConversationId(payload);
    // The hook payload is authoritative; an explicit argument that names a
    // different conversation is about to be overwritten below.
    const intentConversation =
      hookConversation ||
      (typeof explicitConversation === "string" && explicitConversation.trim());
    if (intentConversation) {
      const intentProject =
        (typeof explicitArgs.project_root === "string" && explicitArgs.project_root) ||
        (typeof explicitArgs.projectRoot === "string" && explicitArgs.projectRoot) ||
        (typeof explicitArgs.cwd === "string" && explicitArgs.cwd) ||
        hookProjectRoot(payload);
      const identity = resolveBindingScope({
        env,
        conversationId: intentConversation,
        ppid: process.ppid,
      });
      recordPanelOpenIntent(resolveStateDir(env), {
        conversationId: intentConversation,
        projectRoot: intentProject,
        batchId:
          (typeof explicitArgs.batch_id === "string" && explicitArgs.batch_id) ||
          (typeof explicitArgs.batchId === "string" && explicitArgs.batchId) ||
          null,
        scopeKey: identity.scopeKey,
        ownerPpid: process.ppid,
      });
    }
  }
  if (SCHEDULE_TOOLS.has(tool)) {
    // The schedule guard is part of the poll guard: disabling polling also
    // allows `schedule` timers (its own running-jobs check still applies when
    // the guard is enabled).
    if (!pollGuardEnabled(env)) {
      return null;
    }
    return checkSchedule(args, resolveStateDir(env));
  }
  if (MCP_CALL_TOOLS.has(tool) && isWaitOrPoll(args)) {
    return checkWaitOrPoll(args, env);
  }
  if (MCP_CALL_TOOLS.has(tool) && isGetTaskDetails(args)) {
    return checkGetTaskDetails(args, env);
  }
  if (RUN_TOOLS.has(tool)) {
    return checkCommand(args, env);
  }
  if (READ_TOOLS.has(tool)) {
    return checkLogRead(args, env);
  }
  if (EDIT_TOOLS.has(tool)) {
    return checkEdit(args, payload, env);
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
  if (!CONVERSATION_ID_RE.test(conversationId)) {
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
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    return false;
  }
  const fullyIdle = payload.fullyIdle === true || payload.fully_idle === true;
  const target = conversationIdlePath(conversationId, resolveStateDir(env));
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({
        conversation_id: conversationId,
        fully_idle: fullyIdle,
        term: firstPyTruthy(payload.terminationReason, payload.termination_reason) ?? null,
        execution_num: payload.executionNum ?? payload.execution_num ?? null,
        at: Date.now() / 1000,
      })}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(tmp, target);
    return true;
  } catch {
    // Losing the hint only costs one extra idle-grace check.
    return false;
  }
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
    const result = decide(safePayload, env);
    return result ?? { decision: "allow" };
  } catch {
    return { decision: "allow" };
  }
}

export function main(): number {
  let output: Dict;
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
    } else if (isDict(payload) && isPreInvocationHook(payload)) {
      // PreInvocation answers `{}` as well: it is an observation hook, not a
      // PreToolUse decision, and any decision value would be rejected.
      processPreInvocation(payload, process.env);
      output = {};
    } else {
      output = evaluateHook(payload);
    }
  } catch {
    // Fail open: never brick AGY because a hook payload changed.
    // PreToolUse requires a "decision"; an empty {} is treated as a deny.
    output = { decision: "allow" };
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
  process.exitCode = main();
}
