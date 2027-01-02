// The six model-facing tools exposed by the Brawn MCP bridge.
//
// Every handler forwards to the local Daemon over loopback HTTP. No tool owns
// domain state here, so the bridge can restart independently of running jobs.

import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  createHostAdapter,
  getDefaultHostAdapter,
  getHostCapabilities,
  resolveHostKind,
  type HostCapabilities,
} from "../adapters";
import {
  DISPATCH_LIMITS,
  VALID_EXECUTORS,
  VALID_MODES,
  VALID_PHASES,
  VALID_REASONING_EFFORTS,
  VALID_ROLES,
} from "../jobs/types";
import { normalizeConversationId } from "../shared/conversation_id";
import { checkNodeSqliteSupport } from "../shared/node_runtime";
import { isRecord } from "../shared/utils";
import {
  DISPATCH_REQUEST_TIMEOUT_MS,
  DaemonClient,
  DaemonHttpError,
  DaemonUnavailableError,
} from "./daemon_client";

export const TOOL_NAMES = [
  "dispatch_task",
  "resume_task",
  "inspect_task",
  "list_tasks",
  "merge_task",
  "cancel_task",
] as const;

export const EXTRA_TOOL_NAMES = [
  "wait_for_tasks",
  "open_cockpit",
] as const;

export const ALL_TOOL_NAMES = [
  ...TOOL_NAMES,
  ...EXTRA_TOOL_NAMES,
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];
export type ExtraToolName = (typeof EXTRA_TOOL_NAMES)[number];
export type AnyToolName = (typeof ALL_TOOL_NAMES)[number];

/** Stable per-bridge conversation id for hosts that do not inject one. */
export const connectionSessionId = `mcp-${randomUUID()}`;

const CONVERSATION_DESCRIPTION =
  "Conversation id. Antigravity's PreToolUse hook injects the authoritative value; " +
  "other hosts may omit it and the bridge uses its connection-scoped id.";
