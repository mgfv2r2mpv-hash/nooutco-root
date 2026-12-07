import { test, expect } from '@playwright/test';
import { isTriageCall } from './helpers/llm-call.js';

/* DEV-3: THE PARTICULARS THE DRAFT LOST, PUT BACK.
 *
 * Measured on one supervision note: of 20 numbers the writer typed, 4 reached
 * the draft; of 6 quotes, 1; of 7 prompt-code strings, none. The ruling (F-P3
 * A, 7 Dec) is a check after the first draft that finds what the intake said
 * and the draft dropped, and puts it back where it came from. What it cannot
 * place goes to the Ask NoMe panel, one row each.
 *
 * His two picks on the spec (7 Dec): D1 b, a restored particular is drawn as a
 * green addition with the reason "From your notes" and reverts like any
 * correction; D2 b, a clock time is a particular.
 *
 * Every model reply here is a mock, every LLM call is intercepted, and every
 * word is invented (Juniper Quill is not a person). */

const SUP = '/notes/bcba/index.html?tool=sup';
const BT = '/notes/bt/index.html';

const P = (page, fn, arg) => page.evaluate(
  ([src, a]) => (0, eval)(`(${src})`)(window.NoteParticulars, a), [fn.toString(), arg]);

const ready = async (page, url = SUP) => {
  await page.goto(url);
  await page.waitForFunction(() => !!window.NoteParticulars);
};

const ALL = ['number', 'duration', 'quote', 'promptCode', 'time'];

test.describe('what a particular is', () => {
  test.beforeEach(async ({ page }) => { await ready(page); });

  test('finds fractions, percentages, durations, counts, quotes and prompt codes in a synthetic intake', async ({ page }) => {
    const intake =
      'BT ran matching on 8 of 10 trials, then 7/10 and 4 out of 5 with labels. ' +
      'Accuracy was 80% on colors and 90 percent on shapes. ' +
      'Client manded 5 times, tacted x3 and imitated 4x. ' +
      'BT used a 3 s time delay, a 30 sec wait and a 10-min walk. ' +
      'Client said "more bubbles please" and “all done”. ' +
      'Trial data: I I G FP +.';
    const found = await P(page, (N, i) => N.find(i, ['number', 'duration', 'quote', 'promptCode', 'time']).map((p) => [p.kind, p.text]), intake);
    expect(found).toEqual([
      ['number', '8 of 10 trials'],
      ['number', '7/10'],
      ['number', '4 out of 5'],
      ['number', '80%'],
      ['number', '90 percent'],
      ['number', '5 times'],
      ['number', 'x3'],
      ['number', '4x'],
      ['duration', '3 s time delay'],
      ['duration', '30 sec wait'],
      ['duration', '10-min walk'],
      ['quote', '"more bubbles please"'],
      ['quote', '“all done”'],
      ['promptCode', 'I I G FP +'],
    ]);
  });

  test('a date and a bare number are not particulars', async ({ page }) => {
    const intake = 'Session on 3/14/2026 and March 3, 2026 in room 12. Client scored 7 on the probe. Next on [date_1] with [[T101]].';
    expect(await P(page, (N, i) => N.find(i, ['number', 'duration', 'quote', 'promptCode', 'time']), intake)).toEqual([]);
  });

  /* Review, 7 Dec: a number reached for whatever word followed it, so
     "Session 3 went well" read as a count of "went well" and "ones" as a
     duration. A count now names what it counts. */
  test('a word that only looks like a count, a duration or a clock time is not a particular', async ({ page }) => {
    const intake = 'Session 3 went well today. Client is a 4 year old boy. He pointed to the ones he liked. ' +
      'Tens of peers watched. Staffing was a 1:10 ratio in group. Client always 2 steps ahead.';
    const found = await P(page, (N, i) => N.find(i, ['number', 'duration', 'quote', 'promptCode', 'time']).map((p) => [p.kind, p.text]), intake);
    expect(found).toEqual([['number', '2 steps']]);
  });

  test('a count names its noun, a counted word or a plural after one modifier', async ({ page }) => {
    const intake = 'Client manded 5 times, made 3 independent mands and finished 1 trial.';
    const found = await P(page, (N, i) => N.find(i, ['number']).map((p) => [p.kind, p.text]), intake);
    expect(found).toEqual([['number', '5 times'], ['number', '3 independent mands'], ['number', '1 trial']]);
  });

  test('a quote with a full stop inside is one quote', async ({ page }) => {
    const found = await P(page, (N, i) => N.find(i, ['quote']).map((p) => p.text), 'Client said "I want that. Now." at snack.');
    expect(found).toEqual(['"I want that. Now."']);
  });

  test('a particular the draft kept is left alone', async ({ page }) => {
    const pairs = [
      ['Matching ran on 8 of 10 trials.', 'Matching ran on eight out of ten trials.'],
      ['Matching ran 8/10.', 'Matching ran 8 of 10.'],
      ['Labels were at 80% today.', 'Labels were at 80 percent today.'],
      ['Client finished 3 trials.', 'The client finished three trials.'],
      ['BT gave a 30 sec wait.', 'The BT gave a 30-second wait.'],
      ['The walk lasted 2 minutes.', 'The walk lasted 2 min.'],
      ['Client said "all done" at the end.', 'The client said “All done.” at the end.'],
      ['Client clapped x3 at circle.', 'The client clapped 3x at circle.'],
      ['Trial data: I I G FP +.', 'Trial data read I, I, G, FP, + across the block.'],
      ['Level 1 overall 23.5 points.', 'The client scored at Level 1 overall with 23.5 milestone points.'],
    ];
    const out = await P(page, (N, list) => list.map(([intake, draft]) => {
      const r = N.restore({ progress: draft }, intake, { kinds: ['number', 'duration', 'quote', 'promptCode', 'time'], sections: ['progress'] });
      return { text: r.output.progress, restored: r.restored.length, unplaced: r.unplaced.length };
    }), pairs);
    expect(out).toEqual(pairs.map(([, draft]) => ({ text: draft, restored: 0, unplaced: 0 })));
  });
});

