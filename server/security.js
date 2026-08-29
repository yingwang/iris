import { timingSafeEqual } from "node:crypto";

export const WS_TOKEN_COOKIE = "iris_ws_token";

function splitHeader(value) {
  return typeof value === "string" ? value.split(",", 1)[0].trim() : "";
}

function loopbackHostname(hostname) {
  const value = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return value === "localhost" || value === "127.0.0.1" || value === "::1";
}

function configuredOrigins(value = process.env.IRIS_ALLOWED_ORIGINS || "") {
  return new Set(
    value
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  );
}

/**
 * Accept only the page that served this websocket. Iris listens on loopback,
 * so matching an arbitrary Host header is not enough: that would permit DNS
 * rebinding. Non-loopback deployments must opt in with
 * IRIS_ALLOWED_ORIGINS=https://iris.example.
 */
export function isAllowedWebSocketOrigin(headers, allowed = configuredOrigins()) {
  const rawOrigin = splitHeader(headers?.origin);
  const rawHost = splitHeader(headers?.host);
  if (!rawOrigin || !rawHost) return false;

  let origin;
  try {
    origin = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (origin.protocol !== "http:" && origin.protocol !== "https:") return false;
  if (allowed.has(origin.origin)) return true;
  return loopbackHostname(origin.hostname) && origin.host === rawHost.toLowerCase();
}

export function parseCookies(header) {
  const cookies = new Map();
  if (typeof header !== "string") return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name) cookies.set(name, value);
  }
  return cookies;
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function hasValidWebSocketToken(headers, expectedToken) {
  const supplied = parseCookies(headers?.cookie).get(WS_TOKEN_COOKIE);
  return constantTimeEqual(supplied, expectedToken);
}

export function websocketCookie(token) {
  return `${WS_TOKEN_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`;
}

/** Only seed/refresh the cookie from a direct or same-site page request. */
export function mayIssueWebSocketCookie(headers) {
  const fetchSite = splitHeader(headers?.["sec-fetch-site"]).toLowerCase();
  if (fetchSite && !["none", "same-origin", "same-site"].includes(fetchSite)) {
    return false;
  }
  const origin = splitHeader(headers?.origin);
  return !origin || isAllowedWebSocketOrigin(headers);
}

