/**
 * Live tab titles for the Antigravity aux pane.
 *
 * The running/error badges mirror the Daemon state, so a collapsed pane still
 * tells the user whether work is in flight or needs attention. The product
 * brand leads every title; the session title is secondary context.
 */

export const DEFAULT_TAB_TITLE = "GeminIron";

function base(title: string | null | undefined): string {
  const trimmed = typeof title === "string" ? title.trim() : "";
  if (!trimmed || trimmed === DEFAULT_TAB_TITLE) return DEFAULT_TAB_TITLE;
  return `${DEFAULT_TAB_TITLE} · ${trimmed}`;
}

export function runningTabTitle(running: number, title?: string | null): string {
  const label = base(title);
  return running > 0 ? `${label} (${running} running)` : label;
}

export function errorTabTitle(failed: number, title?: string | null): string {
  const label = base(title);
  return failed > 0 ? `${label} (${failed} failed)` : label;
}
