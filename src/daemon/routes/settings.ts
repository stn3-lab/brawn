// Settings GET/POST/reset route (/api/settings) and executor usability helper.

import { probeEnvironmentCapabilities } from "../../jobs/capabilities";
import {
  EXECUTOR_NAMES,
  resetUnifiedSettings,
  type ExecutorName,
} from "../../shared/settings";
import { pauseAllActiveOrchestrationSessions } from "../../shared/session_orchestration";
import { syncConversationTitles } from "../sidebar_titles";
import {
  HttpError,
  inputRecord,
  publish,
  readJsonBody,
  sendJson,
  type RouteContext,
} from "./shared";
import type { JobManager } from "../../jobs/jobs";

export async function usableExecutorsForManager(
  manager: JobManager,
  settings = manager.getSettings(),
): Promise<ExecutorName[]> {
  const disabled = new Set<string>(settings.disabled_executors ?? []);
  const capabilities =
    typeof manager.capabilities === "function"
      ? await manager.capabilities()
      : await probeEnvironmentCapabilities({
          env: manager.environment?.() ?? process.env,
          stateDir: manager.stateDir,
          pluginRoot: manager.pluginRoot,
          defaultExecutor: manager.getDefaultExecutor?.() ?? "dsh",
        });
  const capRecord = capabilities as unknown as Record<string, unknown>;
  return EXECUTOR_NAMES.filter(
    (name) => capRecord[name] === true && !disabled.has(name),
  );
}

export async function handleSettings(ctx: RouteContext): Promise<void> {
  const { deps, req, res } = ctx;
  if (req.method === "GET") {
    sendJson(res, 200, deps.manager.getSettings());
    return;
  }
  if (req.method !== "POST" && req.method !== "PATCH") {
    throw new HttpError(405, "method not allowed");
  }
  const body = await readJsonBody(req);
  const options = {
    env: deps.manager.environment?.() ?? process.env,
    pluginRoot: deps.manager.pluginRoot,
  };
  const reset = body.reset === true || body.action === "reset";
  let touchesSidebarTitle = reset;
  let touchesDisabledExecutors = reset;
  if (reset) {
    resetUnifiedSettings(deps.manager.stateDir, options);
  } else {
    const patch = inputRecord(body.settings ?? body.patch ?? body);
    touchesSidebarTitle =
      "sidebar_title_status" in patch || "sidebar_title_style" in patch;
    touchesDisabledExecutors = "disabled_executors" in patch;
    if (touchesDisabledExecutors && typeof deps.manager.capabilities === "function") {
      try {
        await deps.manager.capabilities();
      } catch {
        // Best-effort cache warm before settings validation.
      }
    }
    try {
      deps.manager.updateSettings(patch);
    } catch (error) {
      // A rejected value is user input, not a server fault: surface the
      // validator's message as a 400 so the Settings drawer can show it.
      throw new HttpError(
        400,
        error instanceof Error ? error.message : "invalid settings",
      );
    }
  }
  const settings = deps.manager.getSettings();
  if (touchesDisabledExecutors) {
    try {
      const usable = await usableExecutorsForManager(deps.manager, settings);
      if (usable.length === 0) {
        const pausedIds = pauseAllActiveOrchestrationSessions(
          deps.manager.stateDir,
          options.env,
        );
        for (const cid of pausedIds) {
          publish(
            deps,
            "settings",
            {
              conversation_id: cid,
              orchestration_enabled: false,
              orchestration_explicit: false,
            },
            cid,
          );
        }
      }
    } catch {
      // Best-effort safety pause; settings save already succeeded.
    }
  }
  publish(deps, "settings", settings);
  if (touchesSidebarTitle) {
    void syncConversationTitles(deps.manager, deps.adapter, {
      gapMs: 0,
      flush: true,
    }).catch(() => undefined);
  }
  sendJson(res, 200, { ok: true, settings });
}

