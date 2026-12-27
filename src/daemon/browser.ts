// Safe, non-blocking browser opener for the standalone Daemon.
//
// The URL carries the Daemon bearer token, so it is passed as a single argv
// entry and never shell-interpolated. Tests and CI never launch a real browser:
// the injectable opener in `CreateDaemonServerDeps` stays authoritative.

import { spawn } from "node:child_process";

/** Env truthiness shared by CI/VITEST-style flags. */
function envFlag(value: string | undefined): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized !== "" &&
    normalized !== "0" &&
    normalized !== "false" &&
    normalized !== "no" &&
    normalized !== "off"
  );
}

/** Test/CI environments where a real browser launch must be suppressed. */
export function browserOpenSuppressed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.BRAWN_NO_BROWSER_OPEN === "1") return true;
  if (env.NODE_ENV === "test") return true;
  if (envFlag(env.CI)) return true;
  return envFlag(env.VITEST);
}

/**
 * Accept only an authenticated-style local cockpit URL.
 *
 * The Daemon binds `127.0.0.1`, so anything else (file:, https:, credential
 * URLs, remote hosts) must never reach the platform opener.
 */
export function isLoopbackPanelUrl(url: unknown): boolean {
  if (typeof url !== "string" || url.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost") return false;
  const port = Number(parsed.port);
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

/**
 * Platform command for opening one URL.
 *
 * macOS uses `open`, Linux `xdg-open`, and Windows routes through `cmd /c
 * start "" <url>`; the empty title argument keeps `start` from treating the
 * URL as a window title.
 */
export function browserOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "darwin") {
    return { command: "open", args: [url] };
  }
  if (platform === "win32") {
    return { command: "cmd", args: ["/c", "start", "", url] };
  }
  return { command: "xdg-open", args: [url] };
}

/**
 * Launch the detached opener. Failures are silent by design.
 *
 * Returns false (and never spawns) for anything but a loopback cockpit URL.
 */
export function openBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: typeof spawn = spawn,
): boolean {
  if (!isLoopbackPanelUrl(url)) return false;
  const { command, args } = browserOpenCommand(url, platform);
  try {
    const child = spawnImpl(command, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    // A missing opener must never crash the Daemon.
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Authenticated local cockpit URL with optional conversation & host deep-link params. */
export function daemonPanelUrl(
  port: number,
  token: string,
  options?: { conversationId?: string | null; host?: string | null },
): string {
  const params = [`token=${encodeURIComponent(token)}`];
  const conversationId =
    typeof options?.conversationId === "string" ? options.conversationId.trim() : "";
  if (conversationId) {
    params.push(`conversation_id=${encodeURIComponent(conversationId)}`);
  }
  const host = typeof options?.host === "string" ? options.host.trim() : "";
  if (host) {
    params.push(`host=${encodeURIComponent(host)}`);
  }
  return `http://127.0.0.1:${port}/?${params.join("&")}`;
}
