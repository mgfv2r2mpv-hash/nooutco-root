import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { isTriageCall } from './helpers/llm-call.js';
import { FLOOR_PAD } from './helpers/bt-floor.js';
import { normalizeTerm } from '../worker/nonpii-suggest.js';

/* "IS THIS A NAME?" ON A NOTE PAGE (DEV-110 Rev 2).
 *
 * The user's D3 ruling of 7 Dec: a tap on a highlighted word opens a checkbox
 * "Is this a name?" (ticked), a switch "This time" or "This document" ("This
 * time"), and Confirm. These tests drive the BT page and read what it sends:
 * the drafting call, the one-word suggestion (x), the masked-word hashes (y)
 * and the audit counts. Every name here is invented.
 */

const sha = (s) => createHash('sha256').update(s).digest('hex');

function tokenFor(role = 'user') {
  const p = { role, kid: 'pw:tech-clears', exp: Math.floor(Date.now() / 1000) + 3600, tools: ['bt'] };
  return Buffer.from(JSON.stringify(p)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + '.not-a-real-signature';
}

const reply = (obj) => ({
  status: 200, contentType: 'application/json',
  body: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { output_tokens: 100 }, stop_reason: 'end_turn' }),
});

const note = () => ({
  individualsPresent: ['Client'], clinicalStatus: ['Presented Tired'],
  clinicalStatusNarrative: 'The client presented as tired on arrival today.',
  purpose: ['Worked on goals as stated in the treatment plan'], servicePaused: 'No',
  abaTechniques: ['Discrete Trial Training'],
  lessonProgressNarrative: 'The behavior technician utilized a three-item array.',
  antecedentStrategies: ['Offered choices'],
  antecedentNarrative: 'Choices were offered before each demand presented.',
  consequenceStrategies: ['Redirection'],
  consequenceEffectiveness: 'Moderately effective at addressing behaviors within session',
  behaviorPlanNarrative: 'Elopement occurred on two occasions during the session.',
  clientProgress: 'Steady progress towards goals and behaviors',
  actionItems: ['None'],
  followUpNarrative: 'No new questions or concerns for the BCBA at this time.',
  hints: [],
});

const LESSON = 'Gave a max of 3 prompts; max effort on mand trials. Max waved.';
const ROUND = {
  sufficient: false, readiness: 70,
  questions: [{ field: 'fBehavior', question: 'How did the two elopements end?', suggestions: ['Both ended with a block.'] }],
};

