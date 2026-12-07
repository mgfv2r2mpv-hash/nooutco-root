import { test, expect } from '@playwright/test';

/* KALEB'S ASSESSMENT NOTE, 2026-10-04: "decent okay quality on the merits but
 * 100% AI suspect and registers as generated rather than my voice". On the
 * merits it also ticked Client Observation and Review results with parent when
 * neither happened, invented a comparison ("unsupervised baseline"), and kept a
 * guess his own answer had overturned. The fixes in the prompt the Assessment
 * tool sends live in the voice-module store now (card DEV-111) and are pinned
 * there in prompt-api/test/assess-prompt-content.test.js. Here, each test pins
 * the code that holds a pick, and the last pins the header every tool's answers
 * ride under. */

async function assess(page) {
  await page.goto('/notes/bcba/index.html');
  await page.waitForFunction(() => (window.NOTE_TOOLS || []).some((t) => t.id === 'assess'));
}

test.describe('Review results with parent is held by code', () => {
  const norm = (page, raw, ctx) => page.evaluate(({ raw, ctx }) =>
    window.NOTE_TOOLS.find((t) => t.id === 'assess').normalizeOutput(raw, ctx), { raw, ctx });
  const PICKED = { activities: ['Functional Behavior Assessment', 'Review results with parent'], reporting: [], narrative: 'x', results: 'y', hints: [] };

  test('notes with no parent or caregiver in them cannot carry the pick, and a hint says so', async ({ page }) => {
    await assess(page);
    const out = await norm(page, PICKED, { intake: 'BCBA reviewed FBA data across the authorization and updated the background sections.' });
    expect(out.activities).toEqual(['Functional Behavior Assessment']);
    expect(out.hints.some((h) => /parent/i.test(h.detail || ''))).toBe(true);
  });

  test('notes that name a parent keep it', async ({ page }) => {
    await assess(page);
    const out = await norm(page, PICKED, { intake: 'Met with mom and dad for an hour to go over the results.' });
    expect(out.activities).toContain('Review results with parent');
  });

  test('without the intake (not a draft) the pick is left as it came', async ({ page }) => {
    await assess(page);
    const out = await norm(page, PICKED);
    expect(out.activities).toContain('Review results with parent');
  });
});

test('every tool reads an answer that corrects the notes as the version that stands', async ({ page }) => {
  await page.goto('/notes/bcba/index.html');
  await page.waitForFunction(() => typeof window.ANSWERS_HEADER === 'string');
  const header = await page.evaluate(() => window.ANSWERS_HEADER);
  expect(header).toContain('where an answer corrects the notes, the answer wins and what it corrected goes');
});
