import { test, expect } from '@playwright/test';
import { FLOOR_PAD } from './helpers/bt-floor.js';
import { isTriageCall } from './helpers/llm-call.js';

/* A word the scrubber cannot rule out must come back.
 *
 * The fault this pins, from a note the maintainer drafted on 2026-08-26: a
 * finished note said "(e.g., 'Client 25' repetition)". Client 25 was the colour
 * Red. Running the real scrub over a realistic intake found 30 "names" of which
 * six were people; Mand, Tact and Echoic went to the model as client names, and
 * "Paw Patrol" was ALSO split into a separate "Paw" and "Patrol", which is most
 * of how the numbering reached 25.
 *
 * The cause was a premise, not a typo. The comment above the stopword list said
 * over-scrubbing was safe because it round-trips back identically. That is true
 * on the expert path, which restores. The drafting path never restored, so every
 * false positive was permanent, and the more cautious the detector got the more
 * damage it did.
 *
 * So these tests are written against OUTPUT, not against the map. The mock echoes
 * whatever tokens it was actually sent, which is the only way a round-trip test
 * can fail honestly: a build that sends "Client 25" gets "Client 25" back and the
 * assertion fails on the rendered note, exactly as the maintainer saw it.
 *
 * The other half matters just as much and has its own tests below: a word with
 * real evidence of being a person must still be tokenised and must NOT come back.
 * A round-trip that restores everything would pass every test above this line and
 * would put a client's name in a signed note.
 */

const INTAKE =
  'Client Jacob labeled Cerulean, Fuchsia and Aqua cards correctly. ' +
  'Data collected on Mand, Tact and Echoic trials. ' +
  'Preferred play with the Paw Patrol figures. Mom Sarah called about Thursday.';

async function loggedIn(page) {
  await page.goto('/notes/bt/');
  await page.evaluate(() => {
    const payload = { role: 'user', kid: 'pw:tech-1', tools: ['bt'], exp: Math.floor(Date.now() / 1000) + 3600 };
    const b64 = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    localStorage.setItem('notes_auth_token', `${b64}.local-test`);
  });
  await page.reload();
}

/* The mock echoes the intake it was given straight back into a narrative field.
   That is what makes this two-sided: whatever the page put on the wire is what
   the page gets back, so the rendered note shows the tokens verbatim unless
   something restores them. */
function echoReply(body) {
  /* Echo the clinician's own line back, in whatever form it reached the model.
     A build that sent "Client 25" echoes "Client 25"; a build that sent an opaque
     token echoes the token. Either way the rendered note is the thing under test. */
  const content = ((body.messages || []).map((m) => m.content || '').join('\n')) || '';
  const line = content.split('\n').find((l) => /labeled/.test(l)) || '';
  const echoed = line.trim().slice(0, 400);
  return {
    individualsPresent: ['Client'],
    clinicalStatus: ['Presented Tired'],
    clinicalStatusNarrative: 'The client presented as tired on arrival.',
    purpose: ['Worked on goals as stated in the treatment plan'],
    servicePaused: 'No',
    abaTechniques: ['Discrete Trial Training'],
    lessonProgressNarrative: echoed || 'Nothing echoed.',
    antecedentStrategies: ['Offered choices'],
    antecedentNarrative: 'Choices were offered before each demand.',
    consequenceStrategies: ['Redirection'],
    consequenceEffectiveness: 'Moderately effective at addressing behaviors within session',
    behaviorPlanNarrative: 'Elopement occurred on two occasions.',
    clientProgress: 'Steady progress towards goals and behaviors',
    actionItems: ['None'],
    followUpNarrative: 'Direct staff do not report new questions or concerns for the BCBA.',
    hints: [],
  };
}

async function draft(page, text = INTAKE) {
  const calls = [];
  await page.route('**/api/llm-call**', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (!isTriageCall(body)) calls.push(body);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ content: [{ text: JSON.stringify(echoReply(body)) }] }),
    });
  });

  await loggedIn(page);
  await page.getByRole('textbox', { name: /Skill Acquisition/i }).fill(text + FLOOR_PAD.lesson);
  await page.getByRole('textbox', { name: /Antecedent Strategies/i }).fill('first-then board before demands' + FLOOR_PAD.antecedent);
  await page.getByRole('textbox', { name: /Behavior & Staff Response/i }).fill('elopement, blocked and redirected' + FLOOR_PAD.behavior);
  await page.getByRole('textbox', { name: /Session Start/i }).fill(FLOOR_PAD.session);
  await page.getByRole('button', { name: 'Generate Note' }).click();
  await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
  /* The NOTE, not the page. Two reasons this is not innerText on the body.
     The substitution banner beside the inputs correctly shows "Jacob -> Client"
     so the clinician can put the name back in their EHR, and counting that as a
     leak would fail a working build. And the narratives are EDITABLE, so they are
     textareas, whose values innerText does not see at all - a check that skipped
     them would pass on a build that rendered nothing. */
  const note = page.getByTestId('generated-note');
  const noteText = await note.evaluate((el) =>
    [el.innerText, ...[...el.querySelectorAll('textarea')].map((t) => t.value)].join('\n')
  );
  return { calls, noteText };
}

