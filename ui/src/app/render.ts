/**
 * Top-level Side Panel render/refresh and repaint channel registration.
 *
 * `boot.ts` explicitly calls `registerPainter()` once during initialization so
 * lower layers can invalidate the view through `requestFullRender()` /
 * `requestRefresh()` without importing the renderer (which would create a
 * cycle). Registration is idempotent and does not run at module load.
 */

import { sidePanelView } from "./session";
import { root, setPainter } from "./shell";
import { ui } from "./state";
import { SidePanel } from "../sidePanel";

export function render(): void {
  ui.sidePanel?.dispose();
  ui.sidePanel = null;
  root.innerHTML = "";
  ui.sidePanel = new SidePanel(root);
  ui.sidePanel.update(sidePanelView());
}

/** In-place update used by polling and real-time refreshes. */
export function refreshView(): void {
  if (!ui.sidePanel) {
    render();
    return;
  }
  ui.sidePanel.update(sidePanelView());
}

let painterRegistered = false;

/**
 * Register the render invalidation channel exactly once.
 *
 * `requestFullRender()` and `requestRefresh()` from lower layers reach these
 * identical implementations, so state/session never import the renderer.
 * `boot.ts` calls this explicitly during startup; the guard keeps a defensive
 * second call from swapping in a duplicate closure.
 */
export function registerPainter(): void {
  if (painterRegistered) return;
  painterRegistered = true;
  setPainter((mode) => {
    if (mode === "full") render();
    else refreshView();
  });
}
