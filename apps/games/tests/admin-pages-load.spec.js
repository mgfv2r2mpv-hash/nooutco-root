/**
 * T4 (DEV-27): a regression guard for the first attempt's fault, where one
 * stray name stopped a page's whole script block and nobody could log in.
 * Every page touched by the admin login change loads with no page error, and
 * where a page has an unlock control, the control answers: an empty password
 * shows that page's empty-field message, next to a mounted Turnstile widget.
 *
 * Turnstile's api.js is routed to a stub that renders nothing and hands back a
 * synthetic token, so no test reaches Cloudflare.
 */

import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { pageToken } from './lib/admin-auth-fixtures.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APEX_ROOT = path.resolve(HERE, '..', '..', 'apex');

const GAME_PAGES = [
  '/clock/', '/famous-person/index.html', '/ffc/', '/glam-team-makeover/', '/intraverbal/',
  '/market/', '/matching/', '/patterns/', '/receptive/', '/red-carpet-convos/',
  '/sequences/', '/snack-quest/', '/think-or-say/',
];

/** The seven login forms: where they live and the words each shows on an empty password. */
const ADMIN_TOOLS = [
  { url: '/AdminTools/FFCGManager/', empty: 'Enter password.' },
  { url: '/AdminTools/ImageManager/', empty: 'Enter your password.' },
  { url: '/AdminTools/IntraverbalManager/', empty: 'Enter password.' },
  { url: '/AdminTools/SequencesManager/', empty: 'Enter password.' },
  { url: '/AdminTools/FamousPersonManager/', empty: 'Enter password.' },
];

const TURNSTILE_STUB = `
  window.turnstile = {
    render: function (el, opts) {
      el.setAttribute('data-stub-turnstile', 'mounted');
      setTimeout(function () { opts.callback('synthetic-turnstile-token'); }, 0);
      this._cb = opts.callback;
      return 'stub-widget';
    },
    reset: function () { var cb = this._cb; if (cb) setTimeout(function () { cb('synthetic-turnstile-token'); }, 0); },
    remove: function () {},
  };
`;

async function stubTurnstile(page) {
  await page.addInitScript(() => { window.NOOC_TURNSTILE_SITEKEY = 'synthetic-site-key'; });
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: TURNSTILE_STUB }));
}

/** Third-party widgets on the home page are not ours to test; stub them quiet. */
async function stubThirdParty(page) {
  await page.route(/storage\.ko-fi\.com|cdnjs\.buymeacoffee\.com/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: 'window.kofiwidget2 = { init: function () {}, draw: function () {} };',
    }));
}

function collectErrors(page) {
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  return errors;
}

for (const url of GAME_PAGES) {
  test(`${url} loads with no page error`, async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto(url);
    await page.waitForLoadState('load');
    await expect.poll(() => page.evaluate(() => !!window.NoocAdmin)).toBe(true);
    expect(errors).toEqual([]);
  });
}

test('the games home loads with no page error, and its unlock control answers', async ({ page }) => {
  await stubTurnstile(page);
  await stubThirdParty(page);
  const errors = collectErrors(page);
  await page.goto('/');
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('noaba:admin-invoke')));
  await expect(page.locator('#gm-login-body [data-stub-turnstile="mounted"]')).toHaveCount(1);
  await page.locator('#gm-go').click();
  await expect(page.locator('#gm-modal-err')).toHaveText('Enter a password.');
  expect(errors).toEqual([]);
});

test('GM loads with no page error for a logged-in admin', async ({ page }) => {
  const token = pageToken();
  await page.addInitScript((t) => localStorage.setItem('games_admin_token', t), token);
  const errors = collectErrors(page);
  await page.goto('/GM/');
  await page.waitForLoadState('load');
  expect(new URL(page.url()).pathname).toBe('/GM/');
  expect(errors).toEqual([]);
});

for (const { url, empty } of ADMIN_TOOLS) {
  test(`${url} loads with no page error, and its unlock control answers`, async ({ page }) => {
    await stubTurnstile(page);
    const errors = collectErrors(page);
    await page.goto(url);
    await expect(page.locator('#admin-modal')).toHaveClass(/open/);
    await expect(page.locator('#admin-modal [data-stub-turnstile="mounted"]')).toHaveCount(1);
    await page.locator('#admin-unlock-btn').click();
    await expect(page.locator('#admin-pw-error')).toHaveText(empty);
    expect(errors).toEqual([]);
  });
}

test('apex admin loads with no page error, and its unlock control answers', async ({ page }) => {
  await stubTurnstile(page);
  const errors = collectErrors(page);
  // Served from its own files on a test origin, with /api/** stubbed.
  await page.route('https://apex.test/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith('/api/')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"cards":[]}' });
      return;
    }
    const rel = pathname.endsWith('/') ? `${pathname}index.html` : pathname;
    const file = path.join(APEX_ROOT, rel);
    if (!file.startsWith(APEX_ROOT) || !fs.existsSync(file)) {
      await route.fulfill({ status: 404, body: '' });
      return;
    }
    const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : 'application/javascript';
    await route.fulfill({ status: 200, contentType: type, body: fs.readFileSync(file) });
  });
  await page.goto('https://apex.test/admin/');
  await expect(page.locator('#authGate [data-stub-turnstile="mounted"]')).toHaveCount(1);
  await page.locator('#unlockBtn').click();
  await expect(page.locator('#authError')).toBeVisible();
  await expect(page.locator('#authError')).toHaveText('Enter the admin password.');
  expect(errors).toEqual([]);
});
