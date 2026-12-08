/**
 * T5 (DEV-27): the page and the Worker agree about the token. The real login
 * request from admin-auth.js goes through the real `worker.js`, answered in the
 * test process, and the token it hands back is spent on an admin route. The
 * first server-side login was reverted because the two sides disagreed and no
 * test drove both.
 *
 * GitHub is the in-memory FakeGitHub, siteverify is a stub, and the one image
 * the upload downloads is synthetic bytes. Nothing reaches the network.
 */

import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../worker.js';
import { LIBRARY_ROOT } from '../shared/stimuli/library.mjs';
import { FakeGitHub } from './lib/fake-github.mjs';
import {
  SYNTHETIC_PASSWORD,
  countingEnv,
  pageToken,
  sha256Hex,
  stubSiteverify,
} from './lib/admin-auth-fixtures.mjs';

const GAMES_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_SUBDIR = 'apps/games';
const LIBRARY_GAMES = ['clock', 'receptive', 'matching'];
const LIBRARY_FILES = [
  `${LIBRARY_ROOT}/stimuli.json`,
  `${LIBRARY_ROOT}/provenance.json`,
  `${LIBRARY_ROOT}/publishing.json`,
  `${LIBRARY_ROOT}/labels.json`,
  `${LIBRARY_ROOT}/topics.json`,
  ...LIBRARY_GAMES.map((game) => `${game}/manifest.json`),
];
const IMAGE_URL = 'https://example.invalid/zebra.jpg';
const IMAGE_BYTES = Buffer.from('synthetic jpeg bytes '.repeat(64));

const TURNSTILE_STUB = `
  window.turnstile = {
    render: function (el, opts) {
      this._cb = opts.callback;
      setTimeout(function () { opts.callback('synthetic-turnstile-pass'); }, 0);
      return 'stub-widget';
    },
    reset: function () { var cb = this._cb; if (cb) setTimeout(function () { cb('synthetic-turnstile-pass'); }, 0); },
    remove: function () {},
  };
`;

function seededHub() {
  const files = {};
  for (const relative of LIBRARY_FILES) {
    files[`${REPO_SUBDIR}/${relative}`] = fs.readFileSync(path.join(GAMES_ROOT, relative));
  }
  return new FakeGitHub(files);
}

let stub;
let hub;
let calls;

test.beforeEach(async ({ page }) => {
  hub = seededHub();
  calls = [];
  stub = stubSiteverify(async (url, init) => {
    if (String(url) === IMAGE_URL) {
      return new Response(IMAGE_BYTES, { headers: { 'content-type': 'image/jpeg' } });
    }
    return hub.fetch(url, init);
  });
  const { env } = countingEnv({ REPO_SUBDIR });

  await page.addInitScript(() => { window.NOOC_TURNSTILE_SITEKEY = 'synthetic-site-key'; });
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: TURNSTILE_STUB }));
  await page.route(/storage\.ko-fi\.com|cdnjs\.buymeacoffee\.com/, (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: 'window.kofiwidget2 = { init() {}, draw() {} };' }));
  // Every /api/** request is answered by worker.js, here in the test process.
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const body = req.postDataBuffer();
    const request = new Request(req.url(), {
      method: req.method(),
      headers: req.headers(),
      body: body && req.method() !== 'GET' ? body : undefined,
    });
    calls.push({ path: new URL(req.url()).pathname, authorization: req.headers().authorization || '' });
    const res = await worker.fetch(request, env);
    await route.fulfill({
      status: res.status,
      headers: Object.fromEntries(res.headers),
      body: Buffer.from(await res.arrayBuffer()),
    });
  });
});

test.afterEach(() => { stub.restore(); });

async function loginFromHome(page) {
  await page.goto('/');
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('noaba:admin-invoke')));
  await page.locator('#gm-pw').fill(SYNTHETIC_PASSWORD);
  await page.locator('#gm-go').click();
  await expect(page.locator('#gm-admin-body')).toBeVisible();
  const token = await page.evaluate(() => localStorage.getItem('games_admin_token'));
  expect(token, 'a token was stored').toBeTruthy();
  return token;
}

test('the home-page login stores a token, and an ImageManager save carries it and returns 200 under the fake GitHub', async ({ page }) => {
  const token = await loginFromHome(page);
  expect(token).not.toBe(await sha256Hex(SYNTHETIC_PASSWORD));

  await page.goto('/AdminTools/ImageManager/');
  await expect(page.locator('#admin-modal')).not.toHaveClass(/open/);
  await expect(page.locator('#image-grid .img-card').first()).toBeVisible();

  await page.locator('.btn-add-image').click();
  await page.locator('.add-form.open [name=display-name]').fill('Zebra');
  await page.locator('.add-form.open [name=url]').fill(IMAGE_URL);
  await page.locator('.add-form.open .btn-submit').click();
  await expect(page.locator('#add-form-status')).toHaveText(/^Saved!/);

  const batch = calls.find((c) => c.path === '/api/admin/batch');
  expect(batch, 'the save went to the Worker').toBeTruthy();
  expect(batch.authorization).toBe(`Bearer ${token}`);
  expect(hub.commitMessages.length).toBeGreaterThan(0);
});

test('the FFCG save route answers 409 to the token, not 401', async ({ page }) => {
  await loginFromHome(page);
  await page.goto('/AdminTools/FFCGManager/');
  await expect(page.locator('#image-grid .img-card').first()).toBeVisible();
  const answered = page.waitForResponse((r) => r.url().endsWith('/api/admin/ffc-save-items'));
  await page.locator('#image-grid .img-card').first().click();
  await page.locator('#dp-save').click();
  expect((await answered).status()).toBe(409);
  await expect(page.locator('#dp-save-status')).toContainText('shared stimulus library');
  await expect(page.locator('#admin-modal')).not.toHaveClass(/open/);
});

test('an old 64-hex admin_token is removed on load and the gear stays hidden', async ({ page }) => {
  const oldValue = await sha256Hex(SYNTHETIC_PASSWORD);
  await page.addInitScript((v) => {
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem('admin_token', v);
      sessionStorage.setItem('seeded', '1');
    }
  }, oldValue);
  await page.goto('/clock/');
  await expect.poll(() => page.evaluate(() => !!window.NoocAdmin)).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem('admin_token'))).toBeNull();
  expect(await page.evaluate(() => window.NoocAdmin.isAdmin())).toBe(false);
  await expect(page.locator('#admin-gear-btn')).toBeHidden();
});

test('a 401 clears the token and asks for the password again', async ({ page }) => {
  // Shaped like a token and unexpired, but not signed by the Worker's key.
  await page.addInitScript((t) => {
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem('games_admin_token', t);
      sessionStorage.setItem('seeded', '1');
    }
  }, pageToken());
  await page.goto('/AdminTools/ImageManager/');
  await expect(page.locator('#admin-modal')).not.toHaveClass(/open/);
  await expect(page.locator('#image-grid .img-card').first()).toBeVisible();

  await page.locator('.btn-add-image').click();
  await page.locator('.add-form.open [name=display-name]').fill('Zebra');
  await page.locator('.add-form.open [name=url]').fill(IMAGE_URL);
  await page.locator('.add-form.open .btn-submit').click();

  await expect(page.locator('#admin-modal')).toHaveClass(/open/);
  await expect(page.locator('#admin-pw-error')).toHaveText('Session expired - re-enter password.');
  expect(await page.evaluate(() => localStorage.getItem('games_admin_token'))).toBeNull();
  expect(hub.commitMessages).toEqual([]);
});