test.describe('a word with no evidence of being a person comes back', () => {
  test('the colours and the ABA terms survive the round trip', async ({ page }) => {
    const { noteText } = await draft(page);
    // Every one of these was a numbered client token before this change.
    for (const word of ['Cerulean', 'Fuchsia', 'Aqua', 'Mand', 'Tact', 'Echoic']) {
      expect(noteText, `"${word}" did not come back`).toContain(word);
    }
  });

  test('no opaque token is left anywhere a clinician can read it', async ({ page }) => {
    const { noteText } = await draft(page);
    /* ONE BRACKET OR TWO. This asserted /\[\[T\d+\]\]/ until 2026-09-09, which is
       the canonical shape and the one shape a real model does not reliably
       return. A note carrying [T3] passed this line while showing the clinician
       a token, so the assertion is written against the family now. */
    expect(noteText).not.toMatch(/\[{1,2}\s*[Tt]\s*\d+\s*\]{1,2}/);
  });

  test('and the note never says Client with a number on it', async ({ page }) => {
    const { noteText } = await draft(page);
    /* THIS ASSERTION WAS REWRITTEN ON 2026-09-02 BECAUSE THE MINT CHANGED UNDER
       IT. It used to read /\bClient \d+\b/, and that worked as a discriminator
       only while the FIRST person of a role got the bare word "Client" and a
       number meant a false positive. Role tokens are minted "Client--1" now, so
       no space form can exist at all, the old pattern could never match, and the
       test would have gone on passing while proving nothing. REWRITTEN AGAIN
       on 2026-09-28 for the same reason: the mint is [CLIENT] now, and a second
       client [CLIENT-2], so the pattern follows it and keeps the old shape out.

       INTAKE names exactly one person with client evidence, so the note is
       entitled to [CLIENT] and to nothing above it. A build that numbers
       colours as clients still fails here, which is what this test is for. */
    expect(noteText).not.toMatch(/\[CLIENT-\d+\]|Client--\d/);
  });

  test('none of those words reached the model in the clear', async ({ page }) => {
    const { calls } = await draft(page);
    expect(calls.length).toBeGreaterThan(0);
    const sent = JSON.stringify(calls);
    // The round trip is not an excuse to stop scrubbing: the model still never
    // sees the word, it sees a token it cannot interpret.
    for (const word of ['Mand', 'Tact', 'Echoic', 'Paw Patrol']) {
      expect(sent, `"${word}" crossed the wire`).not.toContain(word);
    }
    expect(sent).toMatch(/\[\[T\d+\]\]/);
  });
});

test.describe('a word with evidence of being a person does NOT come back', () => {
  test('the named client and the named parent stay tokenised in the note', async ({ page }) => {
    const { noteText } = await draft(page);
    expect(noteText, 'a client name re-entered the note').not.toContain('Jacob');
    expect(noteText, 'a parent name re-entered the note').not.toContain('Sarah');
  });

  test('and neither of them reached the model', async ({ page }) => {
    const { calls } = await draft(page);
    const sent = JSON.stringify(calls);
    expect(sent).not.toContain('Jacob');
    expect(sent).not.toContain('Sarah');
    expect(sent).toContain('Client');
    expect(sent).toContain('Caregiver');
  });
});

test.describe('the map itself', () => {
  test('a fragment of a longer detection is dropped rather than numbered', async ({ page }) => {
    await loggedIn(page);
    const map = await page.evaluate(async (text) => {
      const r = await window.NotesScrub.review({ freeText: text });
      return r.map.map((e) => ({ name: e.name, token: e.token, restore: !!e.restore }));
    }, INTAKE);
    const names = map.map((e) => e.name);
    expect(names).toContain('Paw Patrol');
    // Both fragments matched nothing once the phrase was taken, and each used to
    // consume a token number of its own.
    expect(names).not.toContain('Paw');
    expect(names).not.toContain('Patrol');
  });

  test('evidence decides which kind of token a word gets', async ({ page }) => {
    await loggedIn(page);
    const map = await page.evaluate(async (text) => {
      const r = await window.NotesScrub.review({ freeText: text });
      return r.map.map((e) => ({ name: e.name, token: e.token, restore: !!e.restore }));
    }, INTAKE);
    const byName = Object.fromEntries(map.map((e) => [e.name, e]));
    expect(byName['Jacob'], 'a cued name should be a kept role token').toMatchObject({ restore: false });
    expect(byName['Jacob'].token).toBe('[CLIENT]');
    expect(byName['Sarah'].token).toBe('[CAREGIVER]');
    expect(byName['Fuchsia'], 'a colour should round-trip').toMatchObject({ restore: true });
    expect(byName['Fuchsia'].token).toMatch(/^\[\[T\d+\]\]$/);
  });

  test('the substitution notice lists only what stays in the note', async ({ page }) => {
    await loggedIn(page);
    const notice = await page.evaluate(async (text) => {
      const r = await window.NotesScrub.review({ freeText: text });
      return window.NotesScrub.noticeText(r.map);
    }, INTAKE);
    expect(notice).toContain('Jacob');
    // Telling a clinician that "Fuchsia" was substituted would report a change that
    // does not survive to the draft.
    expect(notice).not.toContain('[[T');
    expect(notice).not.toContain('Fuchsia →');
  });
});

