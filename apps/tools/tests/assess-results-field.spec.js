import { test, expect } from '@playwright/test';

/* The assessment note form has TWO required rich-text fields, and the tool
 * drafted one of them.
 *
 * WHAT HE SENT. A screenshot of the live ReThink form on 2026-08-31 showing
 * "Brief Summary of Activities Completed *" and, directly beneath it, "Results
 * of Assessment *". Both carry the required marker. The tool produced the first
 * and the BCBA wrote the second by hand every time.
 *
 * WHY IT IS A SECOND SECTION AND NOT MORE SENTENCES. Everything the engine does
 * per-section derives from the schema's section enum: revising one field
 * without touching the other, the empty-narrative gate, and which sections the
 * expert reads. Appending findings to `narrative` would have filled one EHR box
 * with both fields' content and left the other empty, which is the same hand
 * work in a worse shape.
 *
 * THE SPLIT IS THE POINT. His own sample content divides cleanly: the summary
 * says what the Behavior Analyst DID and carries no findings, results says what
 * the assessment FOUND. A model given two fields and no boundary writes the
 * same paragraph twice, so the boundary is asserted here rather than assumed.
 */

const BCBA_PAGE = '/notes/bcba/index.html';

const ready = async (page) => {
  await page.goto(BCBA_PAGE);
  await page.waitForFunction(() => !!(window.NOTE_TOOLS && window.NOTE_TOOLS.length));
};

const assess = (page, fn) =>
  page.evaluate(`(${fn.toString()})(window.NOTE_TOOLS.find((t) => t.id === 'assess'))`);

test.describe('the form has two narratives and so does the tool', () => {
  test.beforeEach(async ({ page }) => { await ready(page); });

  test('both fields are declared, in the order the EHR form shows them', async ({ page }) => {
    const narratives = await assess(page, (t) =>
      t.formSections.filter((s) => s.kind === 'narrative').map((s) => [s.key, s.heading]));
    expect(narratives).toEqual([
      ['narrative', 'Brief Summary of Activities Completed'],
      ['results', 'Results of Assessment'],
    ]);
  });

  /* #118. The example intake taught the verdict word the prompt now refuses,
     so a clinician copying its shape handed the model "resolved" to repeat. */
  test('the example intake describes each condition by what the client did', async ({ page }) => {
    const shown = await assess(page, (t) => t.inputs.map((s) => s.placeholder || '').join('\n'));
    expect(shown).toContain('Crying stopped in the tangible condition; kept going in the attention-only condition');
    expect(shown).not.toContain('condition resolved it');
  });

  /* The id is the whole integration, so it is asserted on its own. A heading
     with no matching section id renders a box the engine cannot revise. */
  test('results is a section id, which is what the engine keys everything off', async ({ page }) => {
    const sections = await assess(page, (t) => t.responseSchema.properties.hints.items.properties.section.enum);
    expect(sections).toContain('results');
  });

  test('the schema requires results, so a draft cannot come back without it', async ({ page }) => {
    const schema = await assess(page, (t) => ({
      required: t.responseSchema.required,
      results: t.responseSchema.properties.results,
    }));
    // Required because the EHR field is required. Optional here would hand the
    // BCBA a blank box the form will not let them submit.
    expect(schema.required).toContain('results');
    expect(schema.results).toEqual({ type: 'string' });
  });

  test('normalizeOutput carries results through, and defaults it rather than dropping the key', async ({ page }) => {
    const out = await assess(page, (t) => ({
      kept: t.normalizeOutput({ narrative: 'a', results: 'b', hints: [] }),
      empty: t.normalizeOutput({ narrative: 'a', hints: [] }),
      wrongType: t.normalizeOutput({ results: { not: 'a string' }, hints: [] }),
    }));
    expect(out.kept.results).toBe('b');
    // A missing key becomes an empty string, never undefined: the engine reads
    // S.output[id] to decide whether a narrative is empty, and undefined and ""
    // are the same to it only by luck.
    expect(out.empty.results).toBe('');
    expect(out.wrongType.results).toBe('');
  });
});

