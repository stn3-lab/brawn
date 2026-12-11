// Window/Language Server scope identities used for per-window isolation.

/** A scope key that identifies a concrete window/LS instance. */
export function isKnownWindowScopeKey(scopeKey: unknown): boolean {
  if (typeof scopeKey !== "string") return false;
  const key = scopeKey.trim();
  if (!key || key === "ls:unknown" || key.startsWith("project:")) return false;
  return /^ls:(\d+|unknown):\d+$/.test(key) || /^pid:\d+$/.test(key);
}

/** Numeric LS/window pid encoded in a scope key, when present. */
export function scopeKeyPid(scopeKey: unknown): number | null {
  if (!isKnownWindowScopeKey(scopeKey)) return null;
  const match = String(scopeKey)
    .trim()
    .match(/^(?:ls|pid):(\d+)(?::\d+)?$/);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}
