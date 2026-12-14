// Managed sidebar status prefixes shared by the Antigravity adapter.

import type { SidebarTitleStyle } from "../../shared/contracts/cockpit";

export interface SidebarPrefixSet {
  readonly running: string;
  readonly attention: string;
  readonly bell: string;
}

const SIDEBAR_PREFIX_SETS: Record<SidebarTitleStyle, SidebarPrefixSet> = {
  emoji: {
    running: "⚡ ",
    attention: "🔴 ",
    bell: "🔔 ",
  },
  symbols: {
    running: "◉ ",
    attention: "✕ ",
    bell: "◎ ",
  },
};

export function sidebarPrefixes(
  style: SidebarTitleStyle = "emoji",
): SidebarPrefixSet {
  return style === "symbols"
    ? SIDEBAR_PREFIX_SETS.symbols
    : SIDEBAR_PREFIX_SETS.emoji;
}

/**
 * Match one managed status prefix in either `emoji` or `symbols` style so
 * switching styles or disabling decoration cleanly replaces the old prefix
 * without ever stacking two prefixes. Hosts may normalize emoji with a
 * variation selector, so both selector variants strip identically.
 */
const MANAGED_PREFIX_RE = /^(?:(?:⚡|🔴|🔔)[\uFE0E\uFE0F]?|◉|✕|◎)\s+/;

export function extractManagedPrefix(title: string): string {
  const match = MANAGED_PREFIX_RE.exec(String(title ?? ""));
  return match ? match[0] : "";
}

export function stripManagedPrefix(title: string): string {
  return String(title ?? "").replace(MANAGED_PREFIX_RE, "");
}
