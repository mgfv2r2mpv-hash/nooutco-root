import { test, expect } from '@playwright/test';

/* The maintainer sent one narrative in two versions with everything else held
 * constant: his original scored 53% on QuillBot, his own edit scored 0%.
 *
 * The scorer already shipped rated the 53% version as the BETTER of the two,
 * because sentence count, length, burstiness and opener variety were identical
 * between them. Everything that moved was word choice and clause construction,
 * which no structural measure can see. That is the gap these tests close.
 *
 * The pair is used verbatim as a known-bad and known-good, which nothing else
 * in this project has had. */

const BAD = "The behavior technician proactively offered the client choice of task and task "
  + "order when possible and choice of session area within the home to support engagement. "
  + "The technician also used first-then language (Premack principle) to structure task "
  + "transitions. Additionally, the behavior technician delivered non-contingent attention "
  + "(NCR) throughout the session regardless of the client's behavior, which altered the "
  + "client's motivational state by ensuring attention was available independent of "
  + "behavioral response. These strategies supported the client's participation across the session.";

const GOOD = "The BT offered the client choice of task / task order when possible, and choice "
  + "of session area within the home to increase engagement. The technician also used "
  + "first-then language (Premack principle) to structure task transitions. Additionally, the "
  + "behavior technician delivered non-contingent attention (NCR) during the session "
  + "regardless of the client's behavior, which decreased the client's motivation for "
  + "attention, because attention was available independent of problem behaviors. These "
  + "strategies supported the client's participation across the session.";

test.describe('flagged construction measurement', () => {
  test('separates the 53% version from the 0% version', async ({ page }) => {
    await page.goto('/notes/bcba/index.html?tool=sap');
    await page.waitForFunction(() => !!window.NoteMetrics);

    const out = await page.evaluate(([bad, good]) => ({
      bad: window.NoteMetrics.measure(bad),
      good: window.NoteMetrics.measure(good),
    }), [BAD, GOOD]);

    // The whole point: this must move in the direction the detector moved.
    expect(out.bad.flaggedPer100, 'the 53% version must carry more flagged constructions')
      .toBeGreaterThan(out.good.flaggedPer100);

    // And each component individually, so a single dominant term cannot mask a
    // regression in the others.
    expect(out.bad.emptyAdverbs).toBeGreaterThan(out.good.emptyAdverbs);
    expect(out.bad.participialCausals).toBeGreaterThan(out.good.participialCausals);
    expect(out.bad.abstractStates).toBeGreaterThan(out.good.abstractStates);
    expect(out.good.abstractStates, 'the edited version has none left').toBe(0);
  });

  test('the structural score alone does NOT separate them, which is why this exists', async ({ page }) => {
    await page.goto('/notes/bcba/index.html?tool=sap');
    await page.waitForFunction(() => !!window.NoteMetrics);

    const out = await page.evaluate(([bad, good]) => ({
      bad: window.NoteMetrics.measure(bad),
      good: window.NoteMetrics.measure(good),
    }), [BAD, GOOD]);

    // Documented rather than asserted as desirable: the structural signals are
    // flat or backwards across a 53 point detector swing. If a future change
    // makes them genuinely discriminate, this test should be revisited, not
    // deleted, because the conclusion it guards would have changed.
    expect(Math.abs(out.bad.burstiness - out.good.burstiness)).toBeLessThan(0.05);
    expect(out.bad.openerVariety).toBe(out.good.openerVariety);
  });
});

/* WHAT MOVED, card DEV-111. Every test in this file that read a system prompt
 * (buildSystem() or window.NoteRegisterRules) pinned text the public files no
 * longer carry. Those assertions now run against the stored prompts in
 * voice-module, prompt-api/test/{bt,sup,assess,parent,sap_design}-prompt-content.test.js.
 * What stays here is page behaviour: the metrics above, and the hint catalogs
 * and normalizer below. */

/* A RULE THE TOOL CANNOT OBEY IS NOT A RULE.
 *
 * Two FLAG rules in the shared session-note block route into the hint
 * mechanism by name: an opinion with no observation behind it, and a feeling
 * with nothing attached, both become an `ambiguous_item` hint rather than a
 * deletion. Checking that the INSTRUCTION is in the prompt is not enough; the
 * tool has to accept the answer.
 *
 * It once would not, on two of the four. `code` is an enum built from each
 * tool's own HINT_CATALOG, and normalizeHints drops any code the catalog does
 * not hold, so on bt and sup both rules were unobeyable while their wording sat
 * in the prompt: the model is told to emit ambiguous_item, the schema forbids
 * the value, and the finding is lost with nothing anywhere saying so.
 *
 * The shared rules now live only in the stored prompts, so this half reads a
 * pinned list. voice-module's prompt-api/test/{bt,sup,assess,parent}-prompt-content.test.js
 * pins that the stored rules name exactly these codes (RULE_HINT_CODES there).
 * Change both lists together.
 */