/* WHERE THE PROMPT HALF WENT. The system prompt left the public files with card
 * DEV-111, so what it tells the model about the two fields (did versus found,
 * scores in results, findings by domain, function hedged to its evidence, the
 * analysis kept for the Behavior Analyst, the absence ban and its finding
 * carve-out, the two hint codes and their section, and the JSON block's results
 * key) is pinned in voice-module, against the stored prompt, in
 * prompt-api/test/assess-prompt-content.test.js. */

test.describe('the two new hint codes clear every gate the tool has', () => {
  /* The defect this suite already caught once on bt and sup: a code has to
     clear the schema enum, normalizeHints, AND the tool's own prompt list, and
     a code that clears two of the three is silently dropped with nothing
     anywhere saying so.

     CROSS-REPO PIN. The prompt-list gate is in the voice-module store now, and
     voice-module prompt-api/test/assess-prompt-content.test.js pins the same
     list as ASSESS_RESULTS_HINT_CODES_B. Change both lists together. */
  const NEW_CODES = ['no_results', 'unscored_instrument'];

  test.beforeEach(async ({ page }) => { await ready(page); });

  for (const code of NEW_CODES) {
    test(`${code} is in the schema enum the model is constrained to`, async ({ page }) => {
      const codes = await assess(page, (t) => t.responseSchema.properties.hints.items.properties.code.enum);
      expect(codes).toContain(code);
    });

    test(`${code} survives normalizeHints instead of being filtered out`, async ({ page }) => {
      const out = await assess(page, `(t) => t.normalizeOutput({ hints: [{ section: 'results', code: '${code}', detail: 'VB-MAPP', rank: 1, kind: 'thin' }] })`);
      expect(out.hints.map((h) => h.code)).toEqual([code]);
    });
  }

  test('an unknown code is still dropped, so the gate did not just get opened', async ({ page }) => {
    const out = await assess(page, (t) =>
      t.normalizeOutput({ hints: [{ section: 'results', code: 'not_a_real_code', detail: 'x', rank: 1, kind: 'thin' }] }));
    expect(out.hints).toEqual([]);
  });
});

test.describe('the logged-out copy-prompt path gets the field too', () => {
  /* His 2026-08-04 ruling keeps the copy-prompt path a logged-out feature, so a
     clinician who never signs in still pastes a prompt that produces both
     fields. A format block that listed one of them would send that clinician
     back to writing the second by hand, which is the whole defect. */
  test('the labeled block asks for both narratives, in form order', async ({ page }) => {
    await ready(page);
    const labeled = await assess(page, (t) => t.buildLabeledPrompt({ summaryNotes: 'VB-MAPP administered.' }));
    const summaryAt = labeled.indexOf('BRIEF SUMMARY OF ACTIVITIES COMPLETED [narrative]');
    const resultsAt = labeled.indexOf('RESULTS OF ASSESSMENT [narrative]');
    expect(summaryAt).toBeGreaterThan(-1);
    expect(resultsAt).toBeGreaterThan(summaryAt);
  });
});

test.describe('the intake asks for what the second field needs', () => {
  /* A field the tool must draft and the form never asks about produces an empty
     box or an invented one. The placeholder is where a BCBA learns what to
     type, so it carries a findings example rather than only activities. */
  test('the summary input prompts for findings as well as activities', async ({ page }) => {
    await ready(page);
    const input = await assess(page, (t) => t.inputs.find((i) => i.id === 'summaryNotes'));
    expect(input.hint).toMatch(/Findings:/);
    expect(input.hint).toMatch(/Results of Assessment/);
    expect(input.placeholder).toMatch(/23\.5 milestone points/);
    expect(input.placeholder).toMatch(/attention-only condition/);
  });
});