test.describe('putting it back', () => {
  test.beforeEach(async ({ page }) => { await ready(page); });

  /* The spec's example drew its draft sentence from words its intake never
     used ("used" against "implemented"), so it could not clear the floor of
     two shared content words the same spec sets. The intake here says
     "implemented prompting procedures"; the draft and the result are the
     spec's, word for word. */
  test('a lost particular goes back into the sentence it came from', async ({ page }) => {
    const r = await P(page, (N) => N.restore(
      { progress: 'BT implemented prompting procedures.' },
      'BT implemented prompting procedures with a 3 s time delay on 8 of 10 trials.',
      { kinds: ['number', 'duration', 'quote', 'promptCode', 'time'], sections: ['progress'] },
    ));
    expect(r.output.progress).toBe('BT implemented prompting procedures (3 s time delay; 8 of 10 trials).');
    expect(r.restored.map((x) => [x.section, x.kind, x.text])).toEqual([
      ['progress', 'duration', '3 s time delay'],
      ['progress', 'number', '8 of 10 trials'],
    ]);
    expect(r.unplaced).toEqual([]);
  });

  test('a restore only inserts', async ({ page }) => {
    const draft = {
      progress: 'Matching was run at the table. BT implemented prompting procedures. The session ended on time.',
      feedback: 'Staff asked about the visual schedule.',
    };
    const r = await P(page, (N, d) => N.restore(d,
      'BT implemented prompting procedures with a 3 s time delay on 8 of 10 trials. Matching was run at the table across 12 items.',
      { kinds: ['number', 'duration', 'quote', 'promptCode', 'time'], sections: ['progress', 'feedback'] }), draft);
    expect(r.restored.length).toBeGreaterThan(0);
    for (const key of Object.keys(draft)) {
      const before = draft[key].split(/\s+/).map((w) => w.replace(/[.,;:!?]+$/, ''));
      const after = r.output[key].split(/\s+/).map((w) => w.replace(/[.,;:!?)]+$/, ''));
      let at = 0;
      for (const w of after) if (at < before.length && w === before[at]) at += 1;
      expect(at, `a word of ${key} was lost or moved`).toBe(before.length);
    }
    expect(draft.progress).toBe('Matching was run at the table. BT implemented prompting procedures. The session ended on time.');
  });

  test('two particulars at most go into one sentence, and the rest are unplaced', async ({ page }) => {
    const r = await P(page, (N) => N.restore(
      { progress: 'BT implemented prompting procedures.' },
      'BT implemented prompting procedures with a 3 s time delay on 8 of 10 trials at 80% accuracy.',
      { kinds: ['number', 'duration', 'quote', 'promptCode', 'time'], sections: ['progress'] },
    ));
    expect(r.output.progress).toBe('BT implemented prompting procedures (3 s time delay; 8 of 10 trials).');
    expect(r.unplaced.map((u) => [u.kind, u.text])).toEqual([['number', '80% accuracy']]);
  });

  test('a particular with no matching sentence is unplaced, never forced', async ({ page }) => {
    const r = await P(page, (N) => N.restore(
      { progress: 'BT implemented prompting procedures.' },
      'Juniper Quill sorted 12 items at the sensory table.',
      { kinds: ['number', 'duration', 'quote', 'promptCode', 'time'], sections: ['progress'] },
    ));
    expect(r.output.progress).toBe('BT implemented prompting procedures.');
    expect(r.unplaced.map((u) => [u.kind, u.text])).toEqual([['number', '12 items']]);
    expect(r.counts).toEqual({ restored: 0, unplaced: 1, number: 1, duration: 0, quote: 0, promptCode: 0, time: 0 });
  });

  test('a full stop after an abbreviation does not end the sentence', async ({ page }) => {
    const r = await P(page, (N) => N.restore(
      { progress: 'The BT ran the time delay procedure with Dr. Quill at the table.' },
      'BT ran a 3 s time delay procedure with Dr. Quill at the table.',
      { kinds: ['number', 'duration', 'quote', 'promptCode', 'time'], sections: ['progress'] },
    ));
    expect(r.output.progress).toBe('The BT ran the time delay procedure with Dr. Quill at the table (3 s time delay).');
  });

  test('a lost clock time goes back', async ({ page }) => {
    const r = await P(page, (N) => N.restore(
      { behavior: 'The client eloped from the sensory table.' },
      'At 3:15 the client eloped from the sensory table.',
      { kinds: ['number', 'duration', 'quote', 'promptCode', 'time'], sections: ['behavior'] },
    ));
    expect(r.output.behavior).toBe('The client eloped from the sensory table (3:15).');
    expect(r.counts.time).toBe(1);
  });
});