const TASK_ID_DESCRIPTION = "Task id returned by dispatch_task.";
const dispatchShape = {
  prompt: z.string().describe("Task instruction for the executor."),
  cwd: z
    .string()
    .min(1)
    .refine((value) => isAbsolute(value), { message: "cwd must be an absolute path" })
    .describe("Absolute project working directory (required)."),
  conversation_id: z.string().optional().describe(CONVERSATION_DESCRIPTION),
  session_id: z.string().optional().describe("Host session id when conversation_id is omitted."),
  executor: z.enum(VALID_EXECUTORS).optional().describe("Executor CLI. Omit to use the configured default executor."),
  profile: z.string().optional().describe("Optional agent profile id (built-in or from <stateDir>/profiles/*.json)."),
  role: z.enum(VALID_ROLES).default("implementer").describe("Task role."),
  mode: z.enum(VALID_MODES).optional().describe("Filesystem permission mode."),
  model: z.string().optional().describe("Executor model override."),
  reasoning_effort: z
    .enum(VALID_REASONING_EFFORTS)
    .optional()
    .describe("Optional reasoning effort override for dsh/codex/claude/agy (default: inherit user config, or calibrated low/medium default for reviewer jobs — omit on reviewer unless overriding)."),
  use_worktree: z.boolean().default(false).describe("Run in an isolated git worktree."),
  allowed_paths: z
    .array(z.string())
    .optional()
    .describe("Expected modification scope paths; out-of-scope edits are flagged in verification and blocked by merge_task unless allow_outside_paths is true."),
  task_title: z.string().optional().describe("Short human-readable title."),
  batch_id: z.string().optional().describe("Scheduling batch id."),
  phase: z.enum(VALID_PHASES).optional().describe("Workflow phase for the cockpit topology."),
  depends_on: z
    .array(z.string())
    .optional()
    .describe(
      "Upstream task ids recorded as metadata for topology edges, review linkage, and attention resolution. Does NOT queue or block execution — wait for upstream tasks to finish before dispatching sequential work.",
    ),
  supersedes: z
    .array(z.string())
    .max(DISPATCH_LIMITS.supersedesMax)
    .optional()
    .describe("Terminal failed task ids this dispatch replaces (max 20)."),
  assignment_reason: z.string().optional().describe("Why this executor/role was chosen."),
  timeout_sec: z
    .number()
    .int()
    .min(DISPATCH_LIMITS.timeoutMinSec)
    .max(DISPATCH_LIMITS.timeoutMaxSec)
    .optional()
    .describe("Hard wall-clock timeout in seconds (30..86400; defaults to 14400, or 300 for reviewer)."),
  idle_timeout_sec: z
    .number()
    .int()
    .min(0)
    .max(DISPATCH_LIMITS.idleTimeoutMaxSec)
    .refine((value) => value === 0 || value >= DISPATCH_LIMITS.idleTimeoutMinNonZeroSec, {
      message: "idle_timeout_sec must be 0 or at least 60 seconds",
    })
    .optional()
    .describe("Idle-output timeout in seconds (0 disables, otherwise 60..7200; defaults to 1080, or 180 for reviewer)."),
  max_consecutive_errors: z
    .number()
    .int()
    .min(0)
    .max(DISPATCH_LIMITS.maxConsecutiveErrorsMax)
    .default(DISPATCH_LIMITS.maxConsecutiveErrorsDefault)
    .describe("Abort after this many consecutive errors (0..100)."),
  max_turns: z.number().int().min(0).max(DISPATCH_LIMITS.maxTurnsMax).default(0).describe("Maximum executor turns (0 disables the cap)."),
} as const;
const resumeShape = {
  task_id: z.string().describe(TASK_ID_DESCRIPTION),
  prompt: z.string().describe("Follow-up instruction for the same session."),
  conversation_id: z.string().optional().describe(CONVERSATION_DESCRIPTION),
  session_id: z.string().optional().describe("Host session id when conversation_id is omitted."),
  allowed_paths: z
    .array(z.string())
    .optional()
    .describe("Expected modification scope paths; out-of-scope edits are flagged in verification and blocked by merge_task unless allow_outside_paths is true."),
  timeout_sec: z
    .number()
    .int()
    .min(DISPATCH_LIMITS.timeoutMinSec)
    .max(DISPATCH_LIMITS.timeoutMaxSec)
    .optional()
    .describe("Hard timeout in seconds (30..86400; defaults to 14400, or 300 for reviewer)."),
  idle_timeout_sec: z
    .number()
    .int()
    .min(0)
    .max(DISPATCH_LIMITS.idleTimeoutMaxSec)
    .refine((value) => value === 0 || value >= DISPATCH_LIMITS.idleTimeoutMinNonZeroSec, {
      message: "idle_timeout_sec must be 0 or at least 60 seconds",
    })
    .optional()
    .describe("Idle-output timeout in seconds (0 disables, otherwise 60..7200; defaults to 1080, or 180 for reviewer)."),
  max_consecutive_errors: z
    .number()
    .int()
    .min(0)
    .max(DISPATCH_LIMITS.maxConsecutiveErrorsMax)
    .default(DISPATCH_LIMITS.maxConsecutiveErrorsDefault)
    .describe("Abort after this many consecutive errors (0..100)."),
  max_turns: z.number().int().min(0).max(DISPATCH_LIMITS.maxTurnsMax).default(0).describe("Maximum executor turns (0 disables the cap)."),
} as const;
const inspectShape = {
  task_id: z.string().describe(TASK_ID_DESCRIPTION),
  include_diff: z.boolean().default(false).describe("Include the task's bounded diff."),
  diff_max_lines: z.number().int().min(1).max(2000).default(250).describe("Maximum diff lines (1..2000)."),
  include_logs: z.boolean().default(false).describe("Include bounded stdout/stderr tails."),
  log_tail_lines: z.number().int().min(0).max(500).default(0).describe("Log tail line count (0..500); >0 enables logs."),
} as const;
const listShape = {
  conversation_id: z.string().optional().describe(CONVERSATION_DESCRIPTION),
  session_id: z.string().optional().describe("Host session id when conversation_id is omitted."),
  project_root: z.string().optional().describe("Filter by project root."),
  batch_id: z.string().optional().describe("Filter by scheduling batch."),
  status: z
    .enum(["queued", "running", "completed", "failed", "canceled", "timed_out", "interrupted"])
    .optional()
    .describe("Filter by status."),
  limit: z.number().int().min(1).max(200).default(15).describe("Maximum tasks to return (1..200)."),
} as const;
const mergeShape = {
  task_id: z.string().optional().describe(TASK_ID_DESCRIPTION),
  task_ids: z
    .array(z.string().min(1))
    .min(1)
    .max(50)
    .optional()
    .describe("Multiple finished worktree task ids to merge sequentially in one call."),
  cleanup: z.boolean().default(false).describe("Remove the worktree and branch after merging."),
  allow_outside_paths: z
    .boolean()
    .default(false)
    .describe("Allow merging even when modified files fall outside the task's allowed_paths."),
} as const;

