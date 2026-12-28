import { test, expect } from '@playwright/test';

/* A FLAGGED WORD CLEARED FOR ONE PAGE LOAD (DEV-110 Rev 2).
 *
 * The user's 7 Dec rulings: a non-admin can only clear a word as not a name for
 * that page load, never persisted; "This time" is the tapped occurrence and
 * "This document" every occurrence in the note, so 80 "max" take one Confirm.
 * These tests pin what a clear changes in the scrub, and what it never changes:
 * a role cue anywhere, an identifier, a two-word name, another note.
 *
 * scrub-test.html loads notes-gate.js, notes-clears.js and notes-scrub.js with
 * no React, so the swap is tested on its own. Every name here is invented.
 */

function tokenFor(kid = 'kid-clears-1', role = 'user') {
  const payload = { role, kid, exp: Math.floor(Date.now() / 1000) + 3600, tools: ['bt'] };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64}.sig`;
}

async function openScrubPage(page, { posted = null, terms = [] } = {}) {
  await page.route('**/api/nonpii**', (route) => {
    if (posted && route.request().method() === 'POST') posted.push(route.request().url() + ' ' + (route.request().postData() || ''));
    const get = route.request().method() === 'GET';
    return route.fulfill({ status: 200, contentType: 'application/json', body: get ? JSON.stringify({ terms }) : '{"ok":true}' });
  });
  await page.route('**/api/scrub-config**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"stopwords":[],"firstNames":[]}' }));
  await page.route('**/api/audit**', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"stubbed"}' }));
  await page.addInitScript((t) => { localStorage.setItem('notes_auth_token', t); }, tokenFor());
  await page.goto('/notes/scrub-test.html');
  await page.waitForFunction(() => !!(window.NotesGate && window.NotesClears && window.NotesScrub && window.NotesScrub.pageClear));
  await page.evaluate(() => window.NotesClears.setDoc('bt#1'));
}

const INTAKE = 'Gave a max of 3 prompts; max effort on mand trials. Max waved.';

/* Scrub one intake field the way the engine does: review the swapped text,
   apply the map to the swapped field, put the clears back. */
function scrubIntake(page, fields) {
  return page.evaluate(async (f) => {
    return window.NotesClears.keepingClears(f, async (swapped, restore) => {
      const joined = Object.keys(swapped).map((k) => swapped[k]).join('\n');
      const review = await window.NotesScrub.review({ freeText: joined, seen: [] });
      const out = {};
      Object.keys(swapped).forEach((k) => { out[k] = restore(window.NotesScrub.applyMap(swapped[k], review.map)); });
      return { out, names: review.map.filter((m) => !m.identifier && !m.roleWord).map((m) => m.name.toLowerCase()) };
    });
  }, fields);
}

/* Confirm on the nth occurrence of `word` (case-exact) in `text`. */
function clearAt(page, { field = 'lesson', text, word, nth = 0, scope = 'time', name = false }) {
  return page.evaluate((o) => {
    let at = -1;
    let from = 0;
    for (let i = 0; i <= o.nth; i++) {
      const re = new RegExp('\\b' + o.word + '\\b', 'g');
      re.lastIndex = from;
      const m = re.exec(o.text);
      at = m ? m.index : -1;
      from = at + 1;
    }
    return window.NotesScrub.pageClear({ field: o.field, text: o.text, start: at, end: at + o.word.length, name: o.name, scope: o.scope });
  }, { field, text, word, nth, scope, name });
}

test.describe('what a clear lets through', () => {
  test('unticked, This time: only the tapped occurrence goes as typed', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', nth: 0 });
    const { out } = await scrubIntake(page, { lesson: INTAKE });
    expect(out.lesson).toMatch(/^Gave a max of 3 prompts; \[[A-Z]+\] effort/);
    expect(out.lesson).not.toMatch(/Max waved/);
  });

  test('unticked, This document: every case-exact occurrence in every field goes as typed, and Max stays masked', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    const { out } = await scrubIntake(page, { lesson: INTAKE, behavior: 'Used max prompts.' });
    expect(out.lesson).toContain('Gave a max of 3 prompts; max effort');
    expect(out.lesson).not.toContain('Max waved');
    expect(out.behavior).toBe('Used max prompts.');
  });

  test('80 occurrences clear with one Confirm', async ({ page }) => {
    await openScrubPage(page);
    const text = Array.from({ length: 80 }, () => 'Used max prompts.').join(' ');
    await clearAt(page, { text, word: 'max', scope: 'document' });
    const { out } = await scrubIntake(page, { lesson: text });
    expect((out.lesson.match(/\bmax\b/g) || []).length).toBe(80);
  });

  test('a This time clear on the second max in one sentence leaves the first masked', async ({ page }) => {
    await openScrubPage(page);
    const text = 'Max prompts at max intensity today.';
    await clearAt(page, { text, word: 'max', nth: 0 });
    const t2 = 'Gave max prompts at max intensity today.';
    await clearAt(page, { field: 'behavior', text: t2, word: 'max', nth: 1 });
    const { out } = await scrubIntake(page, { behavior: t2 });
    expect(out.behavior).toMatch(/^Gave \[[A-Z]+\] prompts at max intensity/);
  });

  test('an edit to the sentence lapses a This time clear', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', nth: 0 });
    const edited = INTAKE.replace('Gave a max of 3', 'Gave a max of 4');
    const { out } = await scrubIntake(page, { lesson: edited });
    expect(out.lesson).not.toContain('a max of 4');
  });
});

test.describe('what a clear never lets through', () => {
  test('a role cue anywhere in the text masks a cleared word again, in either scope, lowercase cue included', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    await clearAt(page, { text: INTAKE, word: 'Max', nth: 0 });
    const { out } = await scrubIntake(page, { lesson: INTAKE + ' Later client max left.' });
    expect(out.lesson).not.toMatch(/\bmax\b/i);
  });

  test('a cue in one intake field masks a cleared word in another', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    const { out } = await scrubIntake(page, { lesson: INTAKE, behavior: 'Picked up by mom max at three.' });
    expect(out.lesson).not.toMatch(/\bmax\b/);
  });

  test('a cued occurrence offers no clear', async ({ page }) => {
    await openScrubPage(page);
    const text = 'Worked with client Max on mands.';
    const res = await clearAt(page, { text, word: 'Max' });
    expect(res.ok).toBe(false);
    const st = await page.evaluate((t) => window.NotesClears.status('lesson', t, t.indexOf('Max'), t.indexOf('Max') + 3), text);
    expect(st.cued).toBe(true);
  });

  test('a two-word mark offers no clear', async ({ page }) => {
    await openScrubPage(page);
    const text = 'Max Smith waved at the door.';
    const res = await page.evaluate((t) => window.NotesScrub.pageClear({ field: 'lesson', text: t, start: 0, end: 9, name: false, scope: 'time' }), text);
    expect(res.ok).toBe(false);
    // The overlay marks each word, so a tap lands on "Max" alone: still refused.
    const one = await clearAt(page, { text, word: 'Max' });
    expect(one.ok).toBe(false);
    const second = await clearAt(page, { text: 'Max-Smith and Ana Lee waved.', word: 'Ana' });
    expect(second.ok).toBe(false);
  });

  /* Review finding, 7 Dec: a "This document" clear of a lone word must not
     reach the same word inside a two-word name elsewhere, or the model gets
     the first name in clear beside a masked surname. */
  test('a document clear of one word leaves that word masked inside a two-word name', async ({ page }) => {
    await openScrubPage(page);
    const lesson = 'Max waved at the door.';
    const behavior = 'Later Max Smith arrived for pickup.';
    await clearAt(page, { field: 'lesson', text: lesson, word: 'Max', scope: 'document' });
    const { out } = await scrubIntake(page, { lesson, behavior });
    expect(out.lesson).toContain('Max waved');
    expect(out.behavior).not.toContain('Max');
    expect(out.behavior).not.toContain('Smith');
    const st = await page.evaluate((t) => window.NotesClears.status('behavior', t, t.indexOf('Max'), t.indexOf('Max') + 3), behavior);
    expect(st.cleared).toBe(false);
  });

  test('a word inside an address or record number keeps its identifier token after any clear', async ({ page }) => {
    await openScrubPage(page);
    const text = 'Met at 12 Max Street for MRN 448812. Max prompts given.';
    // The tap lands on the second "Max"; the first sits inside the address.
    await clearAt(page, { text, word: 'Max', nth: 1, scope: 'document' });
    const { out } = await scrubIntake(page, { lesson: text });
    expect(out.lesson).not.toContain('12 Max Street');
    expect(out.lesson).not.toContain('448812');
    expect(out.lesson).toContain('Max prompts given.');
  });

  /* Ported from phi-screen-list.spec.js, which tested the old device store:
     a word that sits inside an identifier is refused, whatever the shape. */
  test('a tapped word inside an identifier is refused', async ({ page }) => {
    await openScrubPage(page);
    const refused = await page.evaluate(() => {
      const cases = [
        ['Session ran at 123 Jacob Street today.', 'Jacob'],
        ['Mail jacob@clinic.org after.', 'jacob'],
        ['Chart MRN 88231 reviewed.', 'MRN'],
        ['Billed under policy ABCDEF today.', 'ABCDEF'],
      ];
      return cases.map(([t, w]) => {
        const at = t.indexOf(w);
        const st = window.NotesClears.status('lesson', t, at, at + w.length);
        const res = window.NotesScrub.pageClear({ field: 'lesson', text: t, start: at, end: at + w.length, name: false, scope: 'document' });
        return st.identifier && !res.ok;
      });
    });
    expect(refused).toEqual([true, true, true, true]);
    expect(await page.evaluate(() => window.NotesClears._count())).toBe(0);
  });

  test('no sentinel reaches the scrubbed text or outbound()', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    const { out } = await scrubIntake(page, { lesson: INTAKE });
    expect(/[-]/.test(out.lesson)).toBe(false);
  });

  test('a word cleared everywhere mints no token and is not reported as masked', async ({ page }) => {
    await openScrubPage(page);
    const text = 'Gave a max of 3 prompts; max effort on mand trials.';
    await clearAt(page, { text, word: 'max', scope: 'document' });
    const { names } = await scrubIntake(page, { lesson: text });
    expect(names).not.toContain('max');
  });

  test('ticking the box masks a cleared word again', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document', name: true });
    const { out } = await scrubIntake(page, { lesson: INTAKE });
    expect(out.lesson).not.toMatch(/\bmax\b/);
  });

  test('ticking This time on one occurrence of a document-cleared word masks only that one', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    await clearAt(page, { text: INTAKE, word: 'max', nth: 1, name: true });
    const { out } = await scrubIntake(page, { lesson: INTAKE });
    expect(out.lesson).toMatch(/^Gave a max of 3 prompts; \[[A-Z]+\] effort/);
  });

  test('clears do not reach another document', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    await page.evaluate(() => window.NotesClears.setDoc('parent#1'));
    const { out } = await scrubIntake(page, { lesson: INTAKE });
    expect(out.lesson).not.toMatch(/\bmax\b/);
  });

  test('a sign-in change and a back-forward restore empty the clears', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    expect(await page.evaluate(() => window.NotesClears._count())).toBe(1);
    await page.evaluate((t) => { localStorage.setItem('notes_auth_token', t); window.dispatchEvent(new Event('notes-auth-change')); }, tokenFor('kid-clears-2'));
    expect(await page.evaluate(() => window.NotesClears._count())).toBe(0);
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    expect(await page.evaluate(() => window.NotesClears._count())).toBe(0);
  });

  test('a reload empties the clears', async ({ page }) => {
    await openScrubPage(page);
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    await page.reload();
    await page.waitForFunction(() => !!window.NotesClears);
    await page.evaluate(() => window.NotesClears.setDoc('bt#1'));
    expect(await page.evaluate(() => window.NotesClears._count())).toBe(0);
  });
});

test.describe('a clear stays on the page', () => {
  test('a clear writes nothing to localStorage or IndexedDB', async ({ page }) => {
    await openScrubPage(page);
    const snap = () => page.evaluate(async () => {
      const ls = {};
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); ls[k] = localStorage.getItem(k); }
      const dbs = indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name).sort() : [];
      return { ls, dbs };
    });
    const before = await snap();
    await clearAt(page, { text: INTAKE, word: 'max', scope: 'document' });
    await clearAt(page, { text: INTAKE, word: 'Max', nth: 0 });
    await page.waitForTimeout(300);
    const after = await snap();
    /* The audit buffer is the one key that moves, as it does for every event:
       three integers per Confirm, and never the word (test 19 pins its keys). */
    const AUDIT = 'noaba.audit.buffer.v1';
    expect(after.ls[AUDIT] || '').not.toMatch(/max/i);
    delete after.ls[AUDIT];
    delete before.ls[AUDIT];
    expect(after).toEqual(before);
  });

  test('noaba_screen_ keys are removed on load without a getItem', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('noaba_screen_kid-x', 'ciphertext');
      localStorage.setItem('noaba_screen_admin', 'ciphertext');
      const get = Storage.prototype.getItem;
      window.__screenReads = 0;
      Storage.prototype.getItem = function (k) { if (String(k).indexOf('noaba_screen_') === 0) window.__screenReads += 1; return get.call(this, k); };
    });
    await openScrubPage(page);
    const left = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.indexOf('noaba_screen_') === 0));
    expect(left).toEqual([]);
    expect(await page.evaluate(() => window.__screenReads)).toBe(0);
  });
});

/* The user's 15 Dec ruling (DEV-188): the live list never exempts a word on
   the first-names list. A clear in one note is still the technician's. */
test.describe('a word on the first-names list', () => {
  const openWithCopy = async (page, terms) => {
    await openScrubPage(page, { terms: terms.map((term) => ({ term })) });
    await page.waitForFunction((n) => window.NotesGate.nonPii.load().length === n, terms.length);
  };

  test("a joined name on the device's copy of the live list is masked whole", async ({ page }) => {
    await openWithCopy(page, ['mary-beth', 'quillon']);
    const { out } = await scrubIntake(page, { lesson: 'We met Mary-Beth today.' });
    expect(out.lesson).toMatch(/^We met \[+[A-Z0-9]+\]+ today\.$/);
    // A word off the first-names list is still let through by the live list.
    const other = await scrubIntake(page, { lesson: 'We ran Quillon drills today.' });
    expect(other.out.lesson).toBe('We ran Quillon drills today.');
  });

  test('clearing one in a note leaves it clear in that note', async ({ page }) => {
    await openScrubPage(page);
    const text = 'Played chase with a peer. Then chase again.';
    await clearAt(page, { text, word: 'chase', scope: 'document' });
    const { out } = await scrubIntake(page, { lesson: text });
    expect(out.lesson).toBe(text);
  });
});
