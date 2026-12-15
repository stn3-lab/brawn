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
  let patchProvider: string | null = null;
  let patchModel: string | null =
    options.model && options.model.trim() ? options.model.trim() : null;
  let patchReasoningEffort: string | null = options.reasoningEffort ?? null;
  const hasExplicitEffort =
    typeof patchReasoningEffort === "string" &&
    patchReasoningEffort.trim().length > 0 &&
    patchReasoningEffort.trim().toLowerCase() !== "inherit";

  const hasDshHomeContext =
    options.env === undefined ||
    options.env === process.env ||
    dsh.hasDshHomeEnv(env);

  if (profile === "headless" && !extraPatch && hasDshHomeContext) {
    const headlessConfig = dsh.readDshProfileAgentDefaultModel("headless", {
      env,
    });
    if (!headlessConfig) {
      const desktopConfig = dsh.readDshProfileAgentDefaultModel("desktop", {
        env,
      });
      if (desktopConfig) {
        if (!patchModel) {
          patchProvider = desktopConfig.provider;
          patchModel = desktopConfig.model;
          if (!hasExplicitEffort && desktopConfig.reasoningEffort) {
            patchReasoningEffort = desktopConfig.reasoningEffort;
          }
        } else {
          const parsed = dsh.parseDshModel(patchModel);
          if (parsed && !parsed.provider && desktopConfig.provider) {
            patchModel = `${desktopConfig.provider}::${parsed.model}`;
          }
        }
      }
    }
  }

  const effectiveModel =
    patchProvider && patchModel && !patchModel.includes("::")
      ? `${patchProvider}::${patchModel}`
      : patchModel;

  if (
    effectiveModel ||
    patchProvider ||
    (patchReasoningEffort && patchReasoningEffort !== "inherit")
  ) {
    const patchPath = path.join(path.dirname(options.lastMsgPath), "dsh-model-patch.yml");
    if (
      dsh.writeDshModelPatch(
        patchPath,
        effectiveModel,
        patchReasoningEffort,
        effectiveModel ? null : patchProvider,
      )
    ) {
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
    const common = dsh.resolveGitCommonDir(options.effectiveCwd, env);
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

  extractResult(stdoutPath: string, lastMsgPath: string): ExecutorResult {
    const result = dsh.extractDshResultDetailed(stdoutPath, lastMsgPath);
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
