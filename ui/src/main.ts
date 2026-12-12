/**
 * GeminIron entry point — thin facade.
 *
 * The implementation lives in `./app/`, organized by responsibility:
 *
 *   boot.ts               HTTP connect, conversation adoption and the boot sequence
 *   shell.ts              the shared HTTP client, `#app` mount point, readers
 *   state.ts              the UI state singleton + project/batch/job selection
 *   normalize.ts          dashboard payload normalization (jobs/telemetry/diffs)
 *   normalizeDashboard.ts batch/project/capability projection
 *   markup.ts             inline stage + detail drawer markup builders
 *   stage.ts              shell mount, orb reconciliation, banner + focus/scroll
 *   render.ts             render/refresh, detail drawer and the repaint channel
 *   transport.ts          dashboard commit and slow reconciliation polling
 *   session.ts            cockpit session application, live updates, and side-panel view
 *   actions.ts            job actions, drawer, retry, cross-review, root routing
 *
 * `main.ts` itself stays a thin entry: it starts the app and re-exports the
 * public symbols, so existing imports keep working unchanged.
 */

import { boot } from "./app/boot";

export type { OrbSize } from "thinking-orbs/engine";


export { boot } from "./app/boot";
export { requestCrossReview, requestJobAction } from "./app/actions";
export { commitDashboard, fetchDashboard, looksLikeDashboard } from "./app/transport";
export {
  applyCockpitSession,
  cockpitRequestArgs,
  fetchCockpitState,
  scheduleCockpitPolling,
  selectPanelSession,
} from "./app/session";
export { render, refreshView, syncDrawerClass } from "./app/render";
export { graph } from "./app/state";
export { normalizeDashboard } from "./app/normalizeDashboard";
export { normalizeJob } from "./app/normalize";
export { state } from "./app/state";

void boot();
