import { test } from "vitest";
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  constantTimeTokenEqual,
  cookieMutationViolation,
  handleBrowserSessionBootstrap,
  isAuthorizedRequest,
  parseCookies,
  presentedDaemonToken,
  presentedSidecarToken,
  sessionCookie,
  tokenStrippedLocation,
} from "./auth";

function request(
  headers: Record<string, string> = {},
  url = "/api/health",
  method = "GET",
): IncomingMessage {
  return {
    headers,
    url,
    method,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
}

interface CapturedResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  ended: boolean;
}

function response(): { res: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = {
    statusCode: 200,
    headers: {},
    body: "",
    ended: false,
  };
  const res = {
    get statusCode(): number {
      return captured.statusCode;
    },
    set statusCode(value: number) {
      captured.statusCode = value;
    },
    setHeader(name: string, value: string): void {
      captured.headers[name.toLowerCase()] = value;
    },
    end(body?: string): void {
      captured.body = body ?? "";
      captured.ended = true;
    },
  } as unknown as ServerResponse;
  return { res, captured };
}

const AUTH = { token: "daemon-token", sidecarToken: "sidecar-token" };

test("accepts bearer, daemon header, query, cookie, and sidecar tokens", () => {
  const url = new URL("http://127.0.0.1/api/tasks");
  assert.equal(
    isAuthorizedRequest(request({ authorization: "Bearer daemon-token" }), url, AUTH),
    true,
  );
  assert.equal(
    isAuthorizedRequest(request({ "x-geminiron-token": "daemon-token" }), url, AUTH),
    true,
  );
  assert.equal(
    isAuthorizedRequest(request({ Authorization: "Bearer daemon-token" }), url, AUTH),
    true,
  );
  assert.equal(
    isAuthorizedRequest(request({}, "/api/tasks?token=daemon-token"), new URL("http://127.0.0.1/api/tasks?token=daemon-token"), AUTH),
    true,
  );
  assert.equal(
    isAuthorizedRequest(
      request({ cookie: "other=1; geminiron_session=daemon-token" }),
      url,
      AUTH,
    ),
    true,
  );
  assert.equal(
    isAuthorizedRequest(request({ "x-sidecar-token": "sidecar-token" }), url, AUTH),
    true,
  );
  assert.equal(
    isAuthorizedRequest(
      request({ "x-sidecar-token": "sidecar-token" }),
      new URL("http://127.0.0.1/api/events?token=sidecar-token"),
      AUTH,
    ),
    true,
  );
  assert.equal(
    isAuthorizedRequest(
      request({ "x-geminiron-token": "sidecar-token" }),
      url,
      AUTH,
    ),
    false,
  );
});

test("rejects missing, malformed, and prefix-sharing tokens", () => {
  const url = new URL("http://127.0.0.1/api/tasks");
  assert.equal(isAuthorizedRequest(request(), url, AUTH), false);
  assert.equal(
    isAuthorizedRequest(request({ authorization: "Bearer daemon-token-extra" }), url, AUTH),
    false,
  );
  assert.equal(
    isAuthorizedRequest(request({ authorization: "Basic daemon-token" }), url, AUTH),
    false,
  );
  assert.equal(
    isAuthorizedRequest(request({ cookie: "geminiron_session=wrong" }), url, AUTH),
    false,
  );
  assert.equal(constantTimeTokenEqual("short", "a-much-longer-token"), false);
  assert.equal(constantTimeTokenEqual("same", "same"), true);
  assert.equal(constantTimeTokenEqual("", ""), false);
});

test("parses cookies and presents the expected token precedence", () => {
  const req = request({
    authorization: "Bearer header-token",
    "x-geminiron-token": "second",
    cookie: "geminiron_session=cookie-token",
  });
  assert.deepEqual(parseCookies(req), { geminiron_session: "cookie-token" });
  assert.equal(presentedDaemonToken(req, new URL("http://127.0.0.1/")), "header-token");
  const sidecar = request({ "x-sidecar-token": "side-token" });
  assert.equal(
    presentedSidecarToken(sidecar, new URL("http://127.0.0.1/")),
    "side-token",
  );
});

test("browser token bootstrap sets an HttpOnly cookie and preserves other params", () => {
  const { res, captured } = response();
  const url = new URL(
    "http://127.0.0.1/?token=daemon-token&conversationId=c-1&project_root=%2Ftmp%2Fp&batch_id=b-1",
  );
  const handled = handleBrowserSessionBootstrap(
    request({}, url.href, "GET"),
    res,
    url,
    AUTH,
    "standalone",
  );
  assert.equal(handled, "redirected");
  assert.equal(captured.statusCode, 302);
  assert.equal(
    captured.headers["set-cookie"],
    "geminiron_session=daemon-token; HttpOnly; SameSite=Strict; Path=/",
  );
  assert.equal(
    captured.headers.location,
    "/?conversationId=c-1&project_root=%2Ftmp%2Fp&batch_id=b-1",
  );
  assert.equal(tokenStrippedLocation(new URL("http://x/?token=t")), "/");
  assert.equal(sessionCookie("t"), "geminiron_session=t; HttpOnly; SameSite=Strict; Path=/");
});