const cancelShape = {
  task_id: z.string().describe(TASK_ID_DESCRIPTION),
  cleanup_worktree: z.boolean().default(false).describe("Remove the temporary worktree."),
  reason: z
    .string()
    .max(500)
    .optional()
    .describe("Why this failed task is being dismissed (max 500 chars; also recorded when canceling a live task)."),
} as const;

const waitForTasksShape = {
  task_ids: z
    .array(z.string().min(1))
    .min(1)
    .max(50)
    .optional()
    .describe("Specific task ids to wait for."),
  batch_id: z.string().optional().describe("Wait for all (or any) tasks in this batch id."),
  conversation_id: z.string().optional().describe(CONVERSATION_DESCRIPTION),
  session_id: z.string().optional().describe("Host session id when conversation_id is omitted."),
  mode: z
    .enum(["all", "any"])
    .default("all")
    .describe('Wait mode: "all" waits until every target task finishes; "any" returns on the first completion.'),
  timeout_sec: z
    .number()
    .positive()
    .max(3600)
    .default(600)
    .describe("Maximum seconds to wait before returning still_running tasks (default 600, max 3600)."),
} as const;

const openCockpitShape = {
  conversation_id: z.string().optional().describe(CONVERSATION_DESCRIPTION),
  session_id: z.string().optional().describe("Host session id when conversation_id is omitted."),
  open_browser: z
    .boolean()
    .default(true)
    .describe("Open the authenticated local Cockpit URL in the default browser (default true)."),
} as const;

export interface ToolSpec<N extends AnyToolName = ToolName> {
  name: N;
  description: string;
  shape: z.ZodRawShape;
}

/** Single source of truth for names, descriptions, and JSON schemas. */
function spec<N extends AnyToolName>(name: N, description: string, shape: z.ZodRawShape): ToolSpec<N> {
  return { name, description, shape };
}

export const TOOL_SPECS: ToolSpec[] = [
  spec("dispatch_task", "Dispatch a coding task asynchronously to a local executor (dsh, claude, codex, or agy). Optionally supersede already-failed task ids so their red state clears. Returns immediately with a task id; the Daemon owns the job and wakes the host automatically when native wake is supported (otherwise check progress via inspect_task/list_tasks).", dispatchShape),
  spec("resume_task", "Continue an existing task with its recorded executor session so the follow-up keeps prior context.", resumeShape),
  spec("inspect_task", "Read bounded details for one task: status, exit code, telemetry, loop health, optional diff, and optional log tails.", inspectShape),
  spec("list_tasks", "List tasks for a conversation, project, batch, or status. Read-only.", listShape),
  spec("merge_task", "Apply one (`task_id`) or multiple disjoint (`task_ids`) finished worktree tasks' changes back onto their target repository sequentially without rewriting git history.", mergeShape),
  spec("cancel_task", "Cancel a running task, or dismiss an already-failed task with an optional reason; optionally remove its worktree.", cancelShape),
];

export const EXTRA_TOOL_SPECS: Record<ExtraToolName, ToolSpec<ExtraToolName>> = {
  wait_for_tasks: spec(
    "wait_for_tasks",
    "Event-driven wait for one or more Brawn tasks (by task_ids, batch_id, or conversation_id) to finish, returning structured verification receipts without polling.",
    waitForTasksShape,
  ),
  open_cockpit: spec(
    "open_cockpit",
    "Return the authenticated local Brawn Cockpit URL and optionally open it in the browser.",
    openCockpitShape,
  ),
};

/** Detect a host id from MCP `initialize` `clientInfo` metadata. */
export function detectHostFromClientInfo(
  clientInfo?: { name?: string; title?: string; version?: string } | null,
): string | null {
  if (!clientInfo) return null;
  const combined = `${clientInfo.name ?? ""} ${clientInfo.title ?? ""}`.trim();
  if (!combined) return null;
  if (/codex/i.test(combined)) return "codex";
  if (/antigravity|\bagy\b/i.test(combined)) return "agy";
  return null;
}

