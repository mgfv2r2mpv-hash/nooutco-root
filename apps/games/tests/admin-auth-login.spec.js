/**
 * T1 (DEV-27): POST /api/admin/auth on the games Worker, driven through
 * `worker.js` for real. Cloudflare's siteverify is answered by a stub, so no
 * test reaches the network. Synthetic values only.
 */

import { test, expect } from '@playwright/test';

import worker from '../worker.js';
import { ADMIN_TOKEN_TTL_SECONDS, readAdminToken } from '../shared/admin-token.js';
import {
  PASSING_TURNSTILE,
  SYNTHETIC_KEY,
  SYNTHETIC_PASSWORD,
  bearerRequest,
  countingEnv,
  loginRequest,
  sha256Hex,
  stubSiteverify,
  workerAdminRoutes,
} from './lib/admin-auth-fixtures.mjs';

let stub;
test.beforeEach(() => { stub = stubSiteverify(); });
test.afterEach(() => { stub.restore(); });

async function login(body, envOverrides) {
  const { env, reads } = countingEnv(envOverrides);
  const res = await worker.fetch(loginRequest(body), env);
  return { status: res.status, body: await res.json(), reads };
}

test('the right password returns a games token that expires within 8 hours', async () => {
  const before = Math.floor(Date.now() / 1000);
  const { status, body } = await login({ password: SYNTHETIC_PASSWORD, turnstileToken: PASSING_TURNSTILE });
  expect(status).toBe(200);
  expect(typeof body.token).toBe('string');
  expect(body.exp).toBeGreaterThan(before);
  expect(body.exp).toBeLessThanOrEqual(before + ADMIN_TOKEN_TTL_SECONDS + 1);
  const payload = await readAdminToken(body.token, SYNTHETIC_KEY, 'games');
  expect(payload).toEqual({ aud: 'games', exp: body.exp });
  expect(body.token).not.toContain(SYNTHETIC_PASSWORD);
  expect(body.token).not.toContain(await sha256Hex(SYNTHETIC_PASSWORD));
});

test('a wrong password is refused with 401 and no token', async () => {
  const { status, body } = await login({ password: 'not-the-password', turnstileToken: PASSING_TURNSTILE });
  expect(status).toBe(401);
  expect(body.token).toBeUndefined();
  expect(body.error).toBe('Incorrect password.');
});

test('with no signing key, login answers 503 and every admin route refuses', async () => {
  const { env } = countingEnv({ ADMIN_TOKEN_KEY: undefined });
  const res = await worker.fetch(loginRequest({ password: SYNTHETIC_PASSWORD, turnstileToken: PASSING_TURNSTILE }), env);
  expect(res.status).toBe(503);
  expect((await res.json()).error).toBe('Login is not configured.');

  const routes = workerAdminRoutes().filter((r) => r !== '/api/admin/auth');
  expect(routes.length, 'the route list is read from worker.js').toBeGreaterThan(15);
  const hash = await sha256Hex(SYNTHETIC_PASSWORD);
  for (const route of routes) {
    const refused = await worker.fetch(bearerRequest(`https://games.nooutco.me${route}`, hash), env);
    expect(refused.status, route).toBe(503);
  }
});

test('a login without a passing Turnstile token is refused before the password is compared', async () => {
  for (const turnstileToken of [undefined, '', 'synthetic-turnstile-fail']) {
    const { status, body, reads } = await login({ password: SYNTHETIC_PASSWORD, turnstileToken });
    expect(status, String(turnstileToken)).toBe(403);
    expect(body.token).toBeUndefined();
    expect(reads.adminSecret, 'ADMIN_SECRET was never read').toBe(0);
  }
  expect(stub.calls.map((c) => c.response)).toEqual(['synthetic-turnstile-fail']);
});

test('with no TURNSTILE_SECRET, login answers 503 and compares no password', async () => {
  const { status, body, reads } = await login(
    { password: SYNTHETIC_PASSWORD, turnstileToken: PASSING_TURNSTILE },
    { TURNSTILE_SECRET: undefined },
  );
  expect(status).toBe(503);
  expect(body.error).toBe('Login is not configured.');
  expect(body.token).toBeUndefined();
  expect(reads.adminSecret).toBe(0);
  expect(stub.calls).toEqual([]);
});