test.describe('restoring is not prefix-blind', () => {
  test('Client 2 survives a map that also carries Client', async ({ page }) => {
    await loggedIn(page);
    const out = await page.evaluate(() =>
      window.NotesGate._scrub.restoreDeep('Client and Client 2 played.', [
        { name: 'Jacob', token: 'Client' },
        { name: 'Ethan', token: 'Client 2' },
      ])
    );
    // Restoring in map order rewrote the "Client" inside "Client 2" and left
    // "Jacob 2" behind, on the expert path, for as long as numbered roles existed.
    expect(out).toBe('Jacob and Ethan played.');
  });
});

/* ─────────────────────────────────────────────────────────────────────────────
 * AND IT HAS TO SURVIVE THE SECOND TURN.
 *
 * Everything above this line drafts a note and stops. That is why every one of
 * those tests passed on 2026-08-31 while a signed sup note went out reading
 * "T9" and "T4" where two of the clinician's own words belonged.
 *
 * The page kept ONE map and replaced it on every scrub. A revision scrubs only
 * the newly typed instruction - correctly, because the section body is model
 * output already in the conversation - and that replacement threw the draft's
 * opaque tokens away. The model still had them: a revision replays the earlier
 * turns verbatim to keep Anthropic's prefix cache warm, so it copied [[T3]] out
 * of its own history into the new draft, and by then nothing on the page knew
 * [[T3]] had been a word.
 *
 * The mock below reproduces that exactly rather than approximating it. It reads
 * the opaque tokens off the wire and echoes them back, which is the only honest
 * way to write this: a build that has lost the map renders the token, and a
 * build that carried it renders the word.
 * ───────────────────────────────────────────────────────────────────────────── */

const NOTE = {
  individualsPresent: ['Client'],
  clinicalStatus: ['Presented Tired'],
  clinicalStatusNarrative: 'The client presented as tired on arrival.',
  purpose: ['Worked on goals as stated in the treatment plan'],
  servicePaused: 'No',
  abaTechniques: ['Discrete Trial Training'],
  lessonProgressNarrative: 'The behavior technician ran a three-item array.',
  antecedentStrategies: ['Offered choices'],
  antecedentNarrative: 'Choices were offered before each demand.',
  consequenceStrategies: ['Redirection'],
  consequenceEffectiveness: 'Moderately effective at addressing behaviors within session',
  behaviorPlanNarrative: 'Elopement occurred on two occasions.',
  clientProgress: 'Steady progress towards goals and behaviors',
  actionItems: ['None'],
  followUpNarrative: 'Direct staff do not report new questions or concerns for the BCBA.',
  hints: [],
};

const json = (obj) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(obj) }] }),
});

/* Draft, then revise. The revision reply carries whatever opaque tokens the page
   put on the wire in the turns before it, which is what the live model did. */
async function reviseAfterDraft(page, instruction, intakeText = INTAKE, sectionKey = null) {
  let turn = 0;
  const sent = [];
  await page.route('**/api/llm-call**', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (isTriageCall(body)) return route.fulfill(json({ sufficient: true, questions: [] }));
    turn++;
    sent.push(body);
    const content = (body.messages || []).map((m) => m.content || '').join('\n');
    if (turn === 1) {
      // The draft echoes the clinician's line back in whatever form it arrived,
      // so the assistant turn in the conversation carries the tokens too.
      const line = content.split('\n').find((l) => /labeled/.test(l)) || '';
      return route.fulfill(json({ ...NOTE, lessonProgressNarrative: line.trim().slice(0, 400) }));
    }
    const tokens = [...new Set(content.match(/\[\[T\d+\]\]/g) || [])];
    return route.fulfill(json({
      ...NOTE,
      lessonProgressNarrative: tokens.length
        ? `The client labeled ${tokens.join(', ')} cards on nine of ten trials.`
        : 'NO OPAQUE TOKEN REACHED THE MODEL, so this test proved nothing.',
    }));
  });

  await loggedIn(page);
  await page.getByRole('textbox', { name: /Skill Acquisition/i }).fill(intakeText + FLOOR_PAD.lesson);
  await page.getByRole('textbox', { name: /Antecedent Strategies/i }).fill('first-then board before demands' + FLOOR_PAD.antecedent);
  await page.getByRole('textbox', { name: /Behavior & Staff Response/i }).fill('elopement, blocked and redirected' + FLOOR_PAD.behavior);
  await page.getByRole('textbox', { name: /Session Start/i }).fill(FLOOR_PAD.session);
  await page.getByRole('button', { name: 'Generate Note' }).click();
  await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });

  /* Targeting a SECTION is what makes the prompt quote that section's current
     content back to the model. Without it the revision takes the untargeted
     branch, which quotes nothing, and a test of what the quote carries proves
     nothing at all. Clicked at the top-left so the hit lands on the card's
     heading rather than inside the textarea, which the handler ignores. */
  if (sectionKey) {
    await page.locator(`[data-section-key="${sectionKey}"]`).click({ position: { x: 6, y: 6 } });
  }
  await page.locator('.revision-input').fill(instruction);
  await page.locator('.revision-send').click();
  await expect(page.locator('.diff-view').first()).toBeVisible({ timeout: 30000 });
  return { sent };
}

