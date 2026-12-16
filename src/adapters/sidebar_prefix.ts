// Managed sidebar status prefixes shared by the Antigravity adapter.

export interface SidebarPrefixSet {
  readonly running: string;
  readonly attention: string;
  readonly bell: string;
}

const SIDEBAR_PREFIXES: SidebarPrefixSet = {
  running: "⚡ ",
  attention: "🔴 ",
  bell: "🔔 ",
};

/** Return the single emoji sidebar prefix set (`⚡ `, `🔴 `, `🔔 `). */
export function sidebarPrefixes(_style?: unknown): SidebarPrefixSet {
  return SIDEBAR_PREFIXES;
}

/**
 * Match one managed status prefix (current emoji set plus legacy `◉/✕/◎`
 * symbols from older installs) so disabling decoration or upgrading cleans up
 * the old prefix without ever stacking two prefixes. Hosts may normalize emoji
 * with a variation selector, so both selector variants strip identically.
 */
const MANAGED_PREFIX_RE = /^(?:(?:⚡|🔴|🔔)[\uFE0E\uFE0F]?|◉|✕|◎)\s+/;

export function extractManagedPrefix(title: string): string {
  const match = MANAGED_PREFIX_RE.exec(String(title ?? ""));
  return match ? match[0] : "";
}

export function stripManagedPrefix(title: string): string {
  return String(title ?? "").replace(MANAGED_PREFIX_RE, "");
}
