/**
 * Shared pieces for the DEV-27 admin login tests. Synthetic values only.
 *
 *  - a siteverify stub, so no test calls Cloudflare
 *  - an env whose ADMIN_SECRET counts its reads, so a test can show the
 *    password was never compared
 *  - every admin route, read from the worker source so a new route is covered
 *    without editing a list here
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { TURNSTILE_VERIFY_URL, signAdminToken } from '../../shared/admin-token.js';

export const SYNTHETIC_PASSWORD = 'synthetic-test-secret';
export const SYNTHETIC_KEY = 'synthetic-token-key-0123456789abcdef';
export const SYNTHETIC_TURNSTILE_SECRET = 'synthetic-turnstile-secret';
/** The one Turnstile token the stub accepts. */
export const PASSING_TURNSTILE = 'synthetic-turnstile-pass';

const GAMES_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Every POST /api/admin/* path that worker.js routes. */
export function workerAdminRoutes() {
  const source = fs.readFileSync(path.join(GAMES_ROOT, 'worker.js'), 'utf8');
  const routes = [...source.matchAll(/pathname === '(\/api\/admin\/[^']+)'/g)].map((m) => m[1]);
  return [...new Set(routes)];
}

/**
 * An env for the games worker. ADMIN_SECRET is a getter that counts reads.
 * Pass overrides to drop or change a value (undefined removes it).
 */
export function countingEnv(overrides = {}) {
  const reads = { adminSecret: 0 };
  const base = {
    ADMIN_TOKEN_KEY: SYNTHETIC_KEY,
    TURNSTILE_SECRET: SYNTHETIC_TURNSTILE_SECRET,
    GITHUB_TOKEN: 'token', GITHUB_OWNER: 'owner', GITHUB_REPO: 'repo',
    GITHUB_BRANCH: 'main', WORKER_ENV: 'prod',
    ...overrides,
  };
  let secret = 'ADMIN_SECRET' in overrides ? overrides.ADMIN_SECRET : SYNTHETIC_PASSWORD;
  delete base.ADMIN_SECRET;
  for (const [k, v] of Object.entries(base)) if (v === undefined) delete base[k];
  Object.defineProperty(base, 'ADMIN_SECRET', {
    enumerable: true,
    get() { reads.adminSecret += 1; return secret; },
  });
  return { env: base, reads };
}

/**
 * Installs a fetch that answers siteverify (success only for PASSING_TURNSTILE)
 * and hands anything else to `next`, or throws. Returns the recorded calls and
 * a restore function.
 */
export function stubSiteverify(next = null) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === TURNSTILE_VERIFY_URL) {
      const form = new URLSearchParams(String(init.body || ''));
      calls.push({ secret: form.get('secret'), response: form.get('response') });
      const success = form.get('secret') === SYNTHETIC_TURNSTILE_SECRET && form.get('response') === PASSING_TURNSTILE;
      return new Response(JSON.stringify({ success }), { headers: { 'content-type': 'application/json' } });
    }
    if (next) return next(url, init);
    throw new Error(`unexpected network call in a test: ${url}`);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

export const loginRequest = (body, origin = 'https://games.nooutco.me') =>
  new Request(`${origin}/api/admin/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

export const bearerRequest = (url, token, body = {}) =>
  new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

export async function gamesToken(key = SYNTHETIC_KEY, now) {
  return (await signAdminToken('games', key, now)).token;
}

export async function apexToken(key = SYNTHETIC_KEY, now) {
  return (await signAdminToken('apex', key, now)).token;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A token-shaped value for page tests: the page reads only its expiry. */
export function pageToken(secondsFromNow = 3600) {
  const payload = { aud: 'games', exp: Math.floor(Date.now() / 1000) + secondsFromNow };
  const part = Buffer.from(JSON.stringify(payload)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${part}.synthetic-signature`;
}

/**
 * The apex Pages worker, loaded as an ES module. apps/apex has no package.json,
 * and Node 20 (CI) reads a typeless .js as CommonJS, so the worker and the one
 * module it imports are copied to a temp folder as .mjs and imported from there.
 */
export async function loadApexWorker() {
  const apexDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../apex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-worker-'));
  fs.mkdirSync(path.join(dir, 'shared'));
  const source = fs.readFileSync(path.join(apexDir, '_worker.js'), 'utf8');
  const rewritten = source.replace('"./shared/admin-token.js"', '"./shared/admin-token.mjs"');
  if (rewritten === source) throw new Error('apex _worker.js no longer imports ./shared/admin-token.js');
  fs.writeFileSync(path.join(dir, '_worker.mjs'), rewritten);
  fs.copyFileSync(path.join(apexDir, 'shared', 'admin-token.js'), path.join(dir, 'shared', 'admin-token.mjs'));
  return (await import(pathToFileURL(path.join(dir, '_worker.mjs')).href)).default;
}