export const TOOL_DEFINITIONS = TOOL_SPECS.map((spec) => {
  const schema = z.toJSONSchema(z.object(spec.shape)) as Record<string, unknown>;
  delete schema.$schema;
  return { name: spec.name, description: spec.description, inputSchema: schema };
});

/** Effective conversation id for a call, with a per-bridge fallback. */
export function resolveConversationId(
  args: { conversation_id?: string; session_id?: string },
  fallback: string = connectionSessionId,
  env: Record<string, string | undefined> = process.env,
  hostId?: string | null,
): string {
  const adapter = hostId
    ? createHostAdapter({ host: hostId, env })
    : getDefaultHostAdapter(env);
  const hostConversation = adapter.resolveConversationId?.(env);
  for (const candidate of [
    args.conversation_id,
    args.session_id,
    hostConversation,
  ]) {
    const normalized = normalizeConversationId(candidate);
    if (normalized !== null) return normalized;
  }
  return fallback;
}

const TASK_LAUNCH_FIELDS = [
  "job_id",
  "status",
  "executor",
  "profile",
  "role",
  "mode",
  "origin_conversation_id",
  "effective_cwd",
  "worktree_root",
  "worktree_branch",
  "worktree_status",
  "task_title",
  "batch_id",
  "end_your_turn",
  "auto_wake_supported",
  "warning",
  "superseded",
  "parent_resolution",
] as const;

/**
 * Flatten and trim `dispatch_task` / `resume_task` daemon responses at the MCP
 * boundary so the model receives one lean object without the duplicated
 * `task: {...}` copy or daemon-only boilerplate.
 */
function shapeTaskLaunchResponse(
  raw: Record<string, unknown>,
  hostCapabilities?: HostCapabilities,
): Record<string, unknown> {
  const nested = isRecord(raw.task) ? raw.task : null;
  const pick = (key: string): unknown =>
    raw[key] !== undefined ? raw[key] : nested?.[key];

  const shaped: Record<string, unknown> = { ok: raw.ok ?? true };
  for (const key of TASK_LAUNCH_FIELDS) {
    const value = pick(key);
    if (value !== undefined && value !== null) {
      shaped[key] = value;
    }
  }
  if (shaped.auto_wake_supported === false) {
    const nextStep = pick("next_step");
    if (typeof nextStep === "string" && nextStep.trim()) {
      shaped.next_step = nextStep;
    }
  }
  if (hostCapabilities && !hostCapabilities.supportsSidecar) {
    const cockpitUrl = pick("cockpit_url");
    if (typeof cockpitUrl === "string" && cockpitUrl.trim()) {
      shaped.cockpit_url = cockpitUrl.trim();
    }
  }
  if (pick("executor_fallback") === true) {
    shaped.executor_fallback = true;
    const requested = pick("executor_requested");
    if (requested !== undefined && requested !== null) {
      shaped.executor_requested = requested;
    }
  }
  if (isRecord(raw.panel_pill) && raw.panel_pill.should_inject === true) {
    shaped.panel_pill = raw.panel_pill;
  }
  return shaped;
}

function cleanTaskDetailsForMcp(details: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = { ...details };
  if (isRecord(cleaned.worktree) && "warmup" in cleaned.worktree) {
    const { warmup: _warmup, ...worktreeRest } = cleaned.worktree;
    void _warmup;
    cleaned.worktree = worktreeRest;
  }
  if (isRecord(cleaned.git) && "changed_files" in cleaned.git) {
    const hasDiffStat =
      typeof cleaned.git.diff_stat === "string" && cleaned.git.diff_stat.trim().length > 0;
    const hasFileStats =
      Array.isArray(cleaned.git.changed_file_stats) &&
      (cleaned.git.changed_file_stats.length > 0 ||
        (Array.isArray(cleaned.git.changed_files) && cleaned.git.changed_files.length === 0));
    if (hasDiffStat || hasFileStats) {
      const { changed_files: _changedFiles, ...gitRest } = cleaned.git;
      void _changedFiles;
      cleaned.git = gitRest;
    }
  }
  return cleaned;
}

const LIST_TASK_SUMMARY_SCALAR_FIELDS = [
  "job_id",
  "task_title",
  "status",
  "executor",
  "role",
  "mode",
  "batch_id",
  "phase",
  "parent_job_id",
  "origin_conversation_id",
  "project_root",
  "exit_code",
  "created_at",
  "finished_at",
  "worktree_status",
  "timeout_reason",
] as const;

