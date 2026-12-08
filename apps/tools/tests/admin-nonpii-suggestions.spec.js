import { test, expect } from '@playwright/test';
import { createHmac } from 'node:crypto';

/* NOT-A-NAME SUGGESTIONS IN THE ALGORITHM LAB (DEV-110 Rev 2).
 *
 * The user's D1 ruling of 7 Dec: a technician's clear becomes a suggestion in
 * the Algorithm Lab, one record per word, with times cleared and times left
 * masked, for an admin to accept or reject. D4 (may an admin accept a word on
 * FIRST_NAMES?) is still his: one switch, NotesGate.nonPii.mayExemptFirstName,
 * decides it for this page and for detection, and the last test follows that
 * switch whichever way it is set. Every word here is invented or ordinary.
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

async function openAdmin(page) {
  const decided = [];
  const added = [];
  let rows = ROWS.slice();
  await page.addInitScript((tok) => localStorage.setItem('notes_auth_token', tok), adminToken());
  await page.route('**/api/admin/term-queue**', async (route) => {
    if (route.request().method() === 'POST') {
      const b = JSON.parse(route.request().postData() || '{}');
      decided.push(b);
      rows = rows.filter((r) => r.term !== b.term);
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ piiPending: [], nonPiiSuggestions: rows }) });
  });
  await page.route('**/api/admin/terms**', async (route) => {
    added.push(JSON.parse(route.request().postData() || '{}'));
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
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

test('Accept and Add term follow the D4 switch for a FIRST_NAMES word', async ({ page }) => {
  const { decided, added } = await openAdmin(page);
  const mayExempt = await page.evaluate(() => window.NotesGate.nonPii.mayExemptFirstName);
  await page.locator('[data-review="nonpii"]').click();
  const accept = page.locator('[data-suggestion="max"]').getByRole('button', { name: 'Accept' });
  const syncedFirstName = await page.evaluate(() => {
    localStorage.setItem('noaba.nonpii.v3', JSON.stringify([{ term: 'max' }]));
    return window.NotesGate._scrub.detectNames('Max waved.').map((n) => n.toLowerCase()).includes('max');
  });
  if (mayExempt) {
    // D4 open: the admin power D1 gave stands, so Accept works on any word.
    await expect(accept).toBeEnabled();
    expect(syncedFirstName).toBe(false);
  } else {
    // D4 "no": Accept disabled with the reason, Add term refuses, detection ignores it.
    await expect(accept).toBeDisabled();
    await expect(page.locator('[data-suggestion="max"]')).toContainText('on the first-names list');
    expect(syncedFirstName).toBe(true);
    await page.getByRole('button', { name: 'Non-PII', exact: true }).click();
    await page.locator('[data-add-term="nonpii"]').click();
    await page.locator('#termInput').fill('max');
    await page.locator('#termSave').click();
    await expect(page.locator('#termErr')).toHaveText('On the first-names list.');
    expect(added).toEqual([]);
  }
  expect(decided).toEqual([]);
});