test.describe('which tools run it', () => {
  test('sup, parent and assess take all five kinds, and sap is untouched', async ({ page }) => {
    await ready(page);
    const kinds = await page.evaluate(() => Object.fromEntries(
      window.NOTE_TOOLS.map((t) => [t.id, t.particularKinds || []])));
    expect(kinds.sup).toEqual(['number', 'duration', 'quote', 'promptCode', 'time']);
    expect(kinds.parent).toEqual(kinds.sup);
    expect(kinds.assess).toEqual(kinds.sup);
    expect(kinds.sap).toEqual([]);
    const same = await P(page, (N) => {
      const draft = { design: 'Teach waiting at 80% across 3 sessions.' };
      const r = N.restore(draft, 'Waiting at 80% across 3 sessions, 8 of 10 trials.', { kinds: [], sections: ['design'] });
      return { text: r.output.design, restored: r.restored.length, unplaced: r.unplaced.length };
    });
    expect(same).toEqual({ text: 'Teach waiting at 80% across 3 sessions.', restored: 0, unplaced: 0 });
  });

  test('bt takes quotes and durations only, and a lost count stays with the EHR', async ({ page }) => {
    await ready(page, BT);
    const bt = await page.evaluate(() => {
      const t = window.NOTE_TOOLS.find((x) => x.id === 'bt');
      return { kinds: t.particularKinds, skip: !!t.particularSkipPromptDurations };
    });
    expect(bt).toEqual({ kinds: ['quote', 'duration', 'time'], skip: true });
    const r = await P(page, (N, kinds) => N.restore(
      { lessonProgressNarrative: 'The client manded for bubbles at the table.' },
      'Client manded for bubbles at the table 5 times at 80%, said "more bubbles" and had a 4-minute tantrum at the table.',
      { kinds, sections: ['lessonProgressNarrative'], skipPromptDurations: true },
    ), bt.kinds);
    expect(r.output.lessonProgressNarrative).toBe('The client manded for bubbles at the table ("more bubbles"; 4-minute tantrum).');
    expect(r.unplaced).toEqual([]);
    expect(r.counts.number).toBe(0);
  });

  test('on bt, a "3 s time delay" or a "5-second wait" is not restored, and a "4-minute tantrum" is', async ({ page }) => {
    await ready(page, BT);
    const found = await P(page, (N) => N.find(
      'BT ran a 3 s time delay on labels. BT gave a 5-second wait before each prompt. Client had a 4-minute tantrum during labels.',
      ['quote', 'duration', 'time'], { skipPromptDurations: true },
    ).map((p) => p.text));
    expect(found).toEqual(['4-minute tantrum']);
  });
});