test("browser bootstrap ignores invalid tokens and non-bootstrap routes", () => {
  const invalid = response();
  assert.equal(
    handleBrowserSessionBootstrap(
      request({}, "/?token=wrong", "GET"),
      invalid.res,
      new URL("http://127.0.0.1/?token=wrong"),
      AUTH,
    ),
    "none",
  );
  assert.equal(invalid.captured.ended, false);

  const missing = response();
  assert.equal(
    handleBrowserSessionBootstrap(
      request({}, "/", "GET"),
      missing.res,
      new URL("http://127.0.0.1/"),
      AUTH,
    ),
    "none",
  );

  const post = response();
  assert.equal(
    handleBrowserSessionBootstrap(
      request({}, "/?token=daemon-token", "POST"),
      post.res,
      new URL("http://127.0.0.1/?token=daemon-token"),
      AUTH,
    ),
    "none",
  );
});

test("sidecar bootstrap never redirects and keeps the token in the URL", () => {
  const { res, captured } = response();
  assert.equal(
    handleBrowserSessionBootstrap(
      request({}, "/?token=sidecar-token&conversationId=c-1", "GET"),
      res,
      new URL("http://127.0.0.1/?token=sidecar-token&conversationId=c-1"),
      AUTH,
      "sidecar",
    ),
    "cookie",
  );
  assert.equal(captured.statusCode, 200, "the HTML response stays 200");
  assert.equal(captured.ended, false, "the static route must serve the document");
  assert.equal(
    captured.headers["set-cookie"],
    "geminiron_session=sidecar-token; HttpOnly; SameSite=Strict; Path=/",
  );
  assert.equal(captured.headers.location, undefined);
  assert.equal(
    isAuthorizedRequest(
      request({ cookie: "geminiron_session=sidecar-token" }),
      new URL("http://127.0.0.1/api/events"),
      AUTH,
    ),
    true,
  );
  // A sidecar token handed to a standalone daemon is still not stripped: it is
  // the UI token the iframe's preload must keep reading.
  const mixed = response();
  assert.equal(
    handleBrowserSessionBootstrap(
      request({}, "/?token=sidecar-token", "GET"),
      mixed.res,
      new URL("http://127.0.0.1/?token=sidecar-token"),
      AUTH,
      "standalone",
    ),
    "cookie",
  );
  assert.equal(mixed.captured.statusCode, 200);
  assert.equal(mixed.captured.headers.location, undefined);
});

function cookieRequest(
  headers: Record<string, string>,
  method = "POST",
  port = 43100,
): IncomingMessage {
  const req = request(headers, "/api/settings", method) as IncomingMessage & {
    socket: { remoteAddress: string; localPort: number };
  };
  req.socket.localPort = port;
  return req;
}

test("cookie mutations require JSON, same-origin, and same-origin fetch metadata", () => {
  const cookie = "geminiron_session=daemon-token";
  const allowed = {
    cookie,
    "content-type": "application/json; charset=utf-8",
    origin: "http://127.0.0.1:43100",
    "sec-fetch-site": "same-origin",
  };
  assert.equal(cookieMutationViolation(cookieRequest(allowed), AUTH), null);

  assert.equal(
    cookieMutationViolation(
      cookieRequest({ ...allowed, "content-type": "text/plain" }),
      AUTH,
    )?.status,
    415,
  );
  assert.equal(
    cookieMutationViolation(
      cookieRequest({ cookie, origin: allowed.origin, "sec-fetch-site": "same-origin" }),
      AUTH,
    )?.status,
    415,
  );
  assert.equal(
    cookieMutationViolation(
      cookieRequest({ ...allowed, origin: "http://127.0.0.1:3000" }),
      AUTH,
    )?.status,
    403,
  );
  assert.equal(
    cookieMutationViolation(
      cookieRequest({ ...allowed, "sec-fetch-site": "same-site" }),
      AUTH,
    )?.status,
    403,
  );
  assert.equal(
    cookieMutationViolation(
      cookieRequest({ ...allowed, "sec-fetch-site": "cross-site" }),
      AUTH,
    )?.status,
    403,
  );
  // A browser cannot attach an explicit header token cross-origin.
  assert.equal(
    cookieMutationViolation(
      cookieRequest({ cookie, "content-type": "text/plain", "x-sidecar-token": "sidecar-token" }),
      AUTH,
    ),
    null,
  );
  assert.equal(
    cookieMutationViolation(
      cookieRequest({ cookie, "content-type": "text/plain", authorization: "Bearer daemon-token" }),
      AUTH,
    ),
    null,
  );
  // Invalid header tokens do not upgrade a cookie request.
  assert.equal(
    cookieMutationViolation(
      cookieRequest({ ...allowed, "content-type": "text/plain", authorization: "Bearer wrong" }),
      AUTH,
    )?.status,
    415,
  );
});
