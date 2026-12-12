// Loopback request authentication and browser session bootstrap.

import * as crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { DaemonMode } from "./types";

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
  // The sidecar frontend may authenticate its real-time stream by query parameter.
  return url.searchParams.get("token") ?? "";
}

function tokenMatches(candidate: string, expected: string | null | undefined): boolean {
  if (!candidate || !expected) return false;
  return constantTimeTokenEqual(candidate, expected);
}

/** True when the request carries either a Daemon or Sidecar UI token. */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function validHeaderToken(
  req: IncomingMessage,
  options: DaemonAuthOptions,
): boolean {
  const authorization = headerValue(req.headers, "authorization");
  if (/^bearer\s+/i.test(authorization)) {
    if (tokenMatches(authorization.replace(/^bearer\s+/i, "").trim(), options.token)) {
      return true;
    }
  }
  if (tokenMatches(headerValue(req.headers, DAEMON_TOKEN_HEADER), options.token)) {
    return true;
  }
  return tokenMatches(
    headerValue(req.headers, SIDECAR_TOKEN_HEADER),
    options.sidecarToken,
  );
}

function cookieTokenAccepted(
  req: IncomingMessage,
  options: DaemonAuthOptions,
): boolean {
  const cookieToken = readSessionCookie(req);
  return (
    tokenMatches(cookieToken, options.token) ||
    tokenMatches(cookieToken, options.sidecarToken)
  );
}

export interface CookieMutationViolation {
  status: number;
  error: string;
}

/**
 * CSRF defence for cookie-authenticated mutations.
 *
 * Loopback ports are same-site, so `SameSite=Strict` does not stop a page on
 * another 127.0.0.1 port from submitting a simple cross-origin form POST.
 * Explicit header tokens are immune because a browser cannot attach them
 * cross-origin without a preflight.
 */
export function cookieMutationViolation(
  req: IncomingMessage,
  options: DaemonAuthOptions,
): CookieMutationViolation | null {
  const method = String(req.method ?? "GET").toUpperCase();
  if (!MUTATING_METHODS.has(method)) return null;
  if (validHeaderToken(req, options)) return null;
  if (!cookieTokenAccepted(req, options)) return null;

  const contentType = headerValue(req.headers, "content-type");
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return { status: 415, error: "cookie-authenticated mutations require application/json" };
  }

  const origin = headerValue(req.headers, "origin");
  if (origin) {
    const allowed = new Set<string>();
    const host = headerValue(req.headers, "host").toLowerCase();
    if (host) allowed.add(`http://${host}`);
    const localPort = req.socket?.localPort;
    if (typeof localPort === "number" && localPort > 0) {
      allowed.add(`http://127.0.0.1:${localPort}`);
      allowed.add(`http://localhost:${localPort}`);
    }
    const normalized = origin.trim().replace(/\/+$/, "");
    if (!allowed.has(normalized)) {
      return { status: 403, error: "cross-origin cookie mutation rejected" };
    }
  }

  const fetchSite = headerValue(req.headers, "sec-fetch-site").toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return { status: 403, error: "cross-site cookie mutation rejected" };
  }
  return null;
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

export type BrowserSessionBootstrap = "none" | "redirected" | "cookie";

/**
 * Upgrade a browser `?token=` visit into an HttpOnly session cookie.
 *
 * Standalone browser tabs are redirected to the token-free URL. A Sidecar
 * iframe must never be redirected: Antigravity's `preload.js` reads the token
 * from `window.location.search` and `secureFetch` needs it for
 * `X-Sidecar-Token`. Redirecting strips the query string and leaves the panel
 * permanently unauthenticated. In Sidecar mode we therefore keep the URL
 * intact, attach the cookie to the `200` document response, and let the static
 * route serve the HTML.
 */
export function handleBrowserSessionBootstrap(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: DaemonAuthOptions,
  mode: DaemonMode = "standalone",
): BrowserSessionBootstrap {
  if (req.method !== "GET" || url.pathname !== "/") return "none";
  const candidate = url.searchParams.get("token");
  if (!candidate) return "none";
  const valid =
    tokenMatches(candidate, options.token) ||
    tokenMatches(candidate, options.sidecarToken);
  if (!valid) return "none";
  res.setHeader("Set-Cookie", sessionCookie(candidate));
  // A sidecar token must survive in the visible URL. The same applies when a
  // standalone daemon is handed a sidecar UI token (mixed-mode debugging).
  if (mode === "sidecar" || tokenMatches(candidate, options.sidecarToken)) {
    return "cookie";
  }
  res.setHeader("Location", tokenStrippedLocation(url));
  res.statusCode = 302;
  res.end();
  return "redirected";
}
