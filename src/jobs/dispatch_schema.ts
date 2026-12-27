// Shared `zod/mini` dispatch contract (single source of truth for parameter normalization).

import * as z from "zod/mini";

import {
  normalizeMaxConsecutiveErrors,
  normalizeMaxTurns,
} from "../telemetry/limits";
import { isDict, normalizeIdleTimeout, normalizeTimeout } from "./helpers";
import {
  VALID_EXECUTORS,
  VALID_PHASES,
  VALID_ROLES,
  type Dict,
} from "./types";

const optTrimmed = z.pipe(
  z.transform((v) => (typeof v === "string" && v.trim() ? v.trim() : null)),
  z.nullable(z.string()),
);
const optStr = z.pipe(
  z.transform((v) => (v === undefined || v === null ? null : String(v))),
  z.nullable(z.string()),
);

/** Explicit non-"inherit" reasoning effort levels accepted by executors. */
export const reasoningEffortSchema = z.catch(
  z.nullable(z.enum(["low", "medium", "high", "max"])),
  null,
);

const DISPATCH_ALIASES: Record<string, string> = {
  timeout_sec: "timeoutSec",
  idle_timeout_sec: "idleTimeoutSec",
  max_consecutive_errors: "maxConsecutiveErrors",
  max_turns: "maxTurns",
  allowed_paths: "allowedPaths",
  origin_conversation_id: "originConversationId",
  origin_host: "originHost",
  depends_on: "dependsOn",
  resume_session_id: "resumeSessionId",
  use_worktree: "useWorktree",
  reasoning_effort: "reasoningEffort",
  parent_job_id: "parentJobId",
  task_title: "taskTitle",
  batch_id: "batchId",
  assignment_reason: "assignmentReason",
  project_root: "projectRoot",
  project_name: "projectName",
};

export const dispatchOptionsSchema = z.pipe(
  z.transform((raw) => {
    const src = isDict(raw) ? raw : {};
    const out: Dict = { ...src };
    for (const [snake, camel] of Object.entries(DISPATCH_ALIASES)) {
      if (out[camel] === undefined || out[camel] === null) out[camel] = src[snake];
    }
    return out;
  }),
  z.object({
    executor: z.pipe(
      z.transform((v) => (typeof v === "string" && v.trim() ? v.trim().toLowerCase() : undefined)),
      z.optional(
        z.enum(VALID_EXECUTORS, {
          error: (iss) => `Invalid executor '${String(iss.input)}'. Expected one of ${JSON.stringify(VALID_EXECUTORS)}.`,
        }),
      ),
    ),
    profile: optTrimmed,
    prompt: z.pipe(z.transform((v) => (typeof v === "string" ? v : String(v ?? ""))), z.string()),
    role: z.pipe(
      z.transform((v) => v ?? "implementer"),
      z.enum(VALID_ROLES, {
        error: (iss) => `Invalid role '${String(iss.input)}'. Expected one of ${JSON.stringify(VALID_ROLES)}.`,
      }),
    ),
    phase: z.pipe(
      z.transform((v) => v ?? null),
      z.nullable(
        z.enum(VALID_PHASES, {
          error: (iss) => `Invalid phase '${String(iss.input)}'. Expected one of ${JSON.stringify(VALID_PHASES)}.`,
        }),
      ),
    ),
    timeoutSec: z.transform((v) => normalizeTimeout(v as number | null | undefined)),
    idleTimeoutSec: z.transform((v) => normalizeIdleTimeout(v as number | null | undefined)),
    maxConsecutiveErrors: z.transform((v) => normalizeMaxConsecutiveErrors(v as number | null | undefined)),
    maxTurns: z.transform((v) => normalizeMaxTurns(v as number | null | undefined)),
    allowedPaths: z.unknown(),
    originConversationId: optStr,
    originHost: optTrimmed,
    dependsOn: z.pipe(
      z.transform((v) => (v == null ? [] : v)),
      z.pipe(z.array(z.unknown()), z.transform((a) => a.map(String))),
    ),
    resumeSessionId: optStr,
    useWorktree: z.pipe(z.transform((v) => Boolean(v)), z.boolean()),
    model: z.pipe(
      z.transform((v) => (v != null && String(v).trim() !== "" ? String(v) : null)),
      z.nullable(z.string()),
    ),
    reasoningEffort: z.pipe(
      z.transform((v) => (typeof v === "string" ? v.trim().toLowerCase() : "")),
      z.string(),
    ),
    parentJobId: optStr,
    taskTitle: optStr,
    batchId: optStr,
    assignmentReason: optStr,
    projectRoot: optStr,
    projectName: optStr,
    supersedes: z.pipe(
      z.transform((v) => (Array.isArray(v) ? v.map(String) : [])),
      z.array(z.string()),
    ),
  }),
);

export type ParsedDispatchOptions = z.infer<typeof dispatchOptionsSchema>;