test.describe('which marks are the restored ones', () => {
  test.beforeEach(async ({ page }) => { await ready(page); });

  /* Review, 7 Dec: matched by a quote inside the mark, a pass mark as short
     as "8" took the reason "From your notes". A mark is a restored particular
     only when its whole text is the insertion. */
  test('a mark takes "From your notes" only when its text is the insertion, and the marks given are not changed', async ({ page }) => {
    const out = await P(page, (N) => {
      const marks = [
        { id: 'progress', type: 'ins', text: ' (3 s time delay)', why: 'pass' },
        { id: 'progress', type: 'ins', text: '3', why: 'You wrote 3.' },
        { id: 'feedback', type: 'ins', text: ' (3 s time delay)', why: 'other' },
        { id: 'progress', type: 'del', text: '(3 s time delay)', why: 'gone' },
      ];
      const labelled = N.labelMarks(marks, [{ section: 'progress', text: '(3 s time delay)' }], 'From your notes');
      return { labelled: labelled.map((m) => [m.why, !!m.particular]), untouched: marks.map((m) => m.why) };
    });
    expect(out.labelled).toEqual([['From your notes', true], ['You wrote 3.', false], ['other', false], ['gone', false]]);
    expect(out.untouched).toEqual(['pass', 'You wrote 3.', 'other', 'gone']);
  });
});

test.describe('pinned to the lists it shares', () => {
  test('the duration pattern finds what SapNumbers.durations finds', async ({ page }) => {
    await ready(page);
    const out = await page.evaluate(() => {
      const text = 'a 3 s delay, 30 sec, 2 minutes, a 10-min walk, five seconds, 1.5 min, 45s and 3 sessions';
      return {
        sap: window.SapNumbers.durations(text).map((d) => d.text),
        ours: window.NoteParticulars.durations(text).map((d) => d.text),
      };
    });
    expect(out.ours).toEqual(out.sap);
    expect(out.ours.length).toBe(7);
  });

  test('the prompt codes match GoalCandidates.KNOWN_CODES', async ({ page }) => {
    await ready(page);
    const out = await page.evaluate(() => ({
      known: window.GoalCandidates.KNOWN_CODES,
      ours: window.NoteParticulars.PROMPT_CODES,
    }));
    // The minus is an incorrect trial. KNOWN_CODES reads it as code-shaped
    // (goal-candidates.js, the [+\-] case) without naming it, so it is the one
    // code this list carries beyond that one.
    expect(out.ours.filter((c) => c !== '-').sort()).toEqual(out.known.slice().sort());
    expect(out.ours).toContain('-');
  });
});

test.describe('drawn as a change the writer can undo', () => {
  test('the diff draws an insertion before a full stop as an insertion, and the full stop stays', async ({ page }) => {
    await ready(page);
    const out = await page.evaluate(() => ({
      words: window.NoteDiff.words('BT implemented prompting procedures.', 'BT implemented prompting procedures (3 s time delay; 8 of 10 trials).'),
      sections: window.NoteDiff.sections(
        { a: 'Matching ran at the table. BT implemented prompting procedures.' },
        { a: 'Matching ran at the table. BT implemented prompting procedures (3 s time delay; 8 of 10 trials).' },
      ).a.map((op) => [op.type, op.text]),
    }));
    expect(out.words.map((op) => op.type)).toEqual(['same', 'ins', 'same']);
    expect(out.words[1].text).toBe(' (3 s time delay; 8 of 10 trials)');
    expect(out.sections.filter(([type]) => type !== 'same')).toEqual([['ins', ' (3 s time delay; 8 of 10 trials)']]);
  });
});

