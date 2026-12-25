// DeepSeek Harness (`dsh`) executor adapter.
//
// Reuses the discovery/overlay helpers in `src/jobs/dsh.ts`; only command
// construction and the result bridge live here.

import * as fs from "node:fs";
import * as path from "node:path";

import * as dsh from "../dsh";
import type { EnvironmentCapabilities } from "../capabilities";
import type {
  ExecutorAdapter,
  ExecutorCommandOptions,
  ExecutorResult,
} from "./types";

/** Actionable, product-facing error when the `dsh` CLI cannot be found. */
function missingDshMessage(): string {
  return (
    "Cannot start DeepSeek Harness jobs because the `dsh` CLI was not found on PATH. " +
    "Install it (install DeepSeek Harness, or set BRAWN_DSH_BIN / DSH_BIN), then restart Antigravity. " +
    "Brawn's Context & Usage monitor and dashboard still work standalone without external CLIs."
  );
}

function buildCommand(
  options: ExecutorCommandOptions,
  resumeSessionId: string | null,
): [string[], string | null] {
  const env = options.env ?? process.env;
  const dshBin = dsh.resolveDshBin({ env }) || "dsh";
  const profile = dsh.resolveDshProfile({ env });
  const cmd = [dshBin, "--profile", profile];

  const extraPatch = dsh.resolveDshPatch({ env });
  const requestedModel: string | null =
    options.model && options.model.trim() ? options.model.trim() : null;
  const requestedProvider = requestedModel ? dsh.parseDshModel(requestedModel)?.provider ?? null : null;
  let patchReasoningEffort: string | null = options.reasoningEffort ?? null;
  let patchModel: string | null = requestedModel;
  let patchProvider: string | null = requestedProvider;
  const needsEffortAnchor =
    Boolean(patchReasoningEffort) &&
    patchReasoningEffort !== "inherit" &&
    requestedModel === null &&
    !patchModel;
  if ((requestedModel !== null && requestedProvider === null) || needsEffortAnchor) {
    const profileModel = dsh.readDshProfileAgentDefaultModel(profile, { env });
    if (requestedModel !== null && requestedProvider === null) {
      patchProvider = profileModel?.provider ?? null;
    } else {
      patchModel = profileModel?.model ?? null;
      patchProvider = profileModel?.provider ?? null;
      if (patchProvider === null || patchModel === null) {
        patchReasoningEffort = null;
      }
    }
  }
  if (patchReasoningEffort && patchReasoningEffort !== "inherit" && patchModel) {
    const modelName = dsh.parseDshModel(patchModel)?.model ?? patchModel;
    patchReasoningEffort = dsh.resolveDshModelReasoningEffort(
      profile,
      modelName,
      patchReasoningEffort,
      { env, role: options.role },
    );
  }
  if (requestedModel === null && patchReasoningEffort === null) {
    patchModel = null;
    patchProvider = null;
  }
  if (
    patchModel ||
    (patchReasoningEffort && patchReasoningEffort !== "inherit")
  ) {
    const patchPath = path.join(path.dirname(options.lastMsgPath), "dsh-model-patch.yml");
    if (dsh.writeDshModelPatch(patchPath, patchModel, patchReasoningEffort, patchProvider)) {
      cmd.push("--patch", patchPath);
    }
  }
  if (extraPatch) {
    cmd.push("--patch", extraPatch);
  }

  cmd.push(
    "--json",
    "--permission-mode",
    options.mode === "read_only" ? "read-only" : "workspace-write",
    "--approval-policy",
    "never",
  );

  if (resumeSessionId) {
    cmd.push("--session-id", resumeSessionId);
  }

  if (options.mode === "workspace_write") {
    const addDirs = new Set<string>();
    const common =
      options.gitCommonDir !== undefined
        ? options.gitCommonDir
        : dsh.resolveGitCommonDir(options.effectiveCwd, env);
    if (common) {
      addDirs.add(common);
    }
    if (options.worktreePath && options.worktreePath !== options.effectiveCwd) {
      try {
        if (fs.existsSync(options.worktreePath)) {
          addDirs.add(fs.realpathSync.native(options.worktreePath).replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, ""));
        }
      } catch {
        // A missing/inaccessible worktree is left to the job's own error path.
      }
    }
    for (const dir of addDirs) {
      cmd.push("--add-dir", dir);
    }
  }

  cmd.push("-");
  return [cmd, options.prompt];
}

export const dshAdapter: ExecutorAdapter = {
  name: "dsh",
  label: "DeepSeek Harness",
  cli: "dsh",
  installHint: "install DeepSeek Harness, or set BRAWN_DSH_BIN / DSH_BIN",

  buildCommand(options: ExecutorCommandOptions): [string[], string | null] {
    return buildCommand(options, null);
  },

  buildResumeCommand(
    options: ExecutorCommandOptions,
    resumeSessionId: string,
  ): [string[], string | null] {
    return buildCommand(options, resumeSessionId);
  },

  buildEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return base;
  },

  isAvailable(capabilities: EnvironmentCapabilities): boolean {
    return Boolean(capabilities.dsh);
  },

  extractResult(
    stdoutPath: string,
    lastMsgPath: string,
    preloadedRaw?: string,
  ): ExecutorResult {
    const result = dsh.extractDshResultDetailed(stdoutPath, lastMsgPath, preloadedRaw);
    return {
      sessionId: result.sessionId,
      failed: result.failed,
      failureReason: result.failureReason,
    };
  },

  missingMessage(): string {
    return missingDshMessage();
  },
};
