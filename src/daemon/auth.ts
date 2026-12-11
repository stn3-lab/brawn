// Loopback request authentication and browser session bootstrap.

import * as crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export const SESSION_COOKIE_NAME = "geminiron_session";
export const SESSION_COOKIE_HEADER = `${SESSION_COOKIE_NAME}=`;
export const DAEMON_TOKEN_HEADER = "x-geminiron-token";
export const SIDECAR_TOKEN_HEADER = "x-sidecar-token";

export interface DaemonAuthOptions {
  token: string;
  sidecarToken?: string | null;
}

function headerValue(
  headers: IncomingMessage["headers"],
  name: string,
): string {
  const lower = name.toLowerCase();
  const direct = headers[lower];
  if (direct !== undefined) {
    if (Array.isArray(direct)) return direct[0]?.trim() ?? "";
    return typeof direct === "string" ? direct.trim() : "";
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (Array.isArray(value)) return value[0]?.trim() ?? "";
    return typeof value === "string" ? value.trim() : "";
  }
  return "";
}

function digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

/** Compare two tokens without leaking length or prefix timing. */
export function constantTimeTokenEqual(left: string, right: string): boolean {
  if (!left || !right) return false;
  return crypto.timingSafeEqual(digest(left), digest(right));
}

export function parseCookies(req: IncomingMessage): Record<string, string> {
  const raw = headerValue(req.headers, "cookie");
  const cookies: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`;
}

export function readSessionCookie(req: IncomingMessage): string {
  return parseCookies(req)[SESSION_COOKIE_NAME] ?? "";
}

/** Bearer, daemon header, query token, or session cookie. */
export function presentedDaemonToken(
  req: IncomingMessage,
  url: URL,
): string {
  const authorization = headerValue(req.headers, "authorization");
  if (/^bearer\s+/i.test(authorization)) {
    return authorization.replace(/^bearer\s+/i, "").trim();
  }
  const headerToken = headerValue(req.headers, DAEMON_TOKEN_HEADER);
  if (headerToken) return headerToken;
  const queryToken = url.searchParams.get("token");
  if (queryToken) return queryToken;
  return readSessionCookie(req);
}

export function presentedSidecarToken(
  req: IncomingMessage,
  url: URL,
): string {
  const headerToken = headerValue(req.headers, SIDECAR_TOKEN_HEADER);
  if (headerToken) return headerToken;
  // The sidecar frontend may authenticate its SSE stream by query parameter.
  return url.searchParams.get("token") ?? "";
}

function tokenMatches(candidate: string, expected: string | null | undefined): boolean {
  if (!candidate || !expected) return false;
  return constantTimeTokenEqual(candidate, expected);
}

/** True when the request carries either a Daemon or Sidecar UI token. */
export function isAuthorizedRequest(
  req: IncomingMessage,
  url: URL,
  options: DaemonAuthOptions,
): boolean {
  // The HttpOnly session cookie may hold either the daemon token (standalone
  // bootstrap) or the sidecar UI token (sidecar bootstrap).
  const cookieToken = readSessionCookie(req);
  if (
    tokenMatches(cookieToken, options.token) ||
    tokenMatches(cookieToken, options.sidecarToken)
  ) {
    return true;
  }
  const daemon = presentedDaemonToken(req, url);
  if (tokenMatches(daemon, options.token)) return true;
  const sidecar = presentedSidecarToken(req, url);
  return tokenMatches(sidecar, options.sidecarToken);
}

/** Accept IPv4, IPv6, and IPv4-mapped loopback addresses only. */
export function isLoopbackAddress(address: string | undefined | null): boolean {
  if (!address) return false;
  const value = address.toLowerCase();
  return (
    value === "127.0.0.1" ||
    value === "::1" ||
    value === "::ffff:127.0.0.1" ||
    value.startsWith("127.")
  );
}

/** Build the query-preserving redirect target that drops only `token`. */
export function tokenStrippedLocation(url: URL): string {
  const params = new URLSearchParams(url.searchParams);
  params.delete("token");
  const query = params.toString();
  return query ? `${url.pathname}?${query}` : url.pathname;
}

/**
 * Upgrade a browser `?token=` visit into an HttpOnly session cookie.
 * Returns true when the response was already written.
 */
export function handleBrowserSessionBootstrap(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: DaemonAuthOptions,
): boolean {
  if (req.method !== "GET" || url.pathname !== "/") return false;
  const candidate = url.searchParams.get("token");
  if (!candidate) return false;
  const valid =
    tokenMatches(candidate, options.token) ||
    tokenMatches(candidate, options.sidecarToken);
  if (!valid) return false;
  res.setHeader("Set-Cookie", sessionCookie(candidate));
  res.setHeader("Location", tokenStrippedLocation(url));
  res.statusCode = 302;
  res.end();
  return true;
}
