import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/* EXEMPTIONS NEVER BEAT A ROLE CUE, AND THE OLD DEVICE LIST IS GONE.
 *
 * Three lists let a word through the name pass: the device non-PII store, the
 * stopwords the page merges from /api/scrub-config, and the built-in STOPWORDS.
 * The first two are filled at run time, by a button and by an admin approval,
 * so a real name can land on either. These tests pin four rules:
 *
 *   a  a role cue attached to a word beats a non-PII term or a merged stopword,
 *      in either case, the way cueRole() in notes-scrub.js reads a cue
 *   b  a merged stopword that is on FIRST_NAMES is never merged
 *   c  the v1 device store is removed on load without being read, and sync
 *      still fills the device store under its new key
 *   d  an uncued exempted word stays exempted, so the cue rule is not a blanket
 *
 * scrub-test.html loads notes-gate.js and notes-scrub.js with no React, so the
 * name pass is tested on its own. Every name here is invented.
 */

const V1_KEY = 'noaba.nonpii.v1';
const V2_KEY = 'noaba.nonpii.v2';
// The device mirror of the live list since DEV-110 Rev 2.
const V3_KEY = 'noaba.nonpii.v3';
// Seed the device mirror the way a sync leaves it. A page clear no longer
// writes it: only the server list does.
const seedTerm = (page, term) => page.evaluate(([k, t]) => localStorage.setItem(k, JSON.stringify([{ term: t, certifiedAt: '2026-01-01T00:00:00Z' }])), [V3_KEY, term]);

