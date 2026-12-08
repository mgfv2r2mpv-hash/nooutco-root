/**
 * T2 (DEV-27): which bearer tokens open the admin routes. Each refusal is
 * paired with a valid token passing the same route in the same test, so a
 * refusal proves the check and not a broken import or a missing route.
 *
 * WORKER_ENV is "dev" here so every write route answers 409 straight after
 * the admin check: passing the check never reaches GitHub or R2.
 */

import { test, expect } from '@playwright/test';

import worker from '../worker.js';
import pagesWorker from '../_worker.js';
import * as apexModule from '../../apex/_worker.js';
import { ADMIN_TOKEN_TTL_SECONDS } from '../shared/admin-token.js';
import {
  SYNTHETIC_KEY,
  SYNTHETIC_PASSWORD,
  apexToken,
  bearerRequest,
  countingEnv,
  gamesToken,
  sha256Hex,
  stubSiteverify,
  workerAdminRoutes,
} from './lib/admin-auth-fixtures.mjs';

const GAMES = 'https://games.nooutco.me';
// apps/apex has no package.json, so the test runner loads its worker as
// CommonJS and nests the default export one level down.
const apexWorker = apexModule.default && apexModule.default.fetch ? apexModule.default : apexModule.default.default;
const APEX = 'https://nooutco.me';

let stub;
test.beforeEach(() => { stub = stubSiteverify(); });
test.afterEach(() => { stub.restore(); });

const devEnv = () => countingEnv({ WORKER_ENV: 'dev' }).env;

/** Status for one route through the API Worker, or the Pages worker for its own route. */
async function statusOf(route, token, env) {
  const handler = route === '/api/admin/person-suggestions' ? pagesWorker : worker;
  const res = await handler.fetch(bearerRequest(`${GAMES}${route}`, token), env);
  return res.status;
}

const gatedRoutes = () => [
  ...workerAdminRoutes().filter((r) => r !== '/api/admin/auth'),
  '/api/admin/person-suggestions',
];

test('the sha256 of ADMIN_SECRET is refused on every admin route', async () => {
  const env = devEnv();
  const valid = await gamesToken();
  const hash = await sha256Hex(SYNTHETIC_PASSWORD);
  const routes = gatedRoutes();
  expect(routes.length).toBeGreaterThan(15);
  for (const route of routes) {
    const passed = await statusOf(route, valid, env);
    expect([401, 403, 503], `${route} lets a valid token through (got ${passed})`).not.toContain(passed);
    expect(await statusOf(route, hash, env), route).toBe(401);
  }
});

test('an expired token is refused where a fresh one passes', async () => {
  const env = devEnv();
  const now = Math.floor(Date.now() / 1000);
  const fresh = await gamesToken(SYNTHETIC_KEY, now);
  const expired = await gamesToken(SYNTHETIC_KEY, now - ADMIN_TOKEN_TTL_SECONDS - 60);
  expect(await statusOf('/api/admin/ping', fresh, env)).toBe(200);
  expect(await statusOf('/api/admin/ping', expired, env)).toBe(401);
});

test('a token signed with another key is refused where the right key passes', async () => {
  const env = devEnv();
  const right = await gamesToken(SYNTHETIC_KEY);
  const other = await gamesToken('synthetic-other-key-fedcba9876543210');
  expect(await statusOf('/api/admin/ping', right, env)).toBe(200);
  expect(await statusOf('/api/admin/ping', other, env)).toBe(401);
});

test('an apex token is refused by games, and a games token by apex', async () => {
  const env = devEnv();
  const games = await gamesToken();
  const apex = await apexToken();
  expect(await statusOf('/api/admin/ping', games, env)).toBe(200);
  expect(await statusOf('/api/admin/ping', apex, env)).toBe(401);

  const apexEnv = { ADMIN_TOKEN_KEY: SYNTHETIC_KEY, VOTE_DATA: null };
  const call = async (token) =>
    (await apexWorker.fetch(bearerRequest(`${APEX}/api/admin/card-status`, token, {}), apexEnv)).status;
  // {} fails the body check, which runs only after the token is accepted.
  expect(await call(apex)).toBe(400);
  expect(await call(games)).toBe(401);
});
