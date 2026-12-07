/* Three SAP defects found while investigating why the tool's output was being
 * flagged as AI-generated. None of them is really a detection problem - they are
 * fidelity bugs that the detection work surfaced - so they are pinned here on
 * their own terms.
 *
 * Every assertion in this file fails against bfd66b84.
 *
 * The measured ground truth behind the em-dash and prompt-hierarchy assertions
 * is a batch of seven de-identified human-written SAPs on the same company
 * template: zero em dashes in prose across all seven, and prompt hierarchies
 * running 3 to 7 levels with no occurrence anywhere of the I/G/PV/FV notation
 * the prompt used to mandate. */

const { test, expect } = require('@playwright/test');

async function sapConfig(page) {
  await page.goto('/notes/bcba/index.html?tool=sap');
  await page.waitForFunction(() => !!(window.NOTE_TOOLS && window.NOTE_TOOLS.length));
}

/* THE SHAPE MOVED ON 2026-09-07 AND THESE THREE DEFECTS DID NOT.
 *
 * sap used to return four nested objects and now returns thirteen flat section
 * keys, because a revision that names one section may no longer rewrite the
 * other twelve. reentryRule went with it: it was errorCorrection.reentryRule
 * and is now a top-level key that normalizeOutput folds into the maintenance
 * block as its Note line.
 *
 * So all three assertions below are rewritten against the new keys and none of
 * them is weakened. Each still fails against bfd66b84, and each still fails if
 * the fold is removed. */
test.describe('SAP error-correction Note', () => {
  // Was: the closing Note was pushed onto the parts array unconditionally, so an
  // errorCorrection the model never filled still rendered ~119 characters. The
  // section looked populated to any truthiness or length check, which is exactly
  // the blank-section hole the shape gate exists to catch - except this one
  // slipped past it, because the section was not empty.
  test('an empty error-correction block renders nothing at all', async ({ page }) => {
    await sapConfig(page);
    const out = await page.evaluate(() => {
      const sap = window.NOTE_TOOLS.find((t) => t.id === 'sap');
      return {
        empty: sap.normalizeOutput({}).errorCorrectionMaintenance,
        ruleOnly: sap.normalizeOutput({
          reentryRule: 'After 3 consecutive probes below criteria, contact the BCBA.',
        }).errorCorrectionMaintenance,
      };
    });

    expect(out.empty, 'normalizeOutput({}) must not fabricate an error-correction section').toBe('');
    // And the flat shape's own version of the same hole: a re-entry rule with no
    // block to append it to must not become a section consisting of one Note.
    expect(out.ruleOnly, 'a re-entry rule alone must not render a section').toBe('');
  });

  // Was: the probe count was hardcoded to "2 consecutive maintenance probes"
  // while the model independently wrote a maintenance schedule in
  // generalization.maintenance that could say something else entirely. Nothing
  // reconciled the two, so a plan could instruct the technician to escalate on a
  // cadence its own maintenance criteria contradicted.
  test('the re-entry rule comes from the model, not a hardcoded probe count', async ({ page }) => {
    await sapConfig(page);
    const rendered = await page.evaluate(() => {
      const sap = window.NOTE_TOOLS.find((t) => t.id === 'sap');
      return sap.normalizeOutput({
        errorCorrectionInitial: '(1) Block access.',
        errorCorrectionMaintenance: '(1) Re-present once.',
        reentryRule: 'After 3 consecutive weekly probes below 80%, contact BCBA.',
      }).errorCorrectionMaintenance;
    });

    expect(rendered).toContain('After 3 consecutive weekly probes below 80%');
    expect(rendered, 'the hardcoded 2-probe line must not survive a model-supplied rule')
      .not.toContain('After 2 consecutive maintenance probes');
  });

  test('reentryRule is contracted in the response schema', async ({ page }) => {
    await sapConfig(page);
    const schema = await page.evaluate(() => {
      const sap = window.NOTE_TOOLS.find((t) => t.id === 'sap');
      return { required: sap.responseSchema.required, keys: Object.keys(sap.responseSchema.properties) };
    });

    expect(schema.required, 'an optional reentryRule is one the model may omit').toContain('reentryRule');
    expect(schema.keys).toContain('reentryRule');
  });
});


/* THE SYSTEM PROMPT LEFT THIS REPO, card DEV-111. The tests below used to read
 * both sap.buildSystem() and the logged-out buildLabeledPrompt(). sap.js no
 * longer carries a system prompt or a triage prompt, so every assertion on
 * those now runs against the stored copies in voice-module:
 * prompt-api/test/sap_design-prompt-content.test.js and
 * prompt-api/test/sap_design_triage-prompt-content.test.js.
 *
 * What stays here guards the logged-out surface, which is now a short basic
 * prompt plus the section labels and format lines. Assertions that held on the
 * old labeled prompt's long guidance (the who-reads-it-when line, the actor
 * ceilings, the payer-facing terminology) are dropped for that surface on
 * purpose: it is basic by ruling, and public-prompt-is-basic.spec.js caps its
 * guidance. The format-line assertions that still hold are kept. */
