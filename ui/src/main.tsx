/** @jsxImportSource preact */
/**
 * Brawn Side Panel entry point — thin pure-Preact single-root bootstrap.
 *
 * Runtime orchestration lives in `./app/`:
 *   boot.ts     HTTP connect, conversation adoption, and single-root mount
 *   state.ts    UI state singleton, HTTP client, and repaint channel
 *   session.ts  cockpit session application, live updates, and SidePanelView
 */

import { boot } from "./app/boot";
import { sidePanelView } from "./app/session";
import { state } from "./app/state";
import { renderSidePanelRoot } from "./components/SidePanel";

export type { OrbSize } from "thinking-orbs/engine";

export { boot } from "./app/boot";
export {
  applyCockpitSession,
  cockpitRequestArgs,
  fetchCockpitState,
  focusPanelSession,
  scheduleCockpitPolling,
} from "./app/session";
export { state } from "./app/state";

export function render(): void {
  renderSidePanelRoot(sidePanelView(), state.transientResetNonce);
}

export function refreshView(): void {
  renderSidePanelRoot(sidePanelView(), state.transientResetNonce);
}

void boot();