function tokenFor(kid = 'kid-exempt-1') {
  const payload = { role: 'user', kid, exp: Math.floor(Date.now() / 1000) + 3600, tools: ['bt'] };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64}.sig`;
}

/* Every call the page makes on its own is stubbed: the non-PII sync answers
   with `serverTerms`, scrub-config with `stopwords`, and the audit drain 500s
   so nothing leaves. */
async function openScrubPage(page, { serverTerms = [], stopwords = [], firstNames = [] } = {}) {
  await page.route('**/api/nonpii**', (route) => {
    if (route.request().method() !== 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ terms: serverTerms }) });
  });
  await page.route('**/api/scrub-config**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stopwords, firstNames }) }));
  await page.route('**/api/audit**', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"stubbed"}' }));
  await page.addInitScript((t) => { localStorage.setItem('notes_auth_token', t); }, tokenFor());
  await page.goto('/notes/scrub-test.html');
  await page.waitForFunction(() => !!(window.NotesGate && window.NotesGate._scrub && window.NotesScrub));
}

const detect = (page, text) => page.evaluate((t) => window.NotesScrub._detect(t).map((n) => n.toLowerCase()), text);

/* The scrub-config merge is a fetch, so wait until a merged word stops being
   flagged before asserting anything that depends on it. "Tavion" is not on
   FIRST_NAMES and not English, so only a merged stopword hides it. */
async function waitForStopwordMerge(page) {
  await page.waitForFunction(() =>
    !window.NotesScrub._detect('We ran Tavion drills today.').map((n) => n.toLowerCase()).includes('tavion'));
}

test.describe('a role cue beats a non-PII exemption', () => {
  test('a Title Case role cue beats a non-PII exemption', async ({ page }) => {
    await openScrubPage(page);
    await seedTerm(page, 'kaelen');

    // Still exempted where nothing says it is a person.
    expect(await detect(page, 'We ran Kaelen drills today.')).not.toContain('kaelen');
    expect(await detect(page, 'client Kaelen tacted 8 of 10.')).toContain('kaelen');
    expect(await detect(page, 'At pickup Kaelen, his brother, waved.')).toContain('kaelen');
  });

  test('a lowercase role cue beats a non-PII exemption', async ({ page }) => {
    await openScrubPage(page);
    await seedTerm(page, 'kaelen');

    expect(await detect(page, 'we ran kaelen drills today')).not.toContain('kaelen');
    expect(await detect(page, 'client kaelen tacted 8 of 10')).toContain('kaelen');

    // And the drafting path masks it, not only the overlay.
    const sent = await page.evaluate(async () => {
      const t = 'client kaelen tacted 8 of 10';
      const r = await window.NotesScrub.review({ freeText: t, newNote: true, tool: 'bt' });
      return window.NotesScrub.applyMap(t, r.map);
    });
    expect(sent.toLowerCase()).not.toContain('kaelen');
  });
});

test.describe('a role cue beats a merged stopword', () => {
  test('a role cue beats a scrub-config stopword', async ({ page }) => {
    await openScrubPage(page, { stopwords: ['penny', 'tavion'] });
    await waitForStopwordMerge(page);

    expect(await detect(page, 'client Penny tacted 8 of 10.')).toContain('penny');
    expect(await detect(page, 'client Tavion tacted 8 of 10.')).toContain('tavion');
    expect(await detect(page, 'client tavion tacted 8 of 10.')).toContain('tavion');
    expect(await detect(page, 'mom Tavion called at pickup.')).toContain('tavion');
  });

  test('a built-in stopword after a cue stays a stopword', async ({ page }) => {
    await openScrubPage(page, { stopwords: ['tavion'] });
    await waitForStopwordMerge(page);
    // "Mom" and "Client" are built-in stopwords. A cue in front of them is two
    // role words in a row, not a person, and must not mask the role word.
    expect(await detect(page, 'We met with the client Mom today.')).not.toContain('mom');
    expect(await detect(page, 'The BT Client chart was updated.')).not.toContain('client');
  });
});

test.describe('a merged stopword on FIRST_NAMES', () => {
  test('a scrub-config stopword on FIRST_NAMES is not merged', async ({ page }) => {
    await openScrubPage(page, { stopwords: ['penny', 'tavion'] });
    await waitForStopwordMerge(page);

    // No cue anywhere: only the merge decides these.
    expect(await detect(page, 'We saw Penny at the park.')).toContain('penny');
    expect(await detect(page, 'we saw penny at the park')).toContain('penny');
  });

  test('a joined scrub-config stopword that holds one is not merged either, and the built-in list holds no learned name', async ({ page }) => {
    await openScrubPage(page, { stopwords: ['mary-beth', 'tavion'], firstNames: ['kaelen'] });
    await waitForStopwordMerge(page);
    const sent = await page.evaluate(async () => {
      const t = 'We met Mary-Beth today.';
      const r = await window.NotesScrub.review({ freeText: t, newNote: true, tool: 'bt' });
      return window.NotesScrub.applyMap(t, r.map);
    });
    expect(sent).not.toMatch(/mary|beth/i);
    expect(await page.evaluate(() => window.NotesGate._scrub.builtInFirstNames().includes('kaelen'))).toBe(false);
    expect(await page.evaluate(() => window.NotesGate._scrub.holdsFirstName('kaelen'))).toBe(true);
  });
});

test.describe('the device non-PII store', () => {
  for (const OLD_KEY of [V1_KEY, V2_KEY]) {
    test(`the ${OLD_KEY} device non-PII key is removed on load without a getItem`, async ({ page }) => {
      await openScrubPage(page);
      // Synthetic entry, seeded by this test into this test's own browser.
      await page.evaluate((k) => localStorage.setItem(k, JSON.stringify([{ term: 'quillon', certifiedAt: '2026-01-01T00:00:00Z' }])), OLD_KEY);

      // Record every key read through getItem from the first script on.
      await page.addInitScript(() => {
        const reads = [];
        const orig = Storage.prototype.getItem;
        Storage.prototype.getItem = function (k) { reads.push(String(k)); return orig.call(this, k); };
        window.__storageReads = reads;
      });
      await page.reload();
      await page.waitForFunction(() => !!(window.NotesGate && window.NotesScrub));

      const out = await page.evaluate((k) => ({
        readOld: window.__storageReads.includes(k),
        hasOld: Object.prototype.hasOwnProperty.call(localStorage, k),
      }), OLD_KEY);
      expect(out.readOld).toBe(false);
      expect(out.hasOld).toBe(false);
      // The removed entry no longer exempts anything.
      expect(await detect(page, 'We ran Quillon drills today.')).toContain('quillon');
    });
  }

  test('admin-approved terms still sync to the device store', async ({ page }) => {
    await openScrubPage(page, { serverTerms: [{ term: 'quillon', certifiedAt: '2026-01-01T00:00:00Z' }] });
    await page.waitForFunction(() =>
      !window.NotesScrub._detect('We ran Quillon drills today.').map((n) => n.toLowerCase()).includes('quillon'));

    const keys = await page.evaluate(() => Object.keys(localStorage));
    expect(keys).toContain(V3_KEY);
    expect(keys).not.toContain(V1_KEY);
    expect(keys).not.toContain(V2_KEY);
  });

  test('a term deleted on the server is gone from the device after the next sync', async ({ page }) => {
    await page.addInitScript((k) => localStorage.setItem(k, JSON.stringify([{ term: 'quillon', certifiedAt: '2026-01-01T00:00:00Z' }])), V3_KEY);
    await openScrubPage(page, { serverTerms: [] });
    await page.waitForFunction((k) => JSON.parse(localStorage.getItem(k) || '[]').length === 0, V3_KEY);
    expect(await detect(page, 'We ran Quillon drills today.')).toContain('quillon');
  });
});

test('the gate reads the same role cues as cueRole()', async ({ page }) => {
  // notes-scrub.js decides a cue for the screen list and the token path; the
  // gate decides it for the exemptions. Two lists that drift would let a cue
  // count in one place and not the other.
  const src = readFileSync(path.join(process.cwd(), 'assets/notes-scrub.js'), 'utf8');
  const decl = src.slice(src.indexOf('var CUE_WORDS ='), src.indexOf(';', src.indexOf('var CUE_WORDS =')));
  const scrubCues = [...decl.matchAll(/"([^"]*)"/g)].map((m) => m[1]).join('');
  await openScrubPage(page);
  const gateCues = await page.evaluate(() => window.NotesGate._scrub.roleCueWords());
  expect(scrubCues.length).toBeGreaterThan(0);
  expect(gateCues).toBe(scrubCues);
});