const labeledPrompt = (page) => page.evaluate(() =>
  window.NOTE_TOOLS.find((t) => t.id === 'sap').buildLabeledPrompt({ goal: 'g', sapSpecs: '' }));

test.describe('SAP prompt-hierarchy fidelity', () => {
  // Was: the prompt hardcoded a four-level I/G/PV/FV scheme and a style rule
  // reading "always I, G, PV, FV notation unless specs specify otherwise"
  // whose only escape hatch is sapSpecs, an optional field. In the seven-plan
  // human corpus the level counts are 6, 3, 5, 6, 5, 3 and 7. Not one is four,
  // and PV/FV appear nowhere. A technician runs whatever is on the page, so a
  // three-level hierarchy silently rendered as four is a fidelity defect.
  test('the logged-out prompt does not mandate a fixed four-level I/G/PV/FV hierarchy', async ({ page }) => {
    await sapConfig(page);
    const text = await labeledPrompt(page);

    expect(text, 'labeled prompt still prescribes Partial Verbal').not.toMatch(/PV\b/);
    expect(text, 'labeled prompt still prescribes Full Verbal').not.toMatch(/FV\b/);
    expect(text, 'labeled prompt still forces the always-I-G-PV-FV rule')
      .not.toMatch(/always I, G, PV, FV/i);
  });
});

test.describe('SAP teaching strategy', () => {
  // Teaching Strategy was capped at "[Method name]. [One sentence on application
  // - no rationale paragraph.]" and was the one section that flagged in BOTH
  // plan #1 and plan #4 of the human corpus. The cap produced exactly the shape
  // the detector recognises: a bare, actor-less description of the method in the
  // abstract. Plan #5 scored 7% with a five-bullet Teaching Strategy naming the
  // actual schedule and contingencies for that program.
  test('names the strategy and explains how it applies to this program', async ({ page }) => {
    await sapConfig(page);
    const text = await labeledPrompt(page);

    expect(text, 'labeled prompt still caps Teaching Strategy at one sentence')
      .not.toMatch(/One sentence on application/i);
    expect(text, 'labeled prompt should ask how the strategy applies to this program')
      .toMatch(/applies to THIS program/);
  });
});

test.describe('SAP error-correction register', () => {
  // Error correction flagged in plans #1 and #5 for the same reason Teaching
  // Strategy did: bare imperatives describing the generic procedure with no
  // actor and no particulars ("Immediately provide the most intrusive prompt to
  // evoke the correct response"). Steps now name who does what and the actual
  // prompt level or contingency for the program. The mid-trial brevity bound
  // this once pinned was refuted; voice-module pins that it stays out.
  test('EC steps ask for actor and condition', async ({ page }) => {
    await sapConfig(page);
    const text = await labeledPrompt(page);

    expect(text, 'labeled prompt should ask EC steps to name the actor')
      .toMatch(/name who does what/);
    expect(text, 'labeled prompt should tie EC steps to this program')
      .toMatch(/prompt level, stimuli or contingency/);
  });
});

test.describe('SAP length and actor rules', () => {
  // Length: the original prompt said "keep every section as short as
  // operationally complete allows". He ruled that technicians read the plan in
  // advance and need enough detail to recall their training. Brevity was the
  // wrong default, and the logged-out prompt must not bring it back.
  test('length follows operational completeness, not brevity', async ({ page }) => {
    await sapConfig(page);
    const text = await labeledPrompt(page);
    expect(text, 'labeled prompt still tells the model to compress')
      .not.toMatch(/as short as operationally complete allows/);
  });

  // Actor: the maintainer ruled to warn against saturating, but not to set a
  // number, because the right rate depends on the section. A rate would have
  // been the obvious move and was explicitly rejected.
  test('actor-naming has no hard number', async ({ page }) => {
    await sapConfig(page);
    const text = await labeledPrompt(page);
    expect(text, 'labeled prompt hard-codes an actor-naming rate')
      .not.toMatch(/one sentence in (four|4)|25% of sentences/i);
  });

  // Lesson Set Up was "actual setup steps only". Per the maintainer it covers
  // arrangement, learner readiness, and moment-picking including when to pause
  // and what has to be true to resume.
  test('Lesson Set Up covers readiness and pause/resume, not just arrangement', async ({ page }) => {
    await sapConfig(page);
    const text = await labeledPrompt(page);

    expect(text, 'labeled prompt still limits Lesson Set Up to setup steps')
      .not.toMatch(/actual setup steps only/);
    expect(text, 'labeled prompt should ask how to judge readiness').toMatch(/learner is ready/);
    expect(text, 'labeled prompt should ask when to pause and resume').toMatch(/resume/);
  });
});