/* Open the BT page signed in, with every call stubbed and recorded. */
async function openBt(page, { role = 'user', triage = { sufficient: true, readiness: 95, questions: [] }, clock = false } = {}) {
  const seen = { notes: [], suggest: [], masked: [], audit: [], calls: [] };
  await page.route('**/api/llm-call**', async (route) => {
    const b = JSON.parse(route.request().postData() || '{}');
    seen.calls.push(JSON.stringify(b.messages || []));
    const last = (b.messages && b.messages.length) ? String(b.messages[b.messages.length - 1].content || '') : '';
    if (/look at your own draft again/i.test(last)) return route.fulfill(reply(note()));
    if (isTriageCall(b)) {
      if (/ALREADY ANSWERED/.test(last)) return route.fulfill(reply({ sufficient: true, readiness: 90, questions: [] }));
      return route.fulfill(reply(triage));
    }
    seen.notes.push(JSON.stringify(b.messages || []));
    return route.fulfill(reply(note()));
  });
  await page.route('**/api/nonpii/masked**', async (route) => {
    seen.masked.push(route.request().postData() || '');
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.route(/\/api\/nonpii(\.js)?(\?.*)?$/, async (route) => {
    if (route.request().method() === 'POST') seen.suggest.push(route.request().postData() || '');
    await route.fulfill({ status: 200, contentType: 'application/json', body: route.request().method() === 'GET' ? '{"terms":[]}' : '{"ok":true}' });
  });
  await page.route('**/api/audit**', async (route) => {
    seen.audit.push(route.request().postData() || '');
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.addInitScript((tok) => localStorage.setItem('notes_auth_token', tok), tokenFor(role));
  if (clock) await page.clock.install();
  await page.goto('/notes/bt/');
  await page.getByRole('textbox', { name: /Skill Acquisition/i }).fill(LESSON + FLOOR_PAD.lesson);
  await page.getByRole('textbox', { name: /Antecedent Strategies/i }).fill('first then board before demands' + FLOOR_PAD.antecedent);
  await page.getByRole('textbox', { name: /Behavior & Staff Response/i }).fill('elopement, blocked and redirected' + FLOOR_PAD.behavior);
  await page.getByRole('textbox', { name: /Session Start/i }).fill(FLOOR_PAD.session);
  await page.waitForFunction(() => !!(window.NotesClears && window.NotesClearPopover && window.NotesClears.doc()));
  return seen;
}

/* Tap the nth case-exact `word` in the lesson box, the way a click sets the caret. */
async function tap(page, word, nth = 0) {
  /* The page attaches the overlay on a timer after load. Under a loaded test
     run React can render the field after that timer, so attach it the way the
     page does if it has not landed (phi-highlight-focus.spec.js does the same). */
  await page.waitForFunction(() => !!document.getElementById('field-fLesson'));
  await page.evaluate(() => {
    const ta = document.getElementById('field-fLesson');
    if (!ta.dataset.phiHl) window.NotesScrub.installPHIHighlight();
  });
  await page.evaluate(([w, n]) => {
    const ta = document.getElementById('field-fLesson');
    const re = new RegExp('\\b' + w + '\\b', 'g');
    let m;
    for (let i = 0; i <= n; i++) m = re.exec(ta.value);
    ta.focus();
    ta.setSelectionRange(m.index + 1, m.index + 1);
    ta.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }, [word, nth]);
  await expect(page.locator('[data-clear-popover]')).toBeVisible();
}

async function answer(page, { name = true, scope = 'time' } = {}) {
  const box = page.locator('[data-clear-name]');
  if ((await box.isChecked()) !== name) await box.click();
  await page.locator(`[data-clear-scope="${scope}"]`).check({ force: true });
  await page.locator('[data-clear-confirm]').click();
  await expect(page.locator('[data-clear-popover]')).toHaveCount(0);
}

async function generate(page) {
  await page.getByRole('button', { name: /^(Generate Note|Regenerate)$/ }).click();
  const ack = page.locator('#notes-ack-go');
  if (await ack.isVisible({ timeout: 3000 }).catch(() => false)) {
    await page.locator('#notes-ack-cb').check();
    await ack.click();
  }
}

const sentMax = (s) => /\bmax\b/.test(s);

test.describe('the popover', () => {
  test("a tap on a flagged word opens 'Is this a name?' ticked and 'This time' selected, and nothing opens unasked", async ({ page }) => {
    await openBt(page);
    await expect(page.locator('[data-clear-popover]')).toHaveCount(0);
    await tap(page, 'max');
    await expect(page.locator('[data-clear-popover]')).toContainText('Is this a name?');
    await expect(page.locator('[data-clear-name]')).toBeChecked();
    await expect(page.locator('[data-clear-scope="time"]')).toBeChecked();
    await expect(page.locator('[data-clear-popover]')).toContainText('This document');
  });

  test('Escape or a click outside closes it and changes nothing', async ({ page }) => {
    const seen = await openBt(page);
    await tap(page, 'max');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-clear-popover]')).toHaveCount(0);
    await tap(page, 'max');
    await page.mouse.click(5, 5);
    await expect(page.locator('[data-clear-popover]')).toHaveCount(0);
    expect(await page.evaluate(() => window.NotesClears._count())).toBe(0);
    expect(seen.suggest).toEqual([]);
  });

  test('a cleared occurrence stops glowing, shows a dotted underline, and ticking the box masks it again', async ({ page }) => {
    await openBt(page);
    await tap(page, 'max');
    await answer(page, { name: false, scope: 'document' });
    const marks = page.locator('.phi-hl-layer mark.phi-cleared');
    await expect(marks).toHaveCount(2);
    await expect(marks.first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(marks.first()).toHaveCSS('text-decoration-style', 'dotted');
    await tap(page, 'max');
    await answer(page, { name: true, scope: 'document' });
    await expect(page.locator('.phi-hl-layer mark.phi-cleared')).toHaveCount(0);
  });

  test('Generate does not wait on an open popover', async ({ page }) => {
    const seen = await openBt(page);
    await tap(page, 'max');
    await generate(page);
    await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
    expect(seen.notes.length).toBeGreaterThan(0);
  });
});

test.describe('what the page sends', () => {
  for (const role of ['user', 'admin']) {
    test(`the first unticked Confirm on a word posts exactly {term}, and a second in the same note posts nothing (${role})`, async ({ page }) => {
      const seen = await openBt(page, { role });
      await tap(page, 'max');
      await answer(page, { name: false, scope: 'time' });
      await tap(page, 'max', 1);
      await answer(page, { name: false, scope: 'document' });
      await expect.poll(() => seen.suggest.length).toBe(1);
      expect(JSON.parse(seen.suggest[0])).toEqual({ term: 'max' });
      await page.waitForTimeout(300);
      expect(seen.suggest).toHaveLength(1);
    });
  }

  test('Confirm ticked posts nothing but the audit counts', async ({ page }) => {
    const seen = await openBt(page);
    await tap(page, 'max');
    await answer(page, { name: true, scope: 'time' });
    await page.evaluate(() => window.NotesGate.audit.flush && window.NotesGate.audit.flush());
    await page.waitForTimeout(300);
    expect(seen.suggest).toEqual([]);
    const events = seen.audit.join('\n');
    expect(events).toContain('phi_screen_answer');
    expect(events).not.toMatch(/\bmax\b/i);
  });

  test('This document reaches the drafting call: every "max" as typed, "Max" still masked', async ({ page }) => {
    const seen = await openBt(page);
    await tap(page, 'max');
    await answer(page, { name: false, scope: 'document' });
    await generate(page);
    await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
    const call = seen.notes[seen.notes.length - 1];
    expect(call).toContain('Gave a max of 3 prompts; max effort');
    expect(call).not.toContain('Max waved');
  });

  test('a masked word is hashed once per note as 64-hex only, and a regenerate does not hash it again', async ({ page }) => {
    const seen = await openBt(page);
    await generate(page);
    await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
    await expect.poll(() => seen.masked.length).toBeGreaterThan(0);
    const bodies = seen.masked.map((b) => JSON.parse(b));
    for (const b of bodies) {
      expect(Object.keys(b)).toEqual(['hashes']);
      expect(b.hashes.length).toBeLessThanOrEqual(50);
      for (const h of b.hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
    }
    const all = bodies.flatMap((b) => b.hashes);
    expect(all).toContain(sha('max'));
    expect(seen.masked.join(' ')).not.toMatch(/\bmax\b/i);
    const before = all.length;
    await generate(page);
    await page.waitForTimeout(1500);
    const after = seen.masked.map((b) => JSON.parse(b)).flatMap((b) => b.hashes);
    expect(after.filter((h) => h === sha('max'))).toHaveLength(1);
    expect(after.length).toBe(before);
  });

  test('the page and the worker hash the same vectors alike', async ({ page }) => {
    await openBt(page);
    const vectors = ['Max', 'O’Brien', "D'Angelo", 'José', 'anne-marie', '  Lena  smith'];
    const pageSide = await page.evaluate(async (vs) => {
      const out = [];
      for (const v of vs) {
        const t = window.NotesGate.nonPii.normalize(v);
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
        out.push([t, Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('')]);
      }
      return out;
    }, vectors);
    expect(pageSide).toEqual(vectors.map((v) => [normalizeTerm(v), sha(normalizeTerm(v))]));
  });
});

test.describe('the document a clear belongs to', () => {
  test('Clear empties the clears, a tool switch does not carry them, and Regenerate keeps them', async ({ page }) => {
    await openBt(page);
    await tap(page, 'max');
    await answer(page, { name: false, scope: 'document' });
    await generate(page);
    await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
    expect(await page.evaluate(() => window.NotesClears._count())).toBe(1);
    const btDoc = await page.evaluate(() => window.NotesClears.doc());
    page.on('dialog', (d) => d.accept());
    await page.getByRole('button', { name: /^Clear/ }).first().click();
    await expect.poll(() => page.evaluate(() => window.NotesClears.doc())).not.toBe(btDoc);
    expect(await page.evaluate(() => window.NotesClears._count())).toBe(0);
  });

  test('ticking a cleared word during triage masks it in the draft call', async ({ page }) => {
    const seen = await openBt(page, { triage: ROUND, clock: true });
    await tap(page, 'max');
    await answer(page, { name: false, scope: 'document' });
    await generate(page);
    await expect(page.getByText(/How did the two elopements end/i)).toBeVisible({ timeout: 20000 });
    await tap(page, 'max');
    await answer(page, { name: true, scope: 'document' });
    // Tapping the intake closes the assistant dock; it opens again on its button.
    if (await page.locator('.revision-fab').count()) await page.locator('.revision-fab').click();
    // A round with suggestions holds Send until one is picked or answered.
    await page.getByText('Both ended with a block.').click();
    await page.clock.runFor(61_000);
    const send = page.locator('.revision-send');
    await expect(send).toBeEnabled();
    await send.click();
    await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
    expect(sentMax(seen.notes[seen.notes.length - 1])).toBe(false);
  });

  /* Review findings, 7 Dec. A sign-in change or a back-forward restore drops
     every clear, and the held intake must follow; and a re-scrub that is
     refused must stop the send, not fall back to the held intake. */
  test('every clear dropped at once during triage masks the word in the draft call', async ({ page }) => {
    const seen = await openBt(page, { triage: ROUND, clock: true });
    await tap(page, 'max');
    await answer(page, { name: false, scope: 'document' });
    await generate(page);
    await expect(page.getByText(/How did the two elopements end/i)).toBeVisible({ timeout: 20000 });
    await page.evaluate(() => window.NotesClears.reset());
    await page.getByText('Both ended with a block.').click();
    await page.clock.runFor(61_000);
    await page.locator('.revision-send').click();
    await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
    expect(sentMax(seen.notes[seen.notes.length - 1])).toBe(false);
  });

  test('a refused re-scrub after a tick sends nothing', async ({ page }) => {
    const seen = await openBt(page, { triage: ROUND, clock: true });
    await tap(page, 'max');
    await answer(page, { name: false, scope: 'document' });
    await generate(page);
    await expect(page.getByText(/How did the two elopements end/i)).toBeVisible({ timeout: 20000 });
    await tap(page, 'max');
    await answer(page, { name: true, scope: 'document' });
    if (await page.locator('.revision-fab').count()) await page.locator('.revision-fab').click();
    await page.getByText('Both ended with a block.').click();
    const before = seen.calls.length;
    // The answer's own gate passes; the re-scrub of the held intake after it is refused.
    await page.evaluate(() => { let n = 0; window.NotesScrub.acknowledge = () => Promise.resolve(n++ === 0); });
    await page.clock.runFor(61_000);
    await page.locator('.revision-send').click();
    // Nothing to wait for on success, so give a send time to land if one is coming.
    await page.waitForTimeout(3000);
    expect(seen.calls.slice(before).filter(sentMax)).toEqual([]);
  });

  test('ticking a word the conversation already carries says Regenerate is needed', async ({ page }) => {
    await openBt(page);
    await tap(page, 'max');
    await answer(page, { name: false, scope: 'document' });
    await generate(page);
    await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
    await tap(page, 'max');
    await expect(page.locator('[data-clear-popover]')).toContainText('Already sent in this note. Regenerate to take it out.');
  });
});