// Everything a clinician can read: the note card's text plus the values of the
// editable narratives, which innerText does not see at all.
const readNote = (page) =>
  page.getByTestId('generated-note').evaluate((el) =>
    [el.innerText, ...[...el.querySelectorAll('textarea')].map((t) => t.value)].join('\n')
  );

test.describe('a revision does not lose the words the draft round-tripped', () => {
  test('the model copies its own tokens forward and the page still puts the words back', async ({ page }) => {
    await reviseAfterDraft(page, 'tighten the lesson narrative');
    await page.locator('.diff-accept').click();

    const noteText = await readNote(page);
    // The reported fault, in the form it was reported: "T9" and "T4" in a note.
    expect(noteText, 'an opaque token survived into the note').not.toMatch(/\[\[T\d+\]\]/);
    expect(noteText, 'a bare token number survived into the note').not.toMatch(/\bT\d+\b/);
    for (const word of ['Cerulean', 'Fuchsia', 'Aqua']) {
      expect(noteText, `"${word}" did not come back after the revision`).toContain(word);
    }
  });

  test('and the token is already gone in the diff, before anything is accepted', async ({ page }) => {
    await reviseAfterDraft(page, 'tighten the lesson narrative');
    // A clinician reads the proposal before accepting it. A token visible here
    // is the same defect one click earlier.
    const diff = await page.locator('.diff-view').first().innerText();
    expect(diff).not.toMatch(/\[\[T\d+\]\]/);
    expect(diff).toContain('Cerulean');
  });

  test('the client name is still withheld from the model on the revision turn', async ({ page }) => {
    const { sent } = await reviseAfterDraft(page, 'tighten the lesson narrative');
    const wire = JSON.stringify(sent);
    // Carrying the map forward must not turn into restoring on the way OUT.
    expect(wire, 'a client name crossed the wire on a later turn').not.toContain('Jacob');
    expect(wire).not.toContain('Sarah');
  });

  /* THE TEST THIS CHANGE MOST NEEDED.
   *
   * Identifiers restore into the draft from 2026-09-19, so S.output holds the
   * clinician's real date. A revision quotes the current section back to the
   * model so it can edit it, and quoting the restored copy would put that date
   * on the wire while the note on screen looked perfectly correct. Nothing on
   * the page would show it; only the request body would.
   *
   * Written against the wire itself rather than against a helper, because the
   * helper is the thing that would be wrong.
   */
  test('a restored date is a token again on the revision turn', async ({ page }) => {
    /* The date goes INSIDE the echoed sentence on purpose. The mock echoes the
       line matching /labeled/, so that is the only text that reaches the note,
       and a date anywhere else in the intake never lands in a section - which
       is how the first version of this test passed against the bug. */
    const DATED = INTAKE.replace('cards correctly.', 'cards correctly on 09/03/2026.');
    const { sent } = await reviseAfterDraft(
      page,
      'tighten the lesson narrative',
      DATED,
      'lessonProgressNarrative',
    );
    expect(sent.length, 'no revision turn was sent, so this proved nothing').toBeGreaterThan(1);
    const quoted = JSON.stringify(sent.slice(1));
    expect(quoted, 'the revision never quoted the section, so this proved nothing')
      .toContain('Current content of that section');

    const wire = JSON.stringify(sent);
    expect(wire, 'the date crossed the wire once identifiers began restoring').not.toContain('09/03/2026');
    // And it went as the token, so the model still knows a date belongs there.
    expect(wire, 'the date was dropped rather than tokenised').toContain('DATE_1');
  });

  test('the substitution banner still says what to put back after a revision', async ({ page }) => {
    await reviseAfterDraft(page, 'tighten the lesson narrative');
    // The banner is the clinician's instruction sheet for their EHR. Replacing
    // it with the revision's own map took "Jacob -> Client" off the screen while
    // Client was still in the note they were about to copy.
    await expect(page.getByText('Removed before sending.', { exact: true })).toBeVisible();
    expect(await page.locator('body').innerText()).toContain('Jacob');
  });
});

