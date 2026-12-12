// Managed sidebar status prefixes shared by the Antigravity adapter.

export const SIDEBAR_RUNNING_PREFIX = "⚡ ";
export const SIDEBAR_ATTENTION_PREFIX = "🔴 ";
export const SIDEBAR_BELL_PREFIX = "🔔 ";

/**
 * Strip one managed status prefix. Hosts may normalize the emoji with a
 * variation selector, so both selector variants must strip identically.
 */
const MANAGED_PREFIX_RE = /^(?:⚡|🔴|🔔)[\uFE0E\uFE0F]?\s+/;

export function stripManagedPrefix(title: string): string {
  return String(title ?? "").replace(MANAGED_PREFIX_RE, "");
}
