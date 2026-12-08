// Admin login tokens for the games and apex workers (DEV-27).
// CANONICAL SOURCE - edit here, never in apps/<app>/shared/ (those are generated
// copies produced by `npm run sync:shared`; a CI drift check fails on hand edits).
//
// A login posts { password, turnstileToken } and gets back a short-lived token:
// base64url(JSON {aud, exp}) "." base64url(HMAC-SHA256 of that part). The key
// is ADMIN_TOKEN_KEY, a random value made by scripts/set-admin-token-key.mjs, so
// a token copied out of a browser says nothing about the password.
//
// Everything here fails closed. No ADMIN_TOKEN_KEY, no TURNSTILE_SECRET or no
// ADMIN_SECRET means "Login is not configured." and no admin route opens.
//
// The functions return plain { status, body } results rather than Responses, so
// each worker wraps them in its own JSON helper (games adds CORS headers, apex
// does not).
//
// This module holds no secret. It reads them from env at request time.

export const ADMIN_TOKEN_TTL_SECONDS = 8 * 60 * 60;
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const NOT_CONFIGURED = "Login is not configured.";
export const INCORRECT_PASSWORD = "Incorrect password.";
export const VERIFICATION_FAILED = "Verification check failed.";
export const UNAUTHORIZED = "Unauthorized";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function b64urlEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(text) {
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacB64url(data, key) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
  return b64urlEncode(new Uint8Array(sig));
}

async function sha256Bytes(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

/** Compares two strings in time that depends only on their length. */
export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Compares two passwords through their SHA-256, so neither length leaks. */
async function passwordsMatch(typed, secret) {
  const [x, y] = await Promise.all([sha256Bytes(typed), sha256Bytes(secret)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Signs a token for `aud` ("games" or "apex") that ends ADMIN_TOKEN_TTL_SECONDS from now. */
export async function signAdminToken(aud, key, now = nowSeconds()) {
  const exp = now + ADMIN_TOKEN_TTL_SECONDS;
  const payload = b64urlEncode(encoder.encode(JSON.stringify({ aud, exp })));
  const token = `${payload}.${await hmacB64url(payload, key)}`;
  return { token, exp };
}

/** The token's payload when its signature, audience and expiry all hold, else null. */
export async function readAdminToken(token, key, aud, now = nowSeconds()) {
  if (typeof token !== "string" || !key) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payloadPart, sigPart] = parts;
  const expected = await hmacB64url(payloadPart, key);
  if (!timingSafeEqual(sigPart, expected)) return null;
  let payload;
  try {
    payload = JSON.parse(decoder.decode(b64urlDecode(payloadPart)));
  } catch {
    return null;
  }
  if (!payload || payload.aud !== aud) return null;
  if (typeof payload.exp !== "number" || payload.exp <= now) return null;
  return payload;
}

/** Asks Cloudflare whether a Turnstile token passed. Any failure reads as "no". */
export async function verifyTurnstile(secret, token, ip) {
  if (!secret || typeof token !== "string" || !token) return false;
  try {
    const form = new URLSearchParams();
    form.append("secret", secret);
    form.append("response", token);
    if (ip) form.append("remoteip", ip);
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    const data = await res.json().catch(() => ({}));
    return data.success === true;
  } catch {
    return false;
  }
}

function envValue(env, name) {
  return String((env && env[name]) ?? "").trim();
}

/**
 * POST /api/admin/auth. Turnstile is checked before the password is read, and
 * ADMIN_SECRET is read only once Turnstile has passed.
 */
export async function adminLogin(request, env, aud) {
  const key = envValue(env, "ADMIN_TOKEN_KEY");
  const turnstileSecret = envValue(env, "TURNSTILE_SECRET");
  if (!key || !turnstileSecret) return { status: 503, body: { error: NOT_CONFIGURED } };

  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, body: { error: "Invalid request." } };
  }
  if (!body || typeof body !== "object") return { status: 400, body: { error: "Invalid request." } };

  const ip = request.headers.get("CF-Connecting-IP") || "";
  const passed = await verifyTurnstile(turnstileSecret, body.turnstileToken, ip);
  if (!passed) return { status: 403, body: { error: VERIFICATION_FAILED } };

  const secret = envValue(env, "ADMIN_SECRET");
  if (!secret) return { status: 503, body: { error: NOT_CONFIGURED } };
  const password = typeof body.password === "string" ? body.password.trim() : "";
  if (!password || !(await passwordsMatch(password, secret))) {
    return { status: 401, body: { error: INCORRECT_PASSWORD } };
  }

  const { token, exp } = await signAdminToken(aud, key);
  return { status: 200, body: { token, exp } };
}

/** null when the request carries a valid token for `aud`, else the refusal. */
export async function checkAdminToken(request, env, aud) {
  const key = envValue(env, "ADMIN_TOKEN_KEY");
  if (!key) return { status: 503, body: { error: NOT_CONFIGURED } };
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return { status: 401, body: { error: UNAUTHORIZED } };
  const payload = await readAdminToken(token, key, aud);
  return payload ? null : { status: 401, body: { error: UNAUTHORIZED } };
}