/* ── Through the page ─────────────────────────────────────────────────── */

function tokenFor(tools) {
  const payload = { role: 'user', kid: 'pw:particulars', tools, exp: Math.floor(Date.now() / 1000) + 3600 };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64}.local-test`;
}

const reply = (obj) => ({
  status: 200, contentType: 'application/json',
  body: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { output_tokens: 100 }, stop_reason: 'end_turn' }),
});

const supNote = (over) => ({
  sessionChecks: [], goalsAnalyzed: [], overallProgress: '',
  progress: 'Prompting procedures were reviewed with staff.',
  programming: 'No modifications were made this session.',
  behavior: '', feedback: 'No technician was present.', reviewedNotes: 'No', followup: '', hints: [],
  ...over,
});

async function acceptScrubGate(page) {
  const ack = page.locator('#notes-ack-go');
  if (await ack.isVisible({ timeout: 2000 }).catch(() => false)) {
    await page.locator('#notes-ack-cb').check();
    await ack.click();
  }
  const review = page.locator('#notes-scrub-go');
  if (await review.isVisible({ timeout: 1200 }).catch(() => false)) await review.click();
}

/* One sup draft. `notes` answers each drafting call in turn (a function of the
   wire, so a test can echo the token the page sent); `pass` answers the
   corrections pass. Returns what crossed the wire. */
async function draftSup(page, { intake, notes, pass, block }) {
  const seen = { llm: [], pass: [], audit: [] };
  let n = 0;
  await page.route('**/api/llm-call**', async (route) => {
    const raw = route.request().postData() || '{}';
    const b = JSON.parse(raw);
    if (isTriageCall(b)) return route.fulfill(reply({ sufficient: true, readiness: 95, questions: [] }));
    seen.llm.push(raw);
    const wire = (b.messages || []).map((m) => String(m.content || '')).join('\n');
    const make = notes[Math.min(n, notes.length - 1)];
    n += 1;
    return route.fulfill(reply(make(wire)));
  });
  await page.route('**/api/expert-pass**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ terms: [], register: [], hints: [], hintsDropped: 0 }),
  }));
  await page.route('**/api/corrections-pass**', async (route) => {
    const raw = route.request().postData() || '{}';
    seen.pass.push(raw);
    const body = JSON.parse(raw);
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ corrections: pass ? pass(body) : [], dropped: 0, usage: { input_tokens: 1, output_tokens: 1 }, model: 'test' }),
    });
  });
  await page.route('**/api/audit**', async (route) => {
    seen.audit.push(route.request().postData() || '');
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stored: 1 }) });
  });
  if (block) await page.route('**/notes/bcba/particulars.js*', (route) => route.abort());
  await page.goto(SUP);
  await page.evaluate((t) => localStorage.setItem('notes_auth_token', t), tokenFor(['sup']));
  await page.reload();
  await page.getByRole('textbox', { name: /Session Notes \/ Clinical Observations/i }).fill(intake);
  await page.getByRole('button', { name: 'No, Behavior Analyst only' }).click();
  await page.getByRole('button', { name: 'Generate Note' }).click();
  await acceptScrubGate(page);
  await expect(page.getByTestId('generated-note')).toBeVisible({ timeout: 30000 });
  return seen;
}

const auditEvents = (seen, type) => seen.audit
  .flatMap((raw) => { try { return JSON.parse(raw).events || []; } catch (e) { return []; } })
  .filter((e) => e && (e.type === type || e.event === type));

/* Lower case on purpose: the scrub sends a capitalised word it cannot rule
   out as an opaque token, line-initial words included, and these mocks answer
   with fixed prose rather than echoing tokens. */
const INTAKE = '- prompting procedures used a 3 s time delay on 8 of 10 trials.\n- sorted 12 items at the sensory table.';

async function openPanel(page) {
  if (await page.locator('.revision-panel').isVisible().catch(() => false)) return;
  await page.locator('.revision-fab').click();
}

async function openAsk(page) {
  await openPanel(page);
  const ask = page.locator('[data-changes-tab="ask"]');
  if (await ask.isVisible({ timeout: 1500 }).catch(() => false)) await ask.click();
}

test.describe('on the page', () => {
  test('a restored particular is drawn as a green addition and reverts in one click', async ({ page }) => {
    await draftSup(page, {
      intake: INTAKE,
      notes: [() => supNote()],
      pass: (body) => [{ section: 'progress', text: String(body.draft.find((d) => d.id === 'progress').text) + ' Staff were present.', why: 'You wrote staff were present.', reasons: [{ quote: 'Staff were present.', why: 'Staff were present.' }] }],
    });
    const section = page.locator('[data-corrections-section="progress"]');
    await expect(section).toBeVisible({ timeout: 20000 });
    const mark = section.locator('[data-correction-type="ins"]', { hasText: '8 of 10 trials' });
    await expect(mark).toHaveText(/\(3 s time delay; 8 of 10 trials\)/);
    await expect(section.locator('[data-correction-type="del"]')).toHaveCount(0);
    const key = await mark.getAttribute('data-correction');
    await mark.click();
    await expect(page.locator(`[data-correction-pop="${key}"]`)).toContainText('From your notes');
    await page.locator(`[data-correction-undo="${key}"]`).click();
    await expect(section).not.toContainText('8 of 10 trials');
    await expect(section).toContainText('Prompting procedures were reviewed with staff.');
  });

  test('a section with a restore but no correction still shows its green mark', async ({ page }) => {
    await draftSup(page, { intake: INTAKE, notes: [() => supNote()], pass: () => [] });
    const section = page.locator('[data-corrections-section="progress"]');
    await expect(section).toBeVisible({ timeout: 20000 });
    await expect(section.locator('[data-correction-type="ins"]')).toHaveText(/\(3 s time delay; 8 of 10 trials\)/);
  });

  test('a short pass mark keeps its own reason, and the pass audit counts it', async ({ page }) => {
    const seen = await draftSup(page, {
      intake: INTAKE,
      notes: [() => supNote()],
      pass: (body) => [{ section: 'progress', text: String(body.draft.find((d) => d.id === 'progress').text).replace('were reviewed', 'were reviewed 8'), why: 'You wrote it 8 times.' }],
    });
    const section = page.locator('[data-corrections-section="progress"]');
    await expect(section).toBeVisible({ timeout: 20000 });
    const mark = section.locator('[data-correction-type="ins"]', { hasText: /^\s*8\s*$/ });
    await expect(mark).toHaveCount(1);
    const key = await mark.getAttribute('data-correction');
    await mark.click();
    await expect(page.locator(`[data-correction-pop="${key}"]`)).toContainText('You wrote it 8 times.');
    await expect(page.locator(`[data-correction-pop="${key}"]`)).not.toContainText('From your notes');
    await expect.poll(() => auditEvents(seen, 'corrections_pass').length, { timeout: 15000 }).toBe(1);
    const ev = auditEvents(seen, 'corrections_pass')[0];
    expect((ev.data || ev).marks).toBe(1);
  });

  test('only the first draft runs the check: a revision turn that drops a number leaves it dropped', async ({ page }) => {
    const kept = supNote({ progress: 'Prompting procedures used a 3 s time delay on 8 of 10 trials.', programming: 'Sorting ran on 12 items at the sensory table.' });
    const seen = await draftSup(page, {
      intake: INTAKE,
      notes: [() => kept, () => ({ ...kept, progress: 'Prompting procedures used a 3 s time delay.' })],
    });
    await openPanel(page);
    await page.locator('.revision-input').fill('shorten the summary section');
    await page.locator('.revision-send').click();
    await acceptScrubGate(page);
    const diff = page.locator('.diff-view').first();
    await expect(diff).toBeVisible({ timeout: 20000 });
    await expect(diff).not.toContainText('8 of 10');
    await expect.poll(() => auditEvents(seen, 'particulars').length, { timeout: 10000 }).toBeGreaterThan(0);
    expect(auditEvents(seen, 'particulars').length).toBe(1);
  });

  test('a token inside a restored quote comes back as the word on the page, and the wire carries only the token', async ({ page }) => {
    const seen = await draftSup(page, {
      intake: '- at snack the client said "more Zorblax please" twice.',
      notes: [() => supNote({ progress: 'At snack the client said please once.' })],
    });
    expect(seen.llm.join('\n'), 'Zorblax was not tokenised, so this spec proves nothing').toMatch(/\\"more \[\[T\d+\]\] please\\"/);
    await expect(page.getByTestId('generated-note')).toContainText('"more Zorblax please"');
    for (const raw of seen.llm.concat(seen.pass)) expect(raw).not.toContain('Zorblax');
  });

  test('an unplaced particular shows in the Ask NoMe panel, and its click sends one turn', async ({ page }) => {
    const seen = await draftSup(page, { intake: INTAKE, notes: [() => supNote()] });
    await openAsk(page);
    const block = page.getByTestId('panel-particulars');
    await expect(block).toContainText('Put back from your notes: 2');
    await expect(block).toContainText('From your notes, not in the draft');
    const row = block.locator('[data-panel-particular]');
    await expect(row).toHaveCount(1);
    await expect(row).toHaveText('12 items');
    const before = seen.llm.length;
    await row.click();
    await acceptScrubGate(page);
    await expect.poll(() => seen.llm.length, { timeout: 20000 }).toBe(before + 1);
    expect(seen.llm[before]).toContain('Place \\"12 items\\" from my notes where it belongs.');
    await expect(block.locator('[data-panel-particular]')).toHaveCount(0);
  });

  test('a panel row stays when the scrub gate is refused, and nothing is sent', async ({ page }) => {
    const seen = await draftSup(page, { intake: INTAKE, notes: [() => supNote()] });
    await openAsk(page);
    const block = page.getByTestId('panel-particulars');
    await expect(block.locator('[data-panel-particular]')).toHaveCount(1);
    await page.evaluate(() => { window.NotesScrub.acknowledge = async () => false; });
    const before = seen.llm.length;
    await block.locator('[data-panel-particular]').click();
    await page.waitForTimeout(500);
    await expect(block.locator('[data-panel-particular]')).toHaveCount(1);
    expect(seen.llm.length).toBe(before);
  });

  test('the audit event carries counts only', async ({ page }) => {
    const seen = await draftSup(page, { intake: INTAKE, notes: [() => supNote()] });
    await expect.poll(() => auditEvents(seen, 'particulars').length, { timeout: 15000 }).toBe(1);
    const ev = auditEvents(seen, 'particulars')[0];
    const data = ev.data || ev;
    for (const k of ['restored', 'unplaced', 'number', 'duration', 'quote', 'promptCode', 'time']) {
      expect(typeof data[k], k).toBe('number');
    }
    expect(data.restored).toBe(2);
    expect(data.unplaced).toBe(1);
    const all = seen.audit.join('\n');
    for (const text of ['8 of 10', 'time delay', '12 items', 'sensory']) expect(all).not.toContain(text);
  });

  test('with particulars.js missing the note is unchanged', async ({ page }) => {
    const seen = await draftSup(page, { intake: INTAKE, notes: [() => supNote()], block: true });
    await expect(page.locator('textarea[data-section-id="progress"]')).toHaveValue('Prompting procedures were reviewed with staff.');
    await expect.poll(() => auditEvents(seen, 'particulars').length, { timeout: 15000 }).toBe(1);
    const ev = auditEvents(seen, 'particulars')[0];
    const data = ev.data || ev;
    expect([data.restored, data.unplaced, data.number, data.duration, data.quote, data.promptCode, data.time]).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
});

test('the bt page loads the module after hollow.js', async ({ page }) => {
  await ready(page, BT);
  const order = await page.evaluate(() => Array.from(document.scripts).map((s) => s.getAttribute('src') || '')
    .filter((s) => /\/(hollow|particulars)\.js$/.test(s)));
  expect(order).toEqual(['/notes/bcba/hollow.js', '/notes/bcba/particulars.js']);
});
