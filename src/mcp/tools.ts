// MCP tool catalog and top-level tool-call routing.

import {
  DISPATCH_PROPERTIES,
  DISPATCH_REQUIRED,
  LOOP_PROPERTIES,
  RESUME_CONVERSATION_ID_DESCRIPTION,
  UNIFIED_SETTINGS_SCHEMA_PROPERTIES,
} from "./tool_schemas";
import { SIDE_PANEL_META } from "./resources";
import {
  resolvePanelSession,
  type Dict,
  type ToolCallContext,
  type ToolHost,
} from "./payloads";
import { dispatchModelTool } from "./model_actions";
import { dispatchAppTool } from "./app_actions";

/** Model-facing tools handled by `dispatchModelTool`. */
export const MODEL_TOOL_NAMES = new Set([
  "dispatch_task",
  "wait_or_poll",
  "resume_task",
  "get_task_details",
  "merge_worktree",
  "manage_job",
  "open_side_panel",
]);

/** App-only tools handled by `dispatchAppTool`. */
export const APP_TOOL_NAMES = new Set([
  "app_get_dashboard_state",
  "app_job_action",
  "app_context_monitor_action",
  "app_trajectory_action",
]);

export const TOOL_DEFINITIONS: Dict[] = [
  {
    name: "dispatch_task",
    description:
      "Asynchronously dispatch a codebase exploration, implementation, testing, or code-review task " +
      "to a local DeepSeek Harness (`dsh`, default), Claude Code, or Codex CLI executor. " +
      "Returns immediately with a job_id so long tasks never block or timeout.",
    inputSchema: {
      type: "object",
      properties: { ...DISPATCH_PROPERTIES, ...LOOP_PROPERTIES },
      required: [...DISPATCH_REQUIRED],
    },
  },
  {
    name: "wait_or_poll",
    description:
      "Wait up to 30 seconds for one or more dispatched jobs and return compact status, " +
      "concise summary, changed files, and diffstat.",
    inputSchema: {
      type: "object",
      properties: {
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "List of job IDs to check.",
        },
        wait_seconds: {
          type: "integer",
          default: 20,
          description: "Max seconds to block waiting for any running job to finish (0..30).",
        },
      },
      required: ["job_ids"],
    },
  },
  {
    name: "resume_task",
    description:
      "Continue a completed or failed job using its recorded session_id/thread_id so the local " +
      "executor keeps full prior context without re-explaining background.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Previous job_id to continue." },
        prompt: { type: "string", description: "Follow-up instruction or fix request." },
        conversation_id: {
          type: "string",
          description: RESUME_CONVERSATION_ID_DESCRIPTION,
        },
        timeout_sec: {
          type: "integer",
          default: 14400,
          minimum: 30,
          maximum: 86400,
          description: "Hard wall-clock timeout in seconds (30..86400; default 4 hours).",
        },
        idle_timeout_sec: {
          type: "integer",
          default: 1080,
          minimum: 0,
          maximum: 7200,
          description:
            "Idle-output timeout in seconds (default 1080 / 18 minutes; 60..7200, or 0 to " +
            "disable). Terminates the job when stdout/stderr stop growing for this long.",
        },
        ...LOOP_PROPERTIES,
      },
      required: ["job_id", "prompt"],
    },
  },
  {
    name: "get_task_details",
    description:
      "Inspect bounded structured details for a job: status, exit code, telemetry, loop health, " +
      "objective diff scope, and the last message. `include_logs` (default false) or an explicit " +
      "`log_tail_lines > 0` opts into capped log tails (600 chars/line, ~8KB stdout / ~4KB stderr).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        include_diff: { type: "boolean", default: false },
        diff_max_lines: { type: "integer", default: 250 },
        include_logs: {
          type: "boolean",
          default: false,
          description: "Include bounded stdout/stderr tails (default false to keep the payload small).",
        },
        log_tail_lines: {
          type: "integer",
          default: 0,
          description: "Explicit >0 also enables bounded log tails (capped per line and in total).",
        },
      },
      required: ["job_id"],
    },
  },
  {
    name: "merge_worktree",
    description:
      "Check and apply changes from a finished worktree job cleanly back onto the target repository " +
      "without altering git commit history.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        cleanup: {
          type: "boolean",
          default: false,
          description: "If true and apply succeeds, remove the temporary worktree and branch.",
        },
      },
      required: ["job_id"],
    },
  },
  {
    name: "manage_job",
    description:
      "List recent jobs, cancel a running job, clean up a job's temporary worktree, or resolve a " +
      "terminal failure. `resolve` is Main-Brain-only: it marks a failed/timed-out job as resolved " +
      "in job metadata so the cockpit stops raising its attention (no manual user dismiss button).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "cancel", "cleanup_worktree", "resolve"],
        },
        job_id: { type: "string" },
        reason: {
          type: "string",
          description:
            "Only for action='resolve': why the failure is considered handled. Persisted on the job.",
        },
        limit: { type: "integer", default: 20 },
      },
      required: ["action"],
    },
  },
  {
    name: "open_side_panel",
    description:
      "Open the unified GeminIron side panel (aux pane) focused on a project or batch. This is " +
      "the single Side Panel cockpit, combining the scheduling topology with live Context & Usage " +
      "telemetry: conversations, component breakdown, alerts, per-turn cache, and historical " +
      "cost/usage windows. Every argument is optional, so the side pane's `+` menu can launch it " +
      "with `{}`.",
    inputSchema: {
      type: "object",
      properties: {
        project_root: {
          type: "string",
          description: "Absolute path of the project to focus, or '__all__' for all projects.",
        },
        cwd: {
          type: "string",
          description: "Alias for project_root; absolute path of the current workspace root.",
        },
        batch_id: {
          type: "string",
          description: "Optional scheduler batch to focus; '__all__' shows every batch.",
        },
        job_id: { type: "string", description: "Optional job to select." },
        conversation_id: {
          type: "string",
          description:
            "The calling conversation's own id (from <user_information>). Always pass it so this window's panel binds its exact session.",
        },
        limit: { type: "integer", default: 40 },
      },
    },
    _meta: SIDE_PANEL_META,
  },
  {
    name: "app_get_dashboard_state",
    description: "App-only dashboard data endpoint for the GeminIron UI.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", default: 40, description: "Maximum number of jobs to return." },
        selected_job_id: { type: "string", description: "Optional job ID to include details for." },
        batch_id: { type: "string", description: "Optional scheduler batch ID filter." },
        project_root: {
          type: "string",
          description: "Absolute path of the project to focus, or '__all__' for all projects.",
        },
        scope: {
          type: "string",
          enum: ["session", "project"],
          description:
            "Session scope shows every task from one conversation across batches; project keeps legacy batch behaviour.",
        },
        conversation_id: {
          type: "string",
          description: "Conversation to scope to when scope='session'.",
        },
      },
    },
    _meta: { ui: { visibility: ["model", "app"] } },
  },
  {
    name: "app_job_action",
    description:
      "App-only dashboard action endpoint for unified cockpit state, 0-token granularity changes, " +
      "job details, cancellation, and worktree operations.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "refresh",
            "cancel",
            "cleanup_worktree",
            "merge_worktree",
            "get_details",
            "set_granularity",
            "get_cockpit_state",
            "update_monitor_settings",
            "update_settings",
            "reset_settings",
            "probe_executors",
            "dismiss_attention",
            "cleanup_storage",
            "report_pending",
            "dismiss_pending",
            "hold_pending",
          ],
        },
        job_id: { type: "string" },
        confirm_cleanup: {
          type: "boolean",
          description:
            "Required for cleanup_storage. Confirms disk cleanup; unmerged isolated worktrees are always preserved.",
        },
        pending_id: {
          type: "string",
          description:
            "Pending completion id (usually the job id) for report_pending/dismiss_pending/hold_pending; omit to act on the whole current session.",
        },
        pending_ids: {
          type: "array",
          items: { type: "string" },
          description:
            "Exact pending completion ids to report/dismiss/hold. Omit to act on the whole current session.",
        },
        granularity: {
          type: "string",
          enum: ["coarse", "balanced", "fine"],
          description: "Task-splitting granularity for set_granularity (0 Gemini tokens).",
        },
        window: {
          type: "string",
          enum: ["5h", "since_reset", "today", "7d", "all"],
          description: "Context usage window for get_cockpit_state or update_monitor_settings.",
        },
        conversation_id: {
          type: "string",
          description:
            "Exact conversation to scope get_cockpit_state to. Omit only for a manually opened panel, which stays unbound.",
        },
        scope: {
          type: "string",
          enum: ["session", "project"],
          description:
            "Scope for cockpit/dashboard state. Side panel defaults to the current session.",
        },
        reset: {
          type: "boolean",
          default: false,
          description:
            "When true, update_settings restores every non-env-locked default instead of saving a patch.",
        },
        include_diff: { type: "boolean", default: true },
        cleanup: { type: "boolean", default: false },
        diff_max_lines: { type: "integer", default: 250 },
        log_tail_lines: { type: "integer", default: 80 },
        project_root: {
          type: "string",
          description: "Project scope for refresh; '__all__' for all projects.",
        },
        batch_id: { type: "string" },
        selected_job_id: { type: "string" },
        settings: {
          type: "object",
          description:
            "Partial unified settings patch for update_settings/update_monitor_settings, " +
            "including developer_tools_enabled.",
          properties: UNIFIED_SETTINGS_SCHEMA_PROPERTIES,
          additionalProperties: true,
        },
        node_id: {
          type: "string",
          description: "Optional folded topology node id for dismiss_attention.",
        },
        force_refresh: {
          type: "boolean",
          default: true,
          description: "Bypass the capability cache for probe_executors.",
        },
        limit: { type: "integer", default: 40 },
        surface: {
          type: "string",
          enum: ["inline", "side_panel"],
          default: "side_panel",
          description: "Which surface issued the action; echoed back so refreshes keep their surface.",
        },
      },
      required: ["action"],
    },
    _meta: { ui: { visibility: ["model", "app"] } },
  },
  {
    name: "app_context_monitor_action",
    description:
      "App-only Context & Usage telemetry endpoint for the unified GeminIron side panel: " +
      "refresh and save settings with an optional conversation/window focus. It has no " +
      "side-panel entrypoint of its own; the panel always opens through open_side_panel.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["refresh", "update_settings", "reset_settings"],
          description:
            "refresh returns a fresh payload; update_settings persists then returns one; " +
            "reset_settings restores every non-env-locked default.",
        },
        conversation_id: { type: "string" },
        window: {
          type: "string",
          enum: ["5h", "since_reset", "today", "7d", "all"],
        },
        project_root: { type: "string" },
        reset: {
          type: "boolean",
          default: false,
          description: "When true, restore every non-env-locked default instead of saving a patch.",
        },
        settings: {
          type: "object",
          description: "Partial settings patch for update_settings, including developer_tools_enabled.",
          properties: UNIFIED_SETTINGS_SCHEMA_PROPERTIES,
          additionalProperties: true,
        },
      },
      required: ["action"],
    },
    // Antigravity only registers tools whose visibility includes "model" in its
    // per-server registry, so an app-only tool is reported as disabled when the
    // UI calls it via app.callServerTool. Keep "model" alongside "app" so the
    // schema is materialized and the endpoint stays reachable from the app.
    _meta: { ui: { visibility: ["model", "app"] } },
  },
  {
    name: "app_trajectory_action",
    description:
      "App-only Trajectory and Statistics endpoint for the GeminIron side panel. " +
      "refresh returns the turn/step ledger plus whole-conversation stats read from the " +
      "AGY transcript; step_detail returns one row's text, thinking, tool args and result " +
      "on demand so the list payload stays small.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["refresh", "step_detail", "executor_detail"],
          description:
            "refresh returns the paged ledger, stats and executor jobs; step_detail returns one row; " +
            "executor_detail returns one job's stdout/stderr.",
        },
        conversation_id: { type: "string" },
        project_root: { type: "string" },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 800,
          default: 160,
        },
        before_step: {
          type: "integer",
          description: "Return rows older than this step_index; used by load-earlier paging.",
        },
        step_index: {
          type: "integer",
          description: "Required for action=step_detail.",
        },
        job_id: {
          type: "string",
          description: "Required for action=executor_detail.",
        },
      },
      required: ["action"],
    },
    _meta: { ui: { visibility: ["model", "app"] } },
  },
];

/** Resolve once per call so every handler sees the same panel binding. */
function toolCallContext(args: Dict, meta: Dict): ToolCallContext {
  const { explicit: explicitConversationId, host: hostMetaConversationId } =
    resolvePanelSession(args, meta);
  return {
    explicitConversationId,
    hostConversationId: hostMetaConversationId,
    requestedConversationId: explicitConversationId ?? hostMetaConversationId,
  };
}

/** Dispatch one tool call to the model or app handler family. */
export async function callTool(
  host: ToolHost,
  name: string,
  args: Dict,
  meta: Dict = {},
): Promise<any> {
  const context = toolCallContext(args, meta);
  if (MODEL_TOOL_NAMES.has(name)) {
    return dispatchModelTool(host, name, args, context);
  }
  if (APP_TOOL_NAMES.has(name)) {
    return dispatchAppTool(host, name, args, context);
  }
  throw new Error(`Unknown tool: ${name}`);
}
