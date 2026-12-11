/**
 * Live tab titles for the Antigravity aux pane.
 *
 * The running/error badges mirror the Daemon state, so a collapsed pane still
 * tells the user whether work is in flight or needs attention.
 */

export const RUNNING_TITLE_PREFIX = "⚡ ";
export const ERROR_TITLE_PREFIX = "🔴 ";
export const DEFAULT_TAB_TITLE = "Agent Flow";

function base(title: string | null | undefined): string {
  const trimmed = typeof title === "string" ? title.trim() : "";
  return trimmed || DEFAULT_TAB_TITLE;
}

export function runningTabTitle(running: number, title?: string | null): string {
  return running > 0 ? `${RUNNING_TITLE_PREFIX}${base(title)}` : base(title);
}

export function errorTabTitle(failed: number, title?: string | null): string {
  return failed > 0 ? `${ERROR_TITLE_PREFIX}${base(title)}` : base(title);
}