function compactTaskForMcpList(task: unknown): unknown {
  if (!isRecord(task)) return task;
  const compact: Record<string, unknown> = {};
  for (const key of LIST_TASK_SUMMARY_SCALAR_FIELDS) {
    const value = task[key];
    if (value !== undefined && value !== null && value !== "") {
      compact[key] = value;
    }
  }
  const wtBranch =
    typeof task.worktree_branch === "string" && task.worktree_branch
      ? task.worktree_branch
      : isRecord(task.worktree) && typeof task.worktree.branch === "string" && task.worktree.branch
        ? task.worktree.branch
        : null;
  if (wtBranch) compact.worktree_branch = wtBranch;
  if (Array.isArray(task.depends_on) && task.depends_on.length > 0) {
    compact.depends_on = task.depends_on;
  }
  if (typeof task.failure_reason === "string" && task.failure_reason.trim()) {
    const trimmed = task.failure_reason.trim();
    compact.failure_reason = trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
  }
  if (task.resolved === true) {
    compact.resolved = true;
  } else if (isRecord(task.resolution) && typeof task.resolution.kind === "string" && task.resolution.kind) {
    compact.resolved = true;
  }
  return compact;
}

function shapeListTasksResponse(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  if (!Array.isArray(raw.tasks)) return raw;
  const shaped: Record<string, unknown> = {
    ok: raw.ok ?? true,
    tasks: raw.tasks.map(compactTaskForMcpList),
    total: typeof raw.total === "number" ? raw.total : raw.tasks.length,
  };
  if (raw.truncated === true) {
    shaped.truncated = true;
    if (typeof raw.total_matching === "number") {
      shaped.total_matching = raw.total_matching;
    }
  }
  return shaped;
}

function shapeInspectTaskResponse(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  if (isRecord(raw.details)) {
    return { ...raw, details: cleanTaskDetailsForMcp(raw.details) };
  }
  return cleanTaskDetailsForMcp(raw);
}

function textResult(payload: Record<string, unknown>, compact = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload,
  };
}

function errorResult(error: unknown) {
  const message =
    error instanceof DaemonHttpError || error instanceof DaemonUnavailableError
      ? error.message
      : error instanceof Error
        ? error.message
        : String(error);
  return {
    content: [{ type: "text" as const, text: `Brawn error: ${message}` }],
    isError: true,
  };
}