const RULE_HINT_CODES = ['ambiguous_item'];

test.describe('every hint code the shared rules name is one the tool will accept', () => {
  /* bt included. It is the highest-volume tool, and it is not registered on the
     same page as the other three. window.NOTE_TOOLS holds only the ones its own
     page loaded, so a list gathered from one page silently excludes the other. */
  const PAGES = {
    '/notes/bcba/index.html?tool=sup': ['sup', 'assess', 'parent'],
    '/notes/bt/': ['bt'],
  };
  const ALL_SESSION_TOOLS = ['bt', 'sup', 'assess', 'parent'];

  // Walk both pages and merge, so "did not load" means the tool is genuinely
  // missing rather than that this test looked in one place.
  async function acrossPages(page, collect) {
    const out = {};
    for (const [url, ids] of Object.entries(PAGES)) {
      await page.goto(url);
      await page.waitForFunction(() => !!(window.NOTE_TOOLS && window.NOTE_TOOLS.length));
      Object.assign(out, await page.evaluate(collect, ids));
    }
    return out;
  }

  /* A rule names a code by its underscore, because "the hint reaches the person
     who can still fill it in" is a sentence and "an ambiguous_item hint" is a
     code. That works only while every code a rule could name has an underscore
     in it, so the assumption is pinned here: a future single-word code would
     slip past the reader in voice-module and this is what says so. */
  test('every hint code is shaped so the rules can name it unambiguously', async ({ page }) => {
    const codes = await acrossPages(page, (ids) => {
      const out = {};
      for (const id of ids) {
        const t = window.NOTE_TOOLS.find((x) => x.id === id);
        out[id] = t ? Object.keys(t.hintCatalog || {}) : null;
      }
      return out;
    });
    for (const id of ALL_SESSION_TOOLS) {
      expect(codes[id], `${id} did not load`).toBeTruthy();
      for (const code of codes[id]) {
        // "other" is the escape hatch and no rule names it by code.
        if (code === 'other') continue;
        expect(code, `${id}'s "${code}" has no underscore, so a rule naming it would not be found`)
          .toMatch(/_/);
      }
    }
  });

  test('and every tool that gets those rules accepts every code they name', async ({ page }) => {
    const codes = await acrossPages(page, (ids) => {
      const out = {};
      for (const id of ids) {
        const t = window.NOTE_TOOLS.find((x) => x.id === id);
        out[id] = t ? Object.keys(t.hintCatalog || {}) : null;
      }
      return out;
    });

    expect(RULE_HINT_CODES.length, 'the pinned list names no codes').toBeGreaterThan(0);
    for (const id of ALL_SESSION_TOOLS) {
      expect(codes[id], `${id} did not load`).toBeTruthy();
      for (const code of RULE_HINT_CODES) {
        expect(codes[id], `${id} is told to emit "${code}" and its catalog rejects it`)
          .toContain(code);
      }
    }
  });

  /* The schema and the normalizer are two separate gates on the same value and
     both read the catalog, so a code has to survive both. Asserting on the
     catalog alone would pass on a build where the normalizer was changed to
     filter against something else. */
  test('an ambiguous_item hint survives normalization rather than being dropped', async ({ page }) => {
    const kept = await acrossPages(page, (ids) => {
      const rows = {};
      for (const id of ids) {
        const t = window.NOTE_TOOLS.find((x) => x.id === id);
        if (!t) { rows[id] = null; continue; }
        const section = t.formSections
          .map((s) => (typeof s === 'string' ? s : s.id || s.key))
          .filter(Boolean)[0];
        const out = t.normalizeOutput({
          hints: [{ section, code: 'ambiguous_item', detail: "'frustrated' has no observation", rank: 1, kind: 'register' }],
        });
        rows[id] = (out.hints || []).map((h) => h.code);
      }
      return rows;
    });

    for (const id of ALL_SESSION_TOOLS) {
      expect(kept[id], `${id} did not load`).toBeTruthy();
      expect(kept[id], `${id} dropped the hint its own rules asked for`).toContain('ambiguous_item');
    }
  });
});

/* The opening sup tells the model to use when no technician was present. It
   rides in the user prompt the browser still sends, so it stays pinned here
   while the system prompt's wording is pinned in the prompt store. DEV-38,
   F-P7 A: "BCBA" bare at a sentence start, "the BCBA" inside one. */
test('sup\'s no-technician opening says the BCBA', async ({ page }) => {
  await page.goto('/notes/bcba/index.html');
  await page.waitForFunction(() => !!(window.NOTE_TOOLS && window.NOTE_TOOLS.length));
  const user = await page.evaluate(() => window.NOTE_TOOLS.find((t) => t.id === 'sup').buildUserPrompt({ btPresent: false }));
  expect(user).toContain("'No technician was present; the BCBA performed…'");
  expect(user).not.toContain('Behavior Analyst performed');
});