test.describe('numbering continues across scrubs of the same note', () => {
  test('a second scrub does not mint a second [[T1]] for a different word', async ({ page }) => {
    await loggedIn(page);
    const out = await page.evaluate(async () => {
      const first = await window.NotesScrub.review({ freeText: 'Worked on Cerulean, Fuchsia and Aqua cards.' });
      const second = await window.NotesScrub.review({
        freeText: 'Also ran Purple and Orange.',
        seen: first.map,
      });
      return {
        first: first.map.map((e) => ({ name: e.name, token: e.token })),
        second: second.map.map((e) => ({ name: e.name, token: e.token })),
        merged: window.NotesScrub.mergeMaps(first.map, second.map).map((e) => e.token),
      };
    });
    const firstTokens = out.first.map((e) => e.token);
    const secondTokens = out.second.map((e) => e.token);
    expect(firstTokens.length).toBeGreaterThan(0);
    expect(secondTokens.length).toBeGreaterThan(0);
    // The collision itself: without seeding, both scrubs start at [[T1]] and
    // restoreDeep then puts whichever word it finds first into the note.
    for (const t of secondTokens) {
      expect(firstTokens, `${t} was issued twice for two different words`).not.toContain(t);
    }
    // And the merged map holds one entry per token.
    expect(new Set(out.merged).size).toBe(out.merged.length);
  });

  test('an identifier token is not reissued for a different number', async ({ page }) => {
    await loggedIn(page);
    const tokens = await page.evaluate(async () => {
      const first = await window.NotesScrub.review({ freeText: 'Mom can be reached at 555-867-5309.' });
      const second = await window.NotesScrub.review({
        freeText: 'Dad prefers 555-201-9988 instead.',
        seen: first.map,
      });
      return [...first.map, ...second.map].filter((e) => e.identifier).map((e) => e.token);
    });
    // This assertion mattered more from 2026-09-19, when identifiers began
    // restoring. It used to mean one token stood for two numbers and neither
    // could be substituted back; it now means the note would show the FIRST
    // number where the clinician wrote the second. Seeding the counts is what
    // prevents it, and this is the test that proves the seeding still runs.
    expect(tokens.length).toBeGreaterThanOrEqual(2);
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  test('merging the same scrub twice does not duplicate it', async ({ page }) => {
    await loggedIn(page);
    const n = await page.evaluate(() => {
      const map = [{ name: 'Jacob', token: 'Client', restore: false }];
      return window.NotesScrub.mergeMaps(map, map).length;
    });
    expect(n).toBe(1);
  });
});

/* THE MODEL DOES NOT HAND THE TOKEN BACK THE WAY IT WAS GIVEN IT.
 *
 * Every test above this line drives a mock that echoes the prompt back
 * byte-perfect, so [[T3]] always returns as [[T3]] and the literal substitution
 * always finds it. That is the one thing a real model will not promise, and it
 * is why the suite stayed green through the fault below.
 *
 * WHAT HE READ ON 2026-09-09, on a signed sup note on production: fourteen
 * ordinary clinical terms rendered as [T1] through [T14] in Goals Analyzed.
 * None of them was PHI. The scrub mints [[Tn]], nothing in the tree converts a
 * double bracket to a single one, and restoreDeep matched the whole token
 * literally - so the single-bracket form the model actually returned matched no
 * entry and rode into the EHR.
 *
 * These tests mangle the token on purpose, which is the negative control the
 * echo mock cannot be.
 */
async function draftWithMangledTokens(page, collapse) {
  await page.route('**/api/llm-call**', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    const reply = JSON.stringify(echoReply(body));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ content: [{ text: collapse(reply) }] }),
    });
  });

  await loggedIn(page);
  await page.getByRole('textbox', { name: /Skill Acquisition/i }).fill(INTAKE + FLOOR_PAD.lesson);
  await page.getByRole('textbox', { name: /Antecedent Strategies/i }).fill('first-then board before demands' + FLOOR_PAD.antecedent);
  await page.getByRole('textbox', { name: /Behavior & Staff Response/i }).fill('elopement, blocked and redirected' + FLOOR_PAD.behavior);
  await page.getByRole('textbox', { name: /Session Start/i }).fill(FLOOR_PAD.session);
  await page.getByRole('button', { name: 'Generate Note' }).click();
  await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
  const note = page.getByTestId('generated-note');
  return note.evaluate((el) =>
    [el.innerText, ...[...el.querySelectorAll('textarea')].map((t) => t.value)].join('\n')
  );
}

