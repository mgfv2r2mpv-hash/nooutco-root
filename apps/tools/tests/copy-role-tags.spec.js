import { test, expect } from '@playwright/test';
import { isTriageCall } from './helpers/llm-call.js';
import { captureClipboard } from './helpers/clipboard.js';

/* COPY DROPS THE BRACKETS OF A ROLE TOKEN. THE TOOL KEEPS THEM.
 *
 * His ruling on DEV-38 (#220), F-P6 C, 2026-12-07: "C and I will accept any
 * lingering pain of it." The tool keeps [CLIENT], which is the shape he audits
 * by (notes-scrub.js, roleTag). Copy hands the EHR CLIENT, and [CAREGIVER-2]
 * becomes CAREGIVER2, so a double-click selects the whole token for a
 * find-and-replace there.
 *
 * Only the nine role tags change. An identifier token and an opaque token keep
 * their shape, and a word typed in "Words for tokens" still replaces its token
 * on screen and on Copy. The copy mark still reads the state's text, so a
 * section does not read as changed the moment it is copied.
 *
 * Every name here is synthetic.
 */

const GOAL =
  'Client will wait up to 60 seconds for a preferred item without behaviors targeted for reduction ' +
  'in 80% of opportunities across 3 consecutive sessions, within 1 authorization period';

const NAME = 'Pippin';

