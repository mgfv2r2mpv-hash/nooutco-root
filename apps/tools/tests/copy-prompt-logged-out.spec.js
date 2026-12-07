import { test, expect } from '@playwright/test';
import { FLOOR_PAD } from './helpers/bt-floor.js';

/* THE LOGGED-OUT GENERATE PROMPT BUTTON, END TO END (card DEV-111).
 *
 * His ruling of 2026-08-04: "If someone is not logged in, they get a basic-ass
 * prompt from the copy prompt button." F-P12 answer A made that literal: each
 * tool's public file holds a short basic prompt, approved word for word on the
 * spec, then the tool's own section labels and format lines, then the
 * visitor's notes after the scrubber has run over them.
 *
 * Synthetic notes only. "Jacob" is there to prove the scrubber ran: a name
 * typed into the notes must not reach the prompt a visitor copies. */

const BASIC = {
  bt: 'You are a behavior technician writing a session note. The technician is the author; name them "BT". Use only the facts in the notes below and add no activity, number or event that is not there. Write plain third-person clinical prose. Leave a section empty if the notes say nothing for it.',
  sup: 'You are a BCBA writing a supervision session note. The BCBA is the author; name them "BCBA". Use only the facts in the notes below and add no activity, number or event that is not there. Write plain third-person clinical prose. Leave a section empty if the notes say nothing for it.',
  parent: 'You are a BCBA writing a parent and caregiver training note. The BCBA is the author; name the actors "BCBA" and "Caregiver". Use only the facts in the notes below and add no activity, number or event that is not there. Write plain third-person clinical prose. Leave a section empty if the notes say nothing for it.',
  assess: 'You are a BCBA writing an assessment session note. The BCBA is the author; name them "BCBA". Use only the facts in the notes below and add no result, number or event that is not there. Write plain third-person clinical prose. Leave a section empty if the notes say nothing for it.',
  sap: 'You are a BCBA writing a Skill Acquisition Program for behavior technicians. Design the teaching procedure from standard ABA practices, and state no fact about the learner that is not given below. Write in plain operational language.',
};

const NAME = 'Jacob';

/* Each tool's page, how to fill its required inputs, a line of its own labels,
 * and a phrase from the notes that must arrive intact. */
const CASES = {
  sup: {
    url: '/notes/bcba/index.html?tool=sup',
    fill: async (page) => {
      await page.getByRole('button', { name: 'Yes', exact: true }).click();
      await page.getByRole('textbox', { name: /Session Notes/i }).fill(`${NAME} tacted colors at the table, 8 of 10 correct.`);
    },
    label: 'OUTPUT FORMAT',
    kept: 'tacted colors at the table, 8 of 10 correct.',
  },
  parent: {
    url: '/notes/bcba/index.html?tool=parent',
    fill: async (page) => {
      await page.getByRole('textbox', { name: /Session Notes/i }).fill(`Caregiver practiced first-then language with ${NAME} during snack.`);
    },
    label: 'OUTPUT FORMAT',
    kept: 'practiced first-then language with',
  },
  assess: {
    url: '/notes/bcba/index.html?tool=assess',
    fill: async (page) => {
      await page.getByRole('textbox', { name: /Summary Notes of Activities/i }).fill(`Ran a paired-stimulus preference assessment with ${NAME}.`);
    },
    label: 'OUTPUT FORMAT',
    kept: 'Ran a paired-stimulus preference assessment with',
  },
  bt: {
    url: '/notes/bt/',
    fill: async (page) => {
      await page.getByRole('textbox', { name: /Session Start/i }).fill(FLOOR_PAD.session);
      await page.getByRole('textbox', { name: /Skill Acquisition/i }).fill(`${NAME} matched pictures to sample` + FLOOR_PAD.lesson);
      await page.getByRole('textbox', { name: /Antecedent Strategies/i }).fill('first-then board before demands' + FLOOR_PAD.antecedent);
      await page.getByRole('textbox', { name: /Behavior & Staff Response/i }).fill('no behaviors of concern' + FLOOR_PAD.behavior);
    },
    label: 'OUTPUT FORMAT',
    kept: 'matched pictures to sample',
  },
  sap: {
    url: '/notes/bcba/index.html?tool=sap',
    fill: async (page) => {
      await page.getByRole('textbox', { name: /Treatment Goal/i }).fill(`${NAME} will request a break using a picture card in 4 of 5 opportunities.`);
    },
    label: 'REFINED TREATMENT GOAL',
    kept: 'will request a break using a picture card in 4 of 5 opportunities.',
  },
};

test.describe('a logged-out visitor gets the basic prompt', () => {
  for (const [id, c] of Object.entries(CASES)) {
    test(`${id}: the basic prompt, the tool's labels and the scrubbed notes`, async ({ page }) => {
      await page.goto(c.url);
      await c.fill(page);
      await page.getByRole('button', { name: 'Generate Prompt' }).click();

      const box = page.locator('textarea[readonly]');
      await expect(box).toBeVisible();
      const prompt = await box.inputValue();

      expect(prompt.startsWith(BASIC[id]), `${id} does not open with its approved basic prompt`).toBe(true);
      expect(prompt).toContain(c.label);
      expect(prompt).toContain(c.kept);
      expect(prompt, 'a name in the notes reached the prompt unscrubbed').not.toContain(NAME);
    });
  }
});