test.describe('a token the model reshaped still comes back', () => {
  test('[[T3]] returned as [T3] restores to the clinician word', async ({ page }) => {
    const noteText = await draftWithMangledTokens(page, (s) => s.replace(/\[\[T(\d+)\]\]/g, '[T$1]'));
    for (const word of ['Cerulean', 'Fuchsia', 'Aqua']) {
      expect(noteText, `"${word}" did not come back from a single-bracket token`).toContain(word);
    }
    expect(noteText, 'a token survived into the note').not.toMatch(/\[{1,2}\s*[Tt]\s*\d+\s*\]{1,2}/);
  });

  test('an unbalanced [[T3] restores too, because the number is the identity', async ({ page }) => {
    const noteText = await draftWithMangledTokens(page, (s) => s.replace(/\[\[T(\d+)\]\]/g, '[[T$1]'));
    expect(noteText).toContain('Cerulean');
    expect(noteText).not.toMatch(/\[{1,2}\s*[Tt]\s*\d+\s*\]{1,2}/);
  });

  /* THE SAFETY PROPERTY, and the reason matching on a bare number is not
     reckless: a bracketed term this note never issued is the clinician's own
     writing and stays exactly as they typed it. */
  test('a number this note never issued is left alone', async ({ page }) => {
    const noteText = await draftWithMangledTokens(page, (s) =>
      s.replace(/\[\[T(\d+)\]\]/g, '[T$1]')
        .replace('Choices were offered before each demand.', 'Ran the [T941] protocol before each demand.'));
    expect(noteText, 'an unissued bracketed term was rewritten').toContain('[T941]');
  });
});

/* THE LEDGER HAS TO OUTLIVE THE PAGE.
 *
 * [[T3]] is a number. The ledger is what says 3 was "Play-Doh", and it used to
 * live in a React ref and nowhere else, so closing the tab destroyed the only
 * copy and every opaque token in that note became permanent. That is the fault
 * behind fourteen [T1]..[T14] in a signed sup note on 2026-09-09: the restore
 * pass was not merely wrong about the brackets, it had nothing left to restore
 * against.
 *
 * These tests are written against STORAGE rather than against a rendered note,
 * and that is deliberate here even though the tests above it are not. The claim
 * under test is "the ledger survives a reload", so the reload and the store are
 * the behaviour, not an implementation detail standing in for it.
 */
test.describe('the ledger outlives the page', () => {
  test('a token minted before a reload still restores after it', async ({ page }) => {
    await draft(page);
    await page.reload();

    /* Mount is gated on NotesGate.draft.ready, so an input showing its restored
       text proves the encrypted cache is populated. draft.load() is synchronous
       against that cache, and reading it before the decrypt settles would test
       nothing but the race. */
    await expect(page.getByRole('textbox', { name: /Skill Acquisition/i })).toHaveValue(/labeled/);

    const after = await page.evaluate(() => {
      const map = window.NotesGate.draft.load('bt::map') || [];
      const opaque = map.filter((e) => e.restore && /^\[\[T\d+\]\]$/.test(e.token));
      if (!opaque.length) return { count: 0 };
      const entry = opaque[0];
      /* The MANGLED form, because that is what a real model hands back and the
         two halves of this repair have to hold together: a ledger that survives
         is no use if the restore pass only matches the canonical shape. */
      const mangled = entry.token.replace('[[', '[').replace(']]', ']');
      return {
        count: opaque.length,
        name: entry.name,
        restored: window.NotesGate._scrub.restoreDeep(
          'The client sorted the ' + mangled + ' cards.',
          map.filter((e) => e.restore)
        ),
      };
    });

    expect(after.count, 'the ledger did not survive the reload').toBeGreaterThan(0);
    expect(after.restored).toContain(after.name);
    expect(after.restored).not.toMatch(/\[{1,2}\s*[Tt]\s*\d+\s*\]{1,2}/);
  });

  test('the ledger is encrypted at rest like the draft it belongs to', async ({ page }) => {
    await draft(page);
    const raw = await page.evaluate(() => localStorage.getItem('notes_draft_bt::map') || '');
    expect(raw, 'nothing was written').not.toEqual('');
    /* It holds the clinician's own words, which is the same class of data as the
       draft. Riding the draft's storage is what buys that, so this is the test
       that the sibling key really did inherit it and was not quietly special. */
    for (const word of ['Cerulean', 'Mand', 'Paw Patrol']) {
      expect(raw, `"${word}" is on disk in the clear`).not.toContain(word);
    }
  });

  test('starting fresh drops the ledger, so a new note cannot inherit old numbering', async ({ page }) => {
    await draft(page);
    /* Read it BEFORE the Clear. Asserting only that the ledger is empty
       afterwards is a test that passes on a build which never wrote one, which
       is exactly the build this change replaced. */
    const before = await page.evaluate(() => (window.NotesGate.draft.load('bt::map') || []).length);
    expect(before, 'nothing was stored, so the Clear proves nothing').toBeGreaterThan(0);

    page.on('dialog', (d) => d.accept());
    await page.getByRole('button', { name: /^Clear/ }).click();
    await expect(page.getByRole('textbox', { name: /Skill Acquisition/i })).toHaveValue('');

    const left = await page.evaluate(() => (window.NotesGate.draft.load('bt::map') || []).length);
    /* A ledger outliving its note is worse than none: the next note mints [[T1]]
       for a different word, and restoreDeep puts the PREVIOUS note's word into
       this one. A wrong word in a signed note beats a visible token. */
    expect(left, 'the previous note’s ledger survived a Clear').toBe(0);
  });

  test('and the in-memory map is dropped too, not only the stored one', async ({ page }) => {
    /* THE LOGGED-OUT PROMPT PATH IS WHERE A STALE REF SHOWS.
       handleGeneratePrompt scrubs with carryOver:true and seeds from the ref, so
       a ref that survived a Clear carries the previous note's entries into the
       next note - and the autosave then writes them to the new note's ledger.
       Clearing the store alone would leave this hole open. */
    await page.goto('/notes/bt/');
    // Every required input, or tool.validate() rejects and the scrub never runs.
    await page.getByRole('textbox', { name: /Skill Acquisition/i })
      .fill('Client sorted the Magenta cards during Tact trials.' + FLOOR_PAD.lesson);
    await page.getByRole('textbox', { name: /Antecedent Strategies/i }).fill('first-then board before demands' + FLOOR_PAD.antecedent);
    await page.getByRole('textbox', { name: /Behavior & Staff Response/i }).fill('elopement, blocked and redirected' + FLOOR_PAD.behavior);
    await page.getByRole('textbox', { name: /Session Start/i }).fill(FLOOR_PAD.session);
    await page.getByRole('button', { name: 'Generate Prompt' }).click();
    await expect
      .poll(() => page.evaluate(() => (window.NotesGate.draft.load('bt::map') || []).length))
      .toBeGreaterThan(0);

    page.on('dialog', (d) => d.accept());
    await page.getByRole('button', { name: /^Clear/ }).click();
    await expect(page.getByRole('textbox', { name: /Skill Acquisition/i })).toHaveValue('');

    await page.getByRole('textbox', { name: /Skill Acquisition/i })
      .fill('Client sorted the Teal cards during Echoic trials.' + FLOOR_PAD.lesson);
    await page.getByRole('textbox', { name: /Antecedent Strategies/i }).fill('first-then board before demands' + FLOOR_PAD.antecedent);
    await page.getByRole('textbox', { name: /Behavior & Staff Response/i }).fill('elopement, blocked and redirected' + FLOOR_PAD.behavior);
    await page.getByRole('textbox', { name: /Session Start/i }).fill(FLOOR_PAD.session);
    await page.getByRole('button', { name: 'Generate Prompt' }).click();
    await expect
      .poll(() => page.evaluate(() => (window.NotesGate.draft.load('bt::map') || []).length))
      .toBeGreaterThan(0);

    const names = await page.evaluate(() =>
      (window.NotesGate.draft.load('bt::map') || []).map((e) => e.name)
    );
    expect(names, 'the cleared note’s word came back through the ref').not.toContain('Magenta');
    expect(names).toContain('Teal');
  });
});

