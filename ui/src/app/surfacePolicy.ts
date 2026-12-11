/**
 * Dashboard polling surface policy.
 *
 * The side panel owns a rich cockpit surface. A transient `app_job_action`
 * failure must never let a side-panel refresh accept an `inline` surface from a
 * response, because that permanently replaces the Cockpit with the batch graph.
 */

import type { AppSurface, DashboardToolName } from "./shell";

/** Pick an alternate tool after a failed poll. */
export function fallbackDashboardTool(
  pollTool: DashboardToolName,
): DashboardToolName {
  return pollTool === "app_job_action_refresh"
    ? "app_get_dashboard_state"
    : "app_job_action_refresh";
}

/** A side-panel surface can never be downgraded by a response payload. */
export function commitDashboardSurface(
  current: AppSurface,
  incoming: AppSurface | null,
): AppSurface {
  if (!incoming) return current;
  if (current === "side_panel" && incoming === "inline") return current;
  return incoming;
}