function taskPath(taskId: string, action: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/${action}`;
}

export interface RegisterToolsOptions {
  sessionId?: string;
  env?: Record<string, string | undefined>;
  host?: string;
  /** Heartbeat interval for `wait_for_tasks` progress notifications (default 15_000ms). */
  progressIntervalMs?: number;
}

interface McpToolExtra {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: any) => Promise<void>;
}

const DEFAULT_WAIT_PROGRESS_INTERVAL_MS = 15_000;

/** Register the model-facing tools on an MCP SDK server with capability-gated host extras. */
export function registerTools(
  server: McpServer,
  client: DaemonClient,
  options: RegisterToolsOptions = {},
): void {
  const sessionId = options.sessionId ?? connectionSessionId;
  const env = options.env ?? process.env;
  const progressIntervalMs = Math.max(
    10,
    options.progressIntervalMs ?? DEFAULT_WAIT_PROGRESS_INTERVAL_MS,
  );
  const explicitHost =
    String(options.host ?? env.BRAWN_HOST ?? "").trim().toLowerCase() || null;
  let currentHostId = resolveHostKind(env, options.host);
  let hostIdentified = explicitHost !== null || currentHostId !== "generic";
  client.setHostId(hostIdentified ? currentHostId : "");

  const currentCapabilities = (): HostCapabilities =>
    getHostCapabilities(createHostAdapter({ host: currentHostId, env }));

  let lastResolvedConversationId: string | null = null;
  const rememberResolvedConversation = (payload: Record<string, unknown>): void => {
    const nested = isRecord(payload.task) ? payload.task : null;
    const raw =
      typeof payload.origin_conversation_id === "string"
        ? payload.origin_conversation_id
        : typeof nested?.origin_conversation_id === "string"
          ? nested.origin_conversation_id
          : "";
    const normalized = normalizeConversationId(raw);
    if (normalized && !normalized.startsWith("mcp-")) {
      lastResolvedConversationId = normalized;
    }
  };

  const conversationFor = (args: { conversation_id?: string; session_id?: string }) =>
    resolveConversationId(args, sessionId, env, currentHostId);

  const conversationForWithResolved = (args: { conversation_id?: string; session_id?: string }) =>
    resolveConversationId(args, lastResolvedConversationId ?? sessionId, env, currentHostId);

  const register = <N extends AnyToolName>(
    name: N,
    toolSpec: ToolSpec<N>,
    handler: (args: any, extra?: McpToolExtra) => Promise<any>,
    annotations?: { readOnlyHint?: boolean },
  ) =>
    server.registerTool(
      name,
      { description: toolSpec.description, inputSchema: toolSpec.shape, annotations },
      (args: any, extra?: McpToolExtra) => {
        const nodeSupport = checkNodeSqliteSupport({ env });
        if (!nodeSupport.supported) {
          return Promise.resolve({
            isError: true,
            content: [{ type: "text" as const, text: nodeSupport.message! }],
          });
        }
        return handler(args, extra);
      },
    );

  const registeredExtras = new Set<ExtraToolName>();

  const registerExtraToolsForHost = (hostId: string, identified: boolean): void => {
    currentHostId = hostId;
    hostIdentified = identified;
    client.setHostId(identified ? hostId : "");
    if (!identified) return;
    const caps = currentCapabilities();
    if (!caps.supportsNativeWake && !registeredExtras.has("wait_for_tasks")) {
      registeredExtras.add("wait_for_tasks");
      register(
        "wait_for_tasks",
        EXTRA_TOOL_SPECS.wait_for_tasks,
        async (args, extra) => {
          const timeoutSec =
            typeof args.timeout_sec === "number" && Number.isFinite(args.timeout_sec)
              ? Math.min(3600, Math.max(0.05, args.timeout_sec))
              : 600;
          const hasExplicitTargets =
            (Array.isArray(args.task_ids) && args.task_ids.length > 0) ||
            (typeof args.batch_id === "string" && args.batch_id.trim().length > 0);
          const explicitConv =
            normalizeConversationId(args.conversation_id) ??
            normalizeConversationId(args.session_id);
          const conversationId =
            explicitConv ?? (hasExplicitTargets ? undefined : conversationForWithResolved(args));
          const progressToken = extra?._meta?.progressToken;
          let progressTimer: ReturnType<typeof setInterval> | null = null;
          let elapsedSec = 0;
          if (progressToken !== undefined && typeof extra?.sendNotification === "function") {
            const intervalSec = Math.max(1, Math.round(progressIntervalMs / 1000));
            progressTimer = setInterval(() => {
              elapsedSec += intervalSec;
              void extra
                .sendNotification?.({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: Math.min(elapsedSec, timeoutSec),
                    total: timeoutSec,
                    message: "Waiting for Brawn tasks...",
                  },
                })
                .catch(() => undefined);
            }, progressIntervalMs);
            progressTimer.unref?.();
          }
          try {
            const payload = await client.post(
              "/api/tasks/wait",
              {
                ...(Array.isArray(args.task_ids) && args.task_ids.length > 0
                  ? { task_ids: args.task_ids }
                  : {}),
                ...(typeof args.batch_id === "string" && args.batch_id.trim()
                  ? { batch_id: args.batch_id.trim() }
                  : {}),
                ...(conversationId ? { conversation_id: conversationId } : {}),
                mode: args.mode === "any" ? "any" : "all",
                timeout_sec: timeoutSec,
              },
              extra?.signal,
              Math.ceil((timeoutSec + 30) * 1000),
            );
            return textResult(payload, true);
          } catch (error) {
            return errorResult(error);
          } finally {
            if (progressTimer !== null) {
              clearInterval(progressTimer);
            }
          }
        },
        { readOnlyHint: true },
      );
    }
    if (!caps.supportsSidecar && !registeredExtras.has("open_cockpit")) {
      registeredExtras.add("open_cockpit");
      register(
        "open_cockpit",
        EXTRA_TOOL_SPECS.open_cockpit,
        async (args, extra) => {
          try {
            const payload = await client.post(
              "/api/cockpit/open",
              {
                conversation_id: conversationForWithResolved(args),
                open_browser: args.open_browser !== false,
                host: currentHostId,
              },
              extra?.signal,
            );
            return textResult(payload, true);
          } catch (error) {
            return errorResult(error);
          }
        },
        { readOnlyHint: true },
      );
    }
  };

  register("dispatch_task", TOOL_SPECS[0], async (args, extra) => {
    try {
      const caps = hostIdentified ? currentCapabilities() : undefined;
      const raw = await client.post(
        "/api/tasks",
        {
          ...args,
          conversation_id: conversationFor(args),
          ...(hostIdentified ? { origin_host: currentHostId } : {}),
        },
        extra?.signal,
        DISPATCH_REQUEST_TIMEOUT_MS,
      );
      rememberResolvedConversation(raw);
      return textResult(shapeTaskLaunchResponse(raw, caps), true);
    } catch (error) {
      return errorResult(error);
    }
  });
  register("resume_task", TOOL_SPECS[1], async (args, extra) => {
    try {
      const caps = hostIdentified ? currentCapabilities() : undefined;
      const raw = await client.post(
        taskPath(args.task_id, "resume"),
        {
          ...args,
          conversation_id: conversationFor(args),
          ...(hostIdentified ? { origin_host: currentHostId } : {}),
        },
        extra?.signal,
        DISPATCH_REQUEST_TIMEOUT_MS,
      );
      rememberResolvedConversation(raw);
      return textResult(shapeTaskLaunchResponse(raw, caps), true);
    } catch (error) {
      return errorResult(error);
    }
  });
  register("inspect_task", TOOL_SPECS[2], async (args, extra) => {
    try {
      return textResult(
        shapeInspectTaskResponse(
          await client.get(
            `/api/tasks/${encodeURIComponent(args.task_id)}/details`,
            {
              include_diff: args.include_diff ? "true" : undefined,
              diff_max_lines: args.diff_max_lines,
              include_logs: args.include_logs ? "true" : undefined,
              log_tail_lines: args.log_tail_lines,
            },
            extra?.signal,
          ),
        ),
        true,
      );
    } catch (error) {
      return errorResult(error);
    }
  }, { readOnlyHint: true });
  register("list_tasks", TOOL_SPECS[3], async (args, extra) => {
    try {
      const payload = await client.get(
        "/api/tasks",
        { ...args, conversation_id: conversationForWithResolved(args), compact: "true" },
        extra?.signal,
      );
      return textResult(shapeListTasksResponse(payload), true);
    } catch (error) {
      return errorResult(error);
    }
  }, { readOnlyHint: true });
  register("merge_task", TOOL_SPECS[4], async (args, extra) => {
    try {
      const hasSingle = typeof args.task_id === "string" && args.task_id.trim().length > 0;
      const hasBatch = Array.isArray(args.task_ids) && args.task_ids.length > 0;
      if (hasSingle && hasBatch) {
        return errorResult(new Error("Provide either task_id or task_ids, not both."));
      }
      if (!hasSingle && !hasBatch) {
        return errorResult(new Error("Either task_id or task_ids is required."));
      }
      const optionsPayload = {
        cleanup: args.cleanup === true,
        ...(args.allow_outside_paths === true ? { allow_outside_paths: true } : {}),
      };
      if (hasBatch) {
        return textResult(
          await client.post(
            "/api/tasks/merge-batch",
            { task_ids: args.task_ids, ...optionsPayload },
            extra?.signal,
          ),
        );
      }
      return textResult(
        await client.post(
          taskPath(args.task_id, "merge"),
          optionsPayload,
          extra?.signal,
        ),
      );
    } catch (error) {
      return errorResult(error);
    }
  });
  register("cancel_task", TOOL_SPECS[5], async (args, extra) => {
    try {
      return textResult(
        await client.post(
          taskPath(args.task_id, "cancel"),
          {
            cleanup_worktree: args.cleanup_worktree === true,
            reason: args.reason,
          },
          extra?.signal,
        ),
      );
    } catch (error) {
      return errorResult(error);
    }
  });

  // Register capability-gated extra tools immediately when host is known from env/options.
  registerExtraToolsForHost(currentHostId, hostIdentified);

  // Dynamically upgrade host identity & capability-gated tools from MCP `initialize` `clientInfo`.
  const previousOnInitialized = server.server.oninitialized;
  server.server.oninitialized = () => {
    previousOnInitialized?.();
    if (explicitHost !== null) return;
    const clientInfo = server.server.getClientVersion() as
      | { name?: string; title?: string; version?: string }
      | undefined;
    const detected = detectHostFromClientInfo(clientInfo);
    if (detected && (detected !== currentHostId || !hostIdentified)) {
      registerExtraToolsForHost(detected, true);
    }
  };
}