test.describe('SAP gap questions', () => {
  // The shared engine asks the clinician up to three questions before drafting,
  // for every tool, SAP included. A SAP is a program plan with no session behind
  // it, so the session-note default is the wrong prompt. What SAP triage asks
  // (the learner, never the plan mechanics) and its coherence check are pinned
  // against the stored prompt in voice-module,
  // prompt-api/test/sap_design_triage-prompt-content.test.js. What the page
  // still owns is how it frames the intake it hands that prompt.
  test('SAP triage frames its input as a goal and specifications, not raw notes', async ({ page }) => {
    await sapConfig(page);
    const intro = await page.evaluate(() =>
      (window.NOTE_TOOLS.find((t) => t.id === 'sap').triageIntro || ''));

    expect(intro).toMatch(/GOAL AND SPECIFICATIONS/);
    expect(intro, 'a plan is not a set of raw session notes').not.toMatch(/RAW NOTES/);
  });

  // An override the engine never reads is the failure this pins: the property
  // can exist on the tool and the default still go out on the wire.
  test('the engine sends SAP\'s triage prompt, not its own default', async ({ page }) => {
    const posted = [];
    await page.route('**/api/llm-call**', async (route) => {
      posted.push(JSON.parse(route.request().postData() || '{}'));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify({ sufficient: true, questions: [] }) }],
          usage: { output_tokens: 40 },
          stop_reason: 'end_turn',
        }),
      });
    });

    const payload = { role: 'user', kid: 'test-kid', exp: Math.floor(Date.now() / 1000) + 3600, tools: ['sap'] };
    const token = Buffer.from(JSON.stringify(payload)).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + '.not-a-real-signature';

    await page.goto('/notes/bcba/index.html?tool=sap');
    await page.evaluate((t) => localStorage.setItem('notes_auth_token', t), token);
    await page.goto('/notes/bcba/index.html?tool=sap');
    await page.waitForFunction(() => !!(window.NOTE_TOOLS && window.NOTE_TOOLS.length));

    await page.getByRole('textbox', { name: /Treatment Goal/i })
      .fill('The learner will label 10 common objects in 80% of opportunities across 3 sessions.');
    await page.getByRole('button', { name: /Generate SAP/i }).click();

    // Clear the scrub gate: a once-per-load acknowledgement, then a name review
    // only when the detector finds candidates.
    const ack = page.locator('#notes-ack-go');
    if (await ack.isVisible({ timeout: 5000 }).catch(() => false)) {
      await page.locator('#notes-ack-cb').check();
      await expect(ack).toBeEnabled();
      await ack.click();
    }
    const review = page.locator('#notes-scrub-go');
    if (await review.isVisible({ timeout: 1500 }).catch(() => false)) await review.click();

    await expect.poll(() => posted.length, { timeout: 20000 }).toBeGreaterThan(0);

    const triageCall = posted[0];

    /* sap is migrated, so it sends no prompt text on any call and names the
     * stored copy instead. The prompt itself is asserted where it lives:
     * voice-module's prompt-api/test/sap_design_triage-prompt-content.test.js
     * pins what it asks, and prompts.test.js there proves the stored copy is
     * that prompt and not the generic one.
     *
     * What is still only checkable here is the wire. sap can carry its
     * override, the store can hold it correctly, and the engine can still send
     * "triage" - in which case the call succeeds, the model answers, and the
     * clinician is asked about behavior counts instead of prompt hierarchies. */
    expect(triageCall.prompt_kind, 'the engine asked for the session-note default for a SAP')
      .toBe('sap_design_triage');
    expect(typeof triageCall.system, 'a migrated tool must send no prompt text')
      .not.toBe('string');
    expect(typeof triageCall.systemPrompt).not.toBe('string');
    expect(triageCall.messages[0].content).toMatch(/GOAL AND SPECIFICATIONS/);
  });
});

test.describe('SAP em dashes', () => {
  // Zero em dashes appear in prose across all seven human plans. The house
  // convention, visible in the corpus, is a plain hyphen ("* I - Independent").
  // The stored system and triage prompts are checked in voice-module; this is
  // the one model-facing prompt the browser still builds.
  test('no model-facing prompt contains an em dash', async ({ page }) => {
    await sapConfig(page);
    const text = await labeledPrompt(page);
    const hits = (text.match(/.{0,40}[\u2014\u2013].{0,40}/g) || []);
    expect(hits, `labeled prompt still contains em dashes:\n${hits.join('\n')}`).toEqual([]);
  });
});
