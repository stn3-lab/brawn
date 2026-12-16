/**
 * Brawn Side Panel entry point — thin facade.
 *
 * The implementation lives in `./app/`, organized by responsibility:
 *
 *   boot.ts     HTTP connect, conversation adoption and the boot sequence
 *   shell.ts    the shared HTTP client, `#app` mount point, readers
 *   state.ts    the UI state singleton + session selection
 *   render.ts   Side Panel mount/refresh and the repaint channel
 *   session.ts  cockpit session application, live updates, and side-panel view
 */

import { boot } from "./app/boot";

export type { OrbSize } from "thinking-orbs/engine";

export { boot } from "./app/boot";
export {
  applyCockpitSession,
  cockpitRequestArgs,
  fetchCockpitState,
  focusPanelSession,
  scheduleCockpitPolling,
} from "./app/session";
export { render, refreshView } from "./app/render";
export { state } from "./app/state";

void boot();
