/**
 * T6 (DEV-27): the games Worker writes only where it is told to. A write needs
 * GITHUB_BRANCH (no silent fall back to main) and WORKER_ENV "prod", so the dev
 * Worker can prove a login and change nothing in GitHub or the shared R2 bucket.
 */

import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as workerModule from '../worker.js';
import { FakeGitHub } from './lib/fake-github.mjs';
import { bearerRequest, countingEnv, gamesToken, stubSiteverify } from './lib/admin-auth-fixtures.mjs';

const GAMES = 'https://games.nooutco.me';
const GAMES_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const worker = workerModule.default;
// Read off the namespace so a missing export fails an assertion, not the import.
const WRITE_ROUTES = workerModule.WRITE_ROUTES || new Set();

/** An R2 stand-in that counts writes. */
function fakeImages() {
  const writes = [];
  return {
    writes,
    async put(key) { writes.push(['put', key]); },
    async delete(key) { writes.push(['delete', key]); },
    async get() { return null; },
  };
}

let stub;
let hub;
test.beforeEach(() => {
  hub = new FakeGitHub({ 'sequences/symbols.json': '{"sets":{}}\n' });
  stub = stubSiteverify(hub.fetch);
});
test.afterEach(() => { stub.restore(); });

test('every write route is listed, and the list matches the routes worker.js serves', async () => {
  // Routes that write nothing. A new route has to land in one list or the other.
  const READ_ONLY = ['/api/admin/auth', '/api/admin/ping', '/api/admin/ffc-suggest-mappings'];
  const source = fs.readFileSync(path.join(GAMES_ROOT, 'worker.js'), 'utf8');
  const routed = new Set([...source.matchAll(/pathname === '(\/api\/[^']+)'/g)].map((m) => m[1]));
  expect(WRITE_ROUTES.size).toBeGreaterThan(15);
  for (const route of routed) {
    expect(WRITE_ROUTES.has(route) || READ_ONLY.includes(route), `${route} is classified`).toBe(true);
  }
  for (const route of WRITE_ROUTES) expect(routed.has(route), `${route} is served`).toBe(true);
  expect(WRITE_ROUTES.has('/api/save-photo')).toBe(true);
});

test('with no GITHUB_BRANCH, every write answers 503 and the fake GitHub sees no commit', async () => {
  const { env } = countingEnv({ GITHUB_BRANCH: undefined });
  const images = fakeImages();
  env.IMAGES = images;
  const token = await gamesToken();
  expect(WRITE_ROUTES.size, 'the write routes are listed').toBeGreaterThan(15);
  for (const route of WRITE_ROUTES) {
    const res = await worker.fetch(bearerRequest(`${GAMES}${route}`, token, { symbols: { sets: {} } }), env);
    expect(res.status, route).toBe(503);
    expect((await res.json()).error, route).toBe('Writes are not configured.');
  }
  expect(hub.requests).toEqual([]);
  expect(images.writes).toEqual([]);
});

test('with WORKER_ENV dev, every write answers 409 after a valid login, and neither GitHub nor R2 is written', async () => {
  const { env } = countingEnv({ WORKER_ENV: 'dev' });
  const images = fakeImages();
  env.IMAGES = images;
  const token = await gamesToken();
  expect(WRITE_ROUTES.size, 'the write routes are listed').toBeGreaterThan(15);
  for (const route of WRITE_ROUTES) {
    const res = await worker.fetch(bearerRequest(`${GAMES}${route}`, token, { symbols: { sets: {} } }), env);
    expect(res.status, route).toBe(409);
    expect((await res.json()).error, route).toBe('Writes are off on dev.');
    if (route.startsWith('/api/admin/')) {
      const refused = await worker.fetch(bearerRequest(`${GAMES}${route}`, 'not-a-token', {}), env);
      expect(refused.status, `${route} checks the login first`).toBe(401);
    }
  }
  expect(hub.requests).toEqual([]);
  expect(images.writes).toEqual([]);
});

test('with WORKER_ENV prod and GITHUB_BRANCH main, a write commits to main', async () => {
  const { env } = countingEnv();
  const token = await gamesToken();
  const res = await worker.fetch(
    bearerRequest(`${GAMES}/api/admin/sequences-save-symbols`, token, { symbols: { sets: { a: [] } } }),
    env,
  );
  expect(res.status).toBe(200);
  expect(hub.requests.some((r) => r.method === 'PATCH' && r.route === 'git/refs/heads/main')).toBe(true);
  expect(hub.readJson('sequences/symbols.json').sets).toEqual({ a: [] });
});