/* THE ROLE TOKEN IS IN THE NOTE'S STATE, AND HIS WORD IS ONLY ON THE SCREEN.
 *
 * [CLIENT] is never restored into the draft's state. From 2026-09-19 a
 * checkbox put the scrubbed word back on the clipboard only. From 2026-09-28
 * the put-back table is a field per token: what he types is drawn in the note
 * and copied with it, a blank field keeps the token, and the model is only
 * ever sent the token. putback-table.spec.js pins the wire and the per-note reset;
 * these pin the clipboard.
 */
async function stubClipboard(page) {
  await page.evaluate(() => {
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: (t) => {
          window.__copied.push(String(t));
          return Promise.resolve();
        },
      },
    });
  });
}

const copiedText = (page) => page.evaluate(() => (window.__copied || []).join('\n'));

/* The BT tool hides Copy All on the maintainer's ruling about the technician's
   EHR workflow, so this copies the one section that actually carries the token:
   the echoed narrative. Targeting it by section key rather than clicking every
   Copy button keeps the assertion about a known string. */
async function copyTokenSection(page) {
  const card = page.locator('[data-section-key="lessonProgressNarrative"]');
  await expect(card, 'the echoed narrative section is not on the note').toBeVisible({ timeout: 10000 });
  await card.getByRole('button', { name: /^Copy$/ }).click();
}

