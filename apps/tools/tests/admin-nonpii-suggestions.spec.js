import { test, expect } from '@playwright/test';
import { createHmac } from 'node:crypto';

/* NOT-A-NAME SUGGESTIONS IN THE ALGORITHM LAB (DEV-110 Rev 2).
 *
 * The user's D1 ruling of 7 Dec: a technician's clear becomes a suggestion in
 * the Algorithm Lab, one record per word, with times cleared and times left
 * masked, for an admin to accept or reject. His 15 Dec ruling (DEV-188): the
 * live list never exempts a word on FIRST_NAMES, so this page refuses one, the
 * server refuses one, and a stored one is shown as not used. Every word here is
 * invented or ordinary.
 */

const SECRET = 'playwright-local-test-secret';
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function adminToken() {
  const p = b64url(new TextEncoder().encode(JSON.stringify({ role: 'admin', kid: 'pw:admin', exp: Math.floor(Date.now() / 1000) + 3600 })));
  return `${p}.${b64url(createHmac('sha256', SECRET).update(p).digest())}`;
}

const ROWS = [
  { term: 'interval', h: 'a'.repeat(64), cleared: 43, masked: 2, firstSeen: '2026-12-01', lastSeen: '2026-12-07' },
  { term: 'max', h: 'b'.repeat(64), cleared: 5, masked: 9, firstSeen: '2026-12-02', lastSeen: '2026-12-06' },
];

async function openAdmin(page, { live = null, refuse = null } = {}) {
  const decided = [];
  const added = [];
  let rows = ROWS.slice();
  await page.addInitScript((tok) => localStorage.setItem('notes_auth_token', tok), adminToken());
  await page.route('**/api/admin/term-queue**', async (route) => {
    if (route.request().method() === 'POST') {
      const b = JSON.parse(route.request().postData() || '{}');
      decided.push(b);
      if (refuse && b.decision === 'approve') {
        return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: refuse }) });
      }
      rows = rows.filter((r) => r.term !== b.term);
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ piiPending: [], nonPiiSuggestions: rows }) });
  });
  await page.route('**/api/admin/terms**', async (route) => {
    added.push(JSON.parse(route.request().postData() || '{}'));
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  if (live) {
    await page.route('**/api/nonpii**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(live) }));
  }
  await page.goto('/admin/');
  await expect(page.locator('[data-review-count="nonpii"]')).toHaveText('2');
  return { decided, added };
}

test('Algorithm Lab lists each suggestion once with cleared and left-masked counts, and the To review row opens it', async ({ page }) => {
  const { decided } = await openAdmin(page);
  await page.locator('[data-review="nonpii"]').click();
  await expect(page.locator('#tab-alglab')).toBeVisible();
  const card = page.locator('#nonpiiSuggestCard');
  await expect(card.getByRole('heading', { name: 'Not-a-name suggestions' })).toBeVisible();
  await expect(card.locator('[data-suggestion]')).toHaveCount(2);
  const interval = card.locator('[data-suggestion="interval"]');
  await expect(interval.locator('[data-count="cleared"]')).toHaveText('cleared 43');
  await expect(interval.locator('[data-count="masked"]')).toHaveText('left masked 2');
  // The Non-PII tab no longer carries a pending card.
  await expect(page.locator('#nonpiiPendingCard')).toHaveCount(0);
  await interval.getByRole('button', { name: 'Reject' }).click();
  await expect.poll(() => decided).toEqual([{ list: 'nonpii', term: 'interval', decision: 'reject' }]);
});

test('a word on the first-names list cannot be accepted or added, and a synced one is still detected', async ({ page }) => {
  const { decided, added } = await openAdmin(page);
  expect(await page.evaluate(() => window.NotesGate.nonPii.mayExemptFirstName)).toBe(false);
  await page.locator('[data-review="nonpii"]').click();
  await expect(page.locator('[data-suggestion="max"]').getByRole('button', { name: 'Accept' })).toBeDisabled();
  await expect(page.locator('[data-suggestion="max"]')).toContainText('on the first-names list');
  await expect(page.locator('[data-suggestion="interval"]').getByRole('button', { name: 'Accept' })).toBeEnabled();

  const syncedFirstName = await page.evaluate(() => {
    localStorage.setItem('noaba.nonpii.v3', JSON.stringify([{ term: 'max' }]));
    return window.NotesGate._scrub.detectNames('Max waved.').map((n) => n.toLowerCase()).includes('max');
  });
  expect(syncedFirstName).toBe(true);

  // Whole, in any part, and by the first word, the way the server reads it.
  await page.getByRole('button', { name: 'Non-PII', exact: true }).click();
  for (const typed of ['max', 'Mary-Beth', 'Max Smith']) {
    await page.locator('[data-add-term="nonpii"]').click();
    await page.locator('#termInput').fill(typed);
    await page.locator('#termSave').click();
    await expect(page.locator('#termErr')).toHaveText('On the first-names list.');
    await page.locator('#termCancel').click();
  }
  expect(added).toEqual([]);
  expect(decided).toEqual([]);
});

test('the Non-PII list marks a stored word that is not used, and it can still be deleted', async ({ page }) => {
  await openAdmin(page, { live: {
    terms: [{ term: 'interval', certifiedAt: '2026-12-01T00:00:00Z' }],
    unused: [{ term: 'max', certifiedAt: '2026-12-02T00:00:00Z' }],
  } });
  await page.locator('[data-review="nonpii"]').click();
  await page.getByRole('button', { name: 'Non-PII', exact: true }).click();
  const rows = page.locator('#nonpiiRows tr');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'interval' })).not.toContainText('on the first-names list');
  const unused = rows.filter({ hasText: 'max' });
  await expect(unused.locator('.muted', { hasText: 'on the first-names list' })).toBeVisible();
  const deleted = page.waitForRequest((r) => r.url().includes('/api/nonpii') && r.method() === 'DELETE');
  await unused.getByRole('button', { name: 'Delete' }).click();
  expect((await deleted).postDataJSON()).toEqual({ term: 'max' });
});

test('a list holding only unused words is not shown as empty', async ({ page }) => {
  await openAdmin(page, { live: { terms: [], unused: [{ term: 'max', certifiedAt: '2026-12-02T00:00:00Z' }] } });
  await page.locator('[data-review="nonpii"]').click();
  await page.getByRole('button', { name: 'Non-PII', exact: true }).click();
  await expect(page.locator('#nonpiiRows tr')).toHaveCount(1);
  await expect(page.locator('#nonpiiEmpty')).toBeHidden();
});

test("a refused Accept shows the server's words in that row and leaves the row usable", async ({ page }) => {
  const { decided } = await openAdmin(page, { refuse: 'On the first-names list.' });
  await page.locator('[data-review="nonpii"]').click();
  const row = page.locator('[data-suggestion="interval"]');
  const accept = row.getByRole('button', { name: 'Accept' });
  await accept.click();
  await expect(row).toContainText('On the first-names list.');
  await expect(page.locator('[data-suggestion="max"]')).not.toContainText('On the first-names list.');
  await expect(page.locator('[data-suggestion]')).toHaveCount(2);
  await expect(accept).toBeEnabled();
  await row.getByRole('button', { name: 'Reject' }).click();
  await expect(row).toHaveCount(0);
  expect(decided.map((d) => d.decision)).toEqual(['approve', 'reject']);
});