function tokenFor(tools) {
  const payload = { role: 'user', kid: 'pw:copy-role-tags', exp: Math.floor(Date.now() / 1000) + 3600, tools };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64}.local-test`;
}

const SAP_SECTIONS = [
  'refinedGoal', 'purpose', 'teachingStrategy', 'lessonSetUp', 'sd',
  'correctResponse', 'incorrectResponse', 'masteryCriteria', 'promptHierarchy',
  'generalizationCriteria', 'maintenanceCriteria',
  'errorCorrectionInitial', 'errorCorrectionMaintenance',
];

function sapPlan() {
  const plan = {};
  for (const id of SAP_SECTIONS) plan[id] = `The ${id} block, written in full.`;
  plan.purpose = 'Teaches [CLIENT] to wait while [CAREGIVER-2] holds the item.';
  plan.refinedGoal = '[CLIENT] will wait up to 60 seconds for a preferred item.';
  return { ...plan, reentryRule: 'Contact the BCBA.', hints: [], design: [], conflicts: [] };
}

async function mockModel(page) {
  await page.route('**/api/llm-call**', async (route) => {
    const b = JSON.parse(route.request().postData() || '{}');
    let text;
    if (isTriageCall(b)) text = JSON.stringify({ sufficient: true, questions: [] });
    else if ((b.messages || []).length > 1) text = JSON.stringify({ edits: [] });
    else text = JSON.stringify(sapPlan());
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }) });
  });
  await page.route('**/api/expert-pass**', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ terms: [], register: [], hints: [] }),
  }));
  await page.route('**/api/corrections-pass**', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ corrections: [], dropped: 0 }),
  }));
}

async function openSap(page, { aid = false } = {}) {
  const url = '/notes/bcba/index.html?tool=sap' + (aid ? '&aid=1' : '');
  await page.goto(url);
  await page.evaluate((t) => localStorage.setItem('notes_auth_token', t), tokenFor(['sap']));
  await page.reload();
  await page.waitForFunction(() => !!(window.NotesScrub && window.NOTE_TOOLS && window.NOTE_TOOLS.length));
}

async function generateSap(page) {
  await page.getByRole('textbox', { name: /Treatment Goal/i }).fill(GOAL);
  await page.getByRole('button', { name: /Generate SAP/i }).click();
  await expect(page.getByText('Generated SAP Draft')).toBeVisible({ timeout: 30000 });
}

async function draftedSap(page, opts) {
  await mockModel(page);
  await captureClipboard(page);
  await openSap(page, opts);
  await generateSap(page);
}

const box = (page, id) => page.locator(`textarea[data-section-id="${id}"]`);
const lastCopied = (page) => page.evaluate(() => navigator.clipboard.readText());

async function copyCard(page, id) {
  await page.locator(`[data-section-key="${id}"]`).getByRole('button', { name: 'Copy', exact: true }).click();
  return lastCopied(page);
}

test.describe('unbracketRoleTags', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/notes/bcba/index.html');
    await page.waitForFunction(() => !!window.NotesScrub);
  });

  test('drops the brackets of every role tag and joins a number', async ({ page }) => {
    const out = await page.evaluate(() => window.NotesScrub.unbracketRoleTags(
      '[CLIENT] met [CAREGIVER-2], [BT] and [BCBA]; [TEACHER-12] and [STAFF] waited.'));
    expect(out).toBe('CLIENT met CAREGIVER2, BT and BCBA; TEACHER12 and STAFF waited.');
  });

  test('leaves identifier and opaque tokens alone', async ({ page }) => {
    const text = 'Seen [DATE_R1], call [PHONE_1], with [[T101]] and [[T2]]. Not a role: [CLIENTS] [Client].';
    const out = await page.evaluate((t) => window.NotesScrub.unbracketRoleTags(t), text);
    expect(out).toBe(text);
  });

  test('passes a non-string through untouched', async ({ page }) => {
    const out = await page.evaluate(() => [
      window.NotesScrub.unbracketRoleTags(''),
      window.NotesScrub.unbracketRoleTags(null),
      window.NotesScrub.unbracketRoleTags(undefined),
    ]);
    expect(out).toEqual(['', null, undefined]);
  });
});

test.describe('Copy drops the brackets, the box keeps them', () => {
  test('section Copy gives CLIENT for a blank field, and the box still shows [CLIENT]', async ({ page }) => {
    await draftedSap(page);
    await expect(page.getByTestId('put-back-input-[CLIENT]')).toHaveValue('');
    const copied = await copyCard(page, 'purpose');
    expect(copied).toBe('Teaches CLIENT to wait while CAREGIVER2 holds the item.');
    await expect(box(page, 'purpose')).toHaveValue('Teaches [CLIENT] to wait while [CAREGIVER-2] holds the item.');
  });

  test('Copy all gives the same', async ({ page }) => {
    await draftedSap(page);
    await page.getByRole('button', { name: 'Copy All', exact: true }).click();
    const copied = await lastCopied(page);
    expect(copied).toContain('Teaches CLIENT to wait while CAREGIVER2 holds the item.');
    expect(copied).toContain('CLIENT will wait up to 60 seconds');
    expect(copied).not.toMatch(/\[(?:CLIENT|CAREGIVER)(?:-\d+)?\]/);
    await expect(box(page, 'purpose')).toHaveValue('Teaches [CLIENT] to wait while [CAREGIVER-2] holds the item.');
  });

  test('a word typed in Words for tokens still replaces the token on screen and on Copy', async ({ page }) => {
    await draftedSap(page);
    await page.getByTestId('put-back-input-[CLIENT]').fill(NAME);
    await expect(box(page, 'purpose')).toHaveValue(`Teaches ${NAME} to wait while [CAREGIVER-2] holds the item.`);
    const copied = await copyCard(page, 'purpose');
    expect(copied).toBe(`Teaches ${NAME} to wait while CAREGIVER2 holds the item.`);
  });

  test('the copy mark still reads the state\'s text, so a copied section does not read as changed', async ({ page }) => {
    await draftedSap(page, { aid: true });
    const tile = page.locator('[data-section-tile="purpose"]');
    await expect(tile).toHaveAttribute('data-state', 'pending');
    await copyCard(page, 'purpose');
    await expect(tile).toHaveAttribute('data-state', 'copied');
    // A render later it must still be copied: a mark taken from the clipboard's
    // text would hash CLIENT against a state that holds [CLIENT].
    await box(page, 'refinedGoal').click();
    await expect(tile).toHaveAttribute('data-state', 'copied');
  });

  test('the note under the table says Copy drops the brackets', async ({ page }) => {
    await draftedSap(page);
    await expect(page.getByTestId('put-back-panel')).toContainText('A blank field keeps the token. Copy drops its brackets.');
  });
});