test.describe('putting the clinician’s own words back on the way to the EHR', () => {
  test('a word typed for the token reaches the clipboard, and never the wire', async ({ page }) => {
    const { noteText, calls } = await draft(page);
    expect(noteText, 'the note under test never carried a role token').toMatch(/\[CLIENT(?:-\d+)?\]/);

    await stubClipboard(page);
    await page.getByTestId('put-back-input-[CLIENT]').fill('Jacob');
    await copyTokenSection(page);

    const copied = await copiedText(page);
    expect(copied, 'the clinician’s own word did not reach the clipboard').toContain('Jacob');
    expect(copied, 'a token rode out to the EHR anyway').not.toMatch(/\[CLIENT(?:-\d+)?\]/);
    expect(JSON.stringify(calls)).not.toContain('Jacob');
  });

  test('the field starts blank, with the taken word as its hint', async ({ page }) => {
    await draft(page);
    const field = page.getByTestId('put-back-input-[CLIENT]');
    await expect(field).toHaveValue('');
    await expect(field).toHaveAttribute('placeholder', 'Jacob');
  });

  /* His ruling on DEV-38 (#220), F-P6 C, 2026-12-07: the page keeps [CLIENT]
     and Copy drops the brackets, so a blank field reaches the EHR as CLIENT.
     The two brackets are the only difference between the page and the copy. */
  test('with the field blank the clipboard is what is on the page, less the brackets', async ({ page }) => {
    await draft(page);
    const onPage = await page.locator('textarea[data-section-id="lessonProgressNarrative"]').inputValue();
    expect(onPage, 'the page lost the brackets it is audited by').toMatch(/\[CLIENT(?:-\d+)?\]/);
    await stubClipboard(page);
    await copyTokenSection(page);

    const copied = await copiedText(page);
    expect(copied).toBe(onPage.replace(/\[(CLIENT|CAREGIVER|SIBLING|PEER|BT|BCBA|TEACHER|SPECIALIST|STAFF)(?:-(\d+))?\]/g, '$1$2'));
    expect(copied).not.toMatch(/\[CLIENT(?:-\d+)?\]/);
    expect(copied).not.toContain('Jacob');
  });

  test('whatever he types is what is copied', async ({ page }) => {
    await draft(page);
    await stubClipboard(page);
    await page.getByTestId('put-back-input-[CLIENT]').fill('the client');
    await copyTokenSection(page);

    const copied = await copiedText(page);
    expect(copied).toContain('the client');
    expect(copied).not.toContain('Jacob');
  });
});

/* TWO NOTES IN ONE SITTING, WITHOUT PRESSING CLEAR.
 *
 * This is the normal way the tool gets used: a BCBA writes a note, copies it
 * into the EHR, then types over the boxes for the next client and presses
 * Generate again. It is worth a test of its own now that the ledger is stored,
 * because "the map persists" and "the map must not outlive its note" pull in
 * opposite directions and this is the flow where they meet.
 *
 * Generate Note scrubs with NO carryOver, so the second note's map replaces the
 * first one's in the ref, in the state and on disk. The first note's words must
 * not survive into the second note's ledger, and the second note's own words
 * must still come back.
 */
test.describe('reusing the page for a second note without clearing', () => {
  test('replaces the first note’s ledger instead of mixing the two', async ({ page }) => {
    await page.route('**/api/llm-call**', async (route) => {
      const body = JSON.parse(route.request().postData() || '{}');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ content: [{ text: JSON.stringify(echoReply(body)) }] }),
      });
    });
    await loggedIn(page);

    const fill = async (skill) => {
      await page.getByRole('textbox', { name: /Session Start/i }).fill(FLOOR_PAD.session);
      await page.getByRole('textbox', { name: /Skill Acquisition/i }).fill(skill + FLOOR_PAD.lesson);
      await page.getByRole('textbox', { name: /Antecedent Strategies/i }).fill('first-then board before demands' + FLOOR_PAD.antecedent);
      await page.getByRole('textbox', { name: /Behavior & Staff Response/i }).fill('elopement, blocked and redirected' + FLOOR_PAD.behavior);
      // The first Generate on a page load turns the button into Regenerate, so the second note finds it under that name.
      await page.getByRole('button', { name: /^(Generate Note|Regenerate)$/ }).click();
      await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
    };
    const noteText = () =>
      page.getByTestId('generated-note').evaluate((el) =>
        [el.innerText, ...[...el.querySelectorAll('textarea')].map((t) => t.value)].join('\n')
      );

    // Note A.
    const ledgerNames = () =>
      page.evaluate(() => (window.NotesGate.draft.load('bt::map') || []).map((e) => e.name));
    const skillB = 'Client labeled the Turquoise cards during Echoic trials.';
    await fill('Client labeled the Magenta cards during Tact trials.');
    expect(await noteText()).toContain('Magenta');
    const namesA = await ledgerNames();

    // Note B, typed straight over the top. No Clear.
    await fill(skillB);
    const second = await noteText();

    expect(second, 'a token was left in the second note').not.toMatch(/\[{1,2}\s*[Tt]\s*\d+\s*\]{1,2}/);
    expect(second, 'the second note lost its own word').toContain('Turquoise');
    expect(second, 'the first note’s word bled into the second').not.toContain('Magenta');

    // A name the first note scrubbed that the second note never wrote must not be in the ledger any more.
    const names = await ledgerNames();
    // The floor pads are in both notes, so a name they carry (the BT) is written by the second note too.
    const writtenByB = skillB + FLOOR_PAD.session + FLOOR_PAD.lesson + FLOOR_PAD.antecedent + FLOOR_PAD.behavior;
    const leftovers = namesA.filter((n) => !writtenByB.includes(n) && names.includes(n));
    expect(leftovers, 'the first note’s ledger survived into the second').toEqual([]);
  });
});
