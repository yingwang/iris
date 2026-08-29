import assert from "node:assert/strict";
import test from "node:test";

import {
  WS_TOKEN_COOKIE,
  hasValidWebSocketToken,
  isAllowedWebSocketOrigin,
  mayIssueWebSocketCookie,
  parseCookies,
  websocketCookie,
} from "../../server/security.js";

test("websocket origin is restricted to the serving loopback origin", () => {
  assert.equal(
    isAllowedWebSocketOrigin({ origin: "http://localhost:3000", host: "localhost:3000" }),
    true,
  );
  assert.equal(
    isAllowedWebSocketOrigin({ origin: "http://evil.example", host: "localhost:3000" }),
    false,
  );
  assert.equal(
    isAllowedWebSocketOrigin({ origin: "http://127.0.0.1:3000", host: "localhost:3000" }),
    false,
  );
  assert.equal(isAllowedWebSocketOrigin({ host: "localhost:3000" }), false);
});

test("explicit non-loopback origins must be allowlisted", () => {
  const allowed = new Set(["https://iris.example"]);
  assert.equal(
    isAllowedWebSocketOrigin(
      { origin: "https://iris.example", host: "internal:3000" },
      allowed,
    ),
    true,
  );
  assert.equal(
    isAllowedWebSocketOrigin(
      { origin: "https://other.example", host: "internal:3000" },
      allowed,
    ),
    false,
  );
});

test("websocket token uses an HttpOnly strict cookie and constant-time validation", () => {
  const token = "test-token";
  const header = websocketCookie(token);
  assert.match(header, new RegExp(`^${WS_TOKEN_COOKIE}=${token};`));
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Strict/);
  assert.equal(parseCookies(`${header}; another=value`).get(WS_TOKEN_COOKIE), token);
  assert.equal(hasValidWebSocketToken({ cookie: header }, token), true);
  assert.equal(hasValidWebSocketToken({ cookie: header }, "wrong"), false);
  assert.equal(hasValidWebSocketToken({}, token), false);
});

test("cross-site fetches cannot seed a websocket cookie", () => {
  assert.equal(mayIssueWebSocketCookie({ "sec-fetch-site": "cross-site" }), false);
  assert.equal(mayIssueWebSocketCookie({ "sec-fetch-site": "same-origin" }), true);
  assert.equal(
    mayIssueWebSocketCookie({
      "sec-fetch-site": "same-origin",
      origin: "http://evil.example",
      host: "localhost:3000",
    }),
    false,
  );
});
