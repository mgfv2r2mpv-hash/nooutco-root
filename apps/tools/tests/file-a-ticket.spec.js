import { test, expect } from '@playwright/test';
import { FLOOR_PAD } from './helpers/bt-floor.js';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import worker from '../_worker.js';

// "If I am logged in as an admin and I get feedback on something like hate, the
// Page is doing this and I don't like it, it should be smart and asked me if I
// want to submit that as a ticket stub that can be grilled and made into
// something proper for development later."
//
// The ticket files an Idea Draft card into the Work database in Notion (DEV-60,
// grill answer F-P9 A). Only the words typed in the bottom box are filed, after
// the scrub, and "Pointed at" carries the kind and the heading or label, never a
// turn's words (decision 1, P1). Every name and value here is synthetic.

const SECRET = 'playwright-local-test-secret';
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function signed({ role = 'admin', kid = 'pw:admin' } = {}) {
  const payload = { role, kid, tools: ['bt'], exp: Math.floor(Date.now() / 1000) + 3600 };
  const p = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${p}.${b64url(createHmac('sha256', SECRET).update(p).digest())}`;
}
const auth = (t) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });

test.describe('who may file a ticket', () => {
  test('an unauthenticated request is refused', async ({ request }) => {
    const res = await request.post('/api/admin/ticket.js', { data: { note: 'the page is doing a thing' } });
    expect(res.status()).toBe(401);
  });

  test('a signed technician token is refused', async ({ request }) => {
    // The tracker is not a place a technician should be able to write to.
    const res = await request.post('/api/admin/ticket.js', {
      headers: auth(signed({ role: 'user', kid: 'pw:tech' })),
      data: { note: 'the page is doing a thing' },
    });
    expect(res.status()).toBe(401);
  });

  test('an empty note is refused rather than filed', async ({ request }) => {
    const res = await request.post('/api/admin/ticket.js', {
      headers: auth(signed()), data: { note: '  ' },
    });
    expect(res.status()).toBe(400);
  });
});

/* THE WORKER, CALLED IN PROCESS.
 *
 * The dev server is started once with one set of bindings, and these tests need
 * several: no token, no data source id, a fake Notion that answers, refuses or
 * hangs. So the Worker's own fetch handler is called here with the env each
 * test needs, and NOTION_API_BASE points it at a fake Notion on 127.0.0.1. */
const DATA_SOURCE = 'test-data-source-0001';
const NOTION_TOKEN = 'test-notion-token';

async function fakeNotion(answer) {
  const calls = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const call = { method: req.method, path: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
      calls.push(call);
      answer(call, res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { calls, base, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

const created = (props = {}) => (call, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    object: 'page', id: 'page-1', url: 'https://www.notion.so/Stub-page-1',
    properties: { Card: { id: 'x', type: 'unique_id', unique_id: { prefix: 'DEV', number: 142 } }, ...props },
  }));
};

function envWith(over = {}) {
  return {
    ADMIN_SECRET: SECRET,
    NOTION_TICKET_TOKEN: NOTION_TOKEN,
    NOTION_WORK_DATA_SOURCE: DATA_SOURCE,
    ...over,
  };
}

async function file(env, body) {
  const req = new Request('http://localhost:8788/api/admin/ticket', {
    method: 'POST', headers: auth(signed()), body: JSON.stringify(body),
  });
  const res = await worker.fetch(req, env, { waitUntil() {} });
  return { status: res.status, body: await res.json() };
}

const NOTE = { note: 'stub: the panel covers the button', where: 'dev-tools.example/notes/bt/', target: 'page: Send button' };

test.describe('the worker files a card', () => {
  test('with no Notion token it says nothing was filed', async () => {
    const { status, body } = await file(envWith({ NOTION_TICKET_TOKEN: '' }), NOTE);
    expect(status).toBe(503);
    expect(body.error).toBe('Filing is not configured, so nothing was filed.');
    expect(body.reason).toBe('no_notion_config');
  });

  test('with no data source id it says nothing was filed', async () => {
    const { status, body } = await file(envWith({ NOTION_WORK_DATA_SOURCE: '' }), NOTE);
    expect(status).toBe(503);
    expect(body.reason).toBe('no_notion_config');
  });

  test("an admin's note files one Idea Draft card waiting on the user, and the reply names the card", async () => {
    const notion = await fakeNotion(created());
    try {
      const { status, body } = await file(envWith({ NOTION_API_BASE: notion.base }), NOTE);
      expect(status).toBe(200);
      expect(body).toEqual({ ok: true, card: 'DEV-142', url: 'https://www.notion.so/Stub-page-1' });

      expect(notion.calls, 'one create call and no other Notion call').toHaveLength(1);
      const [call] = notion.calls;
      expect(call.method).toBe('POST');
      expect(call.path).toBe('/v1/pages');
      expect(call.headers.authorization).toBe(`Bearer ${NOTION_TOKEN}`);
      expect(call.headers['notion-version']).toBeTruthy();
      expect(call.body.parent).toEqual({ type: 'data_source_id', data_source_id: DATA_SOURCE });

      const p = call.body.properties;
      expect(p.Name.title[0].text.content).toBe('Stub: stub: the panel covers the button');
      expect(p.Type).toEqual({ select: { name: 'Idea' } });
      expect(p.Status).toEqual({ status: { name: 'Idea Draft' } });
      expect(p['Waiting on']).toEqual({ select: { name: 'User' } });
      expect(p.Component).toEqual({ select: { name: 'Note tools' } });
      expect(p.Environment).toEqual({ select: { name: 'Note tools' } });
      expect(p.Source).toEqual({ select: { name: 'From the tool' } });
      expect(p['Found on'].date.start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Object.keys(p).sort()).toEqual(
        ['Component', 'Environment', 'Found on', 'Name', 'Source', 'Status', 'Type', 'Waiting on'],
      );

      const text = JSON.stringify(call.body.children);
      expect(call.body.children[0].type).toBe('quote');
      expect(text).toContain('stub: the panel covers the button');
      expect(text).toContain('dev-tools.example/notes/bt/');
      expect(text).toContain('page: Send button');
      expect(text).toContain('Filed from inside the tool. A stub, not a spec: grill it before building.');
      expect(text).toContain('filed from inside the tool by the admin');
      expect(call.body.children.some((b) => b.type === 'heading_2' && b.heading_2.rich_text[0].text.content === 'Log')).toBe(true);
    } finally {
      await notion.close();
    }
  });

  test('a create reply without the card number still answers ok with the url', async () => {
    const notion = await fakeNotion((call, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'page', id: 'page-2', url: 'https://www.notion.so/Stub-page-2' }));
    });
    try {
      const { status, body } = await file(envWith({ NOTION_API_BASE: notion.base }), NOTE);
      expect(status).toBe(200);
      expect(body).toEqual({ ok: true, url: 'https://www.notion.so/Stub-page-2' });
    } finally {
      await notion.close();
    }
  });

  test('a note over 2,000 characters is refused', async () => {
    const notion = await fakeNotion(created());
    try {
      const { status } = await file(envWith({ NOTION_API_BASE: notion.base }), { ...NOTE, note: 'x'.repeat(2001) });
      expect(status).toBe(400);
      expect(notion.calls).toHaveLength(0);
    } finally {
      await notion.close();
    }
  });

  test('a Notion refusal is reported, not swallowed', async () => {
    const notion = await fakeNotion((call, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'error', status: 400, code: 'validation_error' }));
    });
    try {
      const { status, body } = await file(envWith({ NOTION_API_BASE: notion.base }), NOTE);
      expect(status).toBe(502);
      expect(body.error).toBe('Notion refused it.');
      expect(body.reason).toBe('status_400');
    } finally {
      await notion.close();
    }
  });

  test('a Notion timeout is reported', async () => {
    test.setTimeout(30000);
    // Never answers. The Worker gives up at 6 seconds.
    const notion = await fakeNotion(() => {});
    try {
      const { status, body } = await file(envWith({ NOTION_API_BASE: notion.base }), NOTE);
      expect(status).toBe(502);
      expect(body.error).toBe('Could not reach Notion.');
    } finally {
      await notion.close();
    }
  });

  test('a NOTION_API_BASE that is not a local address is ignored', async () => {
    const notion = await fakeNotion(created());
    const realFetch = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      seen.push(url);
      if (url.startsWith('https://api.notion.com/')) {
        return new Response(JSON.stringify({ object: 'page', url: 'https://www.notion.so/Stub-default' }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      return realFetch(input, init);
    };
    try {
      const { status, body } = await file(envWith({ NOTION_API_BASE: 'http://example.test' }), NOTE);
      expect(status).toBe(200);
      expect(body.url).toBe('https://www.notion.so/Stub-default');
      expect(seen).toEqual(['https://api.notion.com/v1/pages']);
      expect(notion.calls).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      await notion.close();
    }
  });
});

test.describe('the offer in the panel', () => {
  function tokenFor(role) {
    const p = { role, kid: 'k', exp: Math.floor(Date.now() / 1000) + 3600, tools: ['bt'] };
    return Buffer.from(JSON.stringify(p)).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + '.sig';
  }

  async function pointAtThePage(page, role) {
    await page.goto('/notes/bt/');
    await page.evaluate((t) => localStorage.setItem('notes_auth_token', t), tokenFor(role));
    await page.goto('/notes/bt/');
    await page.waitForSelector('#root h1', { timeout: 45000 });
    await page.locator('.point-toggle').click();
    await page.locator('h1').click();
  }

  test('an admin pointing at the page gets offered a stub, not a revision', async ({ page }) => {
    await pointAtThePage(page, 'admin');
    await expect(page.locator('.revision-chip')).toContainText('About the page');

    let llmCalls = 0;
    await page.route('**/api/llm-call**', (r) => { llmCalls++; return r.abort(); });

    await page.locator('.revision-input').fill('I hate that this heading takes a whole row');
    await page.locator('.revision-send').click();

    const offer = page.locator('.ticket-offer');
    await expect(offer).toBeVisible();
    await expect(offer).toContainText('I hate that this heading takes a whole row');
    await expect(page.locator('.revision-panel-body')).toContainText('File as a card?');
    // Feedback about the tool must never be sent to the note model.
    expect(llmCalls, 'page feedback must not become a revision').toBe(0);
  });

  test('declining keeps the text in the conversation', async ({ page }) => {
    await pointAtThePage(page, 'admin');
    await page.locator('.revision-input').fill('the panel covers the follow-up section');
    await page.locator('.revision-send').click();
    await expect(page.locator('.ticket-offer')).toBeVisible();

    await page.getByRole('button', { name: 'Not now' }).click();
    await expect(page.locator('.ticket-offer')).toHaveCount(0);
    // Nothing is lost by declining.
    await expect(page.locator('.revision-panel-body')).toContainText('the panel covers the follow-up section');
  });

  test('a failure to file says so and keeps the text', async ({ page }) => {
    await pointAtThePage(page, 'admin');
    await page.route('**/api/admin/ticket**', (r) => r.fulfill({
      status: 503, contentType: 'application/json',
      body: JSON.stringify({ error: 'Filing is not configured, so nothing was filed.', reason: 'no_notion_config' }),
    }));
    await page.locator('.revision-input').fill('the timer pill overlaps the nav on a phone');
    await page.locator('.revision-send').click();
    await page.getByRole('button', { name: 'File it' }).click();

    await expect(page.locator('.revision-panel-body')).toContainText(/Ticket not filed/i);
    await expect(page.locator('.revision-panel-body')).toContainText(/The text remains above/i);
    await expect(page.locator('.revision-panel-body')).toContainText('the timer pill overlaps the nav on a phone');
  });

  test('the thread says Filed: DEV-142 (Idea Draft)', async ({ page }) => {
    await pointAtThePage(page, 'admin');
    await page.route('**/api/admin/ticket**', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, card: 'DEV-142', url: 'https://www.notion.so/Stub-page-1' }),
    }));
    await page.locator('.revision-input').fill('the copy button is easy to hit by accident');
    await page.locator('.revision-send').click();
    await page.getByRole('button', { name: 'File it' }).click();

    await expect(page.locator('.revision-panel-body')).toContainText('Filed: DEV-142 (Idea Draft).');
    await expect(page.locator('.ticket-offer')).toHaveCount(0);
  });

  test('the thread says Filed (Idea Draft). when the reply has no number', async ({ page }) => {
    await pointAtThePage(page, 'admin');
    await page.route('**/api/admin/ticket**', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, url: 'https://www.notion.so/Stub-page-2' }),
    }));
    await page.locator('.revision-input').fill('the copy button is easy to hit by accident');
    await page.locator('.revision-send').click();
    await page.getByRole('button', { name: 'File it' }).click();

    await expect(page.locator('.revision-panel-body')).toContainText('Filed (Idea Draft).');
    await expect(page.locator('.ticket-offer')).toHaveCount(0);
  });

  test('a name in the note is filed as its token', async ({ page }) => {
    await pointAtThePage(page, 'admin');
    let filed = null;
    await page.route('**/api/admin/ticket**', async (r) => {
      filed = JSON.parse(r.request().postData() || '{}');
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, card: 'DEV-142' }) });
    });
    await page.locator('.revision-input').fill("stub: client Jacob's chip covers the button");
    await page.locator('.revision-send').click();
    await page.getByRole('button', { name: 'File it' }).click();
    await expect(page.locator('.revision-panel-body')).toContainText('Filed: DEV-142 (Idea Draft).');

    expect(filed, 'the ticket must have been sent').toBeTruthy();
    expect(filed.note, 'the name crossed the wire').not.toContain('Jacob');
    expect(filed.note).toContain('chip covers the button');
    expect(filed.where).toContain('/notes/bt/');
  });

  test('cancelling the scrub review files nothing and keeps the text', async ({ page }) => {
    await pointAtThePage(page, 'admin');
    let filed = 0;
    await page.route('**/api/admin/ticket**', (r) => { filed++; return r.abort(); });
    await page.locator('.revision-input').fill('stub: the panel covers the button');
    await page.locator('.revision-send').click();
    await expect(page.locator('.ticket-offer')).toBeVisible();

    // The scrub has no dialog on this build, so a cancel is what the gate
    // reports back. The engine must treat it as "send nothing".
    await page.evaluate(() => {
      window.NotesScrub.review = () => Promise.resolve({ cancelled: true, map: [], certified: [] });
    });
    await page.getByRole('button', { name: 'File it' }).click();
    await page.waitForTimeout(800);

    expect(filed, 'a cancelled scrub must file nothing').toBe(0);
    await expect(page.locator('.ticket-offer')).toBeVisible();
    await expect(page.locator('.revision-panel-body')).toContainText('stub: the panel covers the button');
  });

  test('a technician never gets the offer, because they cannot point at the page', async ({ page }) => {
    await pointAtThePage(page, 'user');
    // The click on the heading did nothing at all for a technician.
    await expect(page.locator('.revision-chip')).toHaveCount(0);
    await expect(page.locator('.ticket-offer')).toHaveCount(0);
  });
});


/* The keyword.
 *
 * His ruling of 2026-08-05: "I also need a secret 'file' keyword that I can put
 * on when it can't tell if I am giving feedback on the page or the content. If
 * it sees the word 'stub' anywhere in there it should ask."
 *
 * Pointing says it by where you clicked. The word says it outright, which is
 * what the ambiguous case needs.
 */
test.describe('the stub keyword', () => {
  function tokenFor(role) {
    const p = { role, kid: 'k', exp: Math.floor(Date.now() / 1000) + 3600, tools: ['bt'] };
    return Buffer.from(JSON.stringify(p)).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + '.sig';
  }
  async function open(page, role) {
    await page.goto('/notes/bt/');
    await page.evaluate((t) => localStorage.setItem('notes_auth_token', t), tokenFor(role));
    await page.goto('/notes/bt/');
    await page.waitForSelector('#root h1', { timeout: 45000 });
    const fab = page.locator('.revision-fab');
    if (await fab.isVisible().catch(() => false)) await fab.click();
    await expect(page.locator('.revision-input')).toBeVisible();
  }

  test('the word alone asks, with nothing pointed at', async ({ page }) => {
    await open(page, 'admin');
    let llmCalls = 0;
    await page.route('**/api/llm-call**', (r) => { llmCalls++; return r.abort(); });

    await page.locator('.revision-input').fill('the panel scroll jumps when a proposal lands, stub this');
    await page.locator('.revision-send').click();

    const offer = page.locator('.ticket-offer');
    await expect(offer).toBeVisible();
    await expect(offer).toContainText('the panel scroll jumps when a proposal lands');
    expect(llmCalls, 'a stub must never reach the note model').toBe(0);
  });

  test('it asks rather than filing, so the word is never a send button', async ({ page }) => {
    await open(page, 'admin');
    let filed = 0;
    await page.route('**/api/admin/ticket**', (r) => { filed++; return r.abort(); });
    await page.locator('.revision-input').fill('stub: the copy button is easy to miss');
    await page.locator('.revision-send').click();
    await expect(page.locator('.ticket-offer')).toBeVisible();
    expect(filed, 'his ruling was that it asks').toBe(0);
  });

  const reply = (o) => ({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(o) }], usage: { output_tokens: 100 }, stop_reason: 'end_turn' }),
  });
  const NOTE_OUT = {
    individualsPresent: ['Client'], clinicalStatus: ['Presented Tired'],
    clinicalStatusNarrative: 'The client presented as tired on arrival today.',
    purpose: ['Worked on goals as stated in the treatment plan'], servicePaused: 'No',
    abaTechniques: ['Discrete Trial Training'],
    lessonProgressNarrative: 'A three-item array was used across the money program.',
    antecedentStrategies: ['Offered choices'],
    antecedentNarrative: 'Choices were offered before each demand presented.',
    consequenceStrategies: ['Redirection'],
    consequenceEffectiveness: 'Moderately effective at addressing behaviors within session',
    behaviorPlanNarrative: 'Elopement occurred on two occasions during the session.',
    clientProgress: 'Steady progress towards goals and behaviors',
    actionItems: ['None'],
    followUpNarrative: 'No new questions or concerns for the BCBA at this time.',
    hints: [],
  };

  async function fillAndGenerate(page, url = '/notes/bt/') {
    await page.goto(url);
    await page.evaluate((t) => localStorage.setItem('notes_auth_token', t), tokenFor('admin'));
    await page.goto(url);
    await page.getByRole('textbox', { name: /Skill Acquisition/i }).fill('DTT money 3-item array' + FLOOR_PAD.lesson);
    await page.getByRole('textbox', { name: /Antecedent Strategies/i }).fill('first-then board' + FLOOR_PAD.antecedent);
    await page.getByRole('textbox', { name: /Behavior & Staff Response/i }).fill('elopement, blocked' + FLOOR_PAD.behavior);
    await page.getByRole('textbox', { name: /Session Start/i }).fill(FLOOR_PAD.session);
    await page.getByRole('button', { name: 'Generate Note' }).click();
    const ack = page.locator('#notes-ack-go');
    if (await ack.isVisible({ timeout: 5000 }).catch(() => false)) {
      await page.locator('#notes-ack-cb').check();
      await ack.click();
    }
    const scrub = page.locator('#notes-scrub-go');
    if (await scrub.isVisible({ timeout: 1500 }).catch(() => false)) await scrub.click();
  }

  // A real note, so the section cards exist. Before drafting, every label on the
  // page is page furniture, which is the opposite of the case being tested.
  async function drafted(page) {
    let calls = 0;
    await page.route('**/api/llm-call**', (r) => {
      calls++;
      return r.fulfill(reply(calls === 1 ? { sufficient: true, questions: [] } : NOTE_OUT));
    });
    await fillAndGenerate(page);
    await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
    const close = page.locator('.revision-panel-close');
    if (await close.isVisible({ timeout: 2000 }).catch(() => false)) await close.click();
  }

  test('the word wins on a section he pointed at, so pointing is not the decider', async ({ page }) => {
    await drafted(page);
    await page.locator('.point-toggle').click();
    await page.getByText('Narrative of Lesson Progress', { exact: true }).click();
    // A genuine note section, which without the word would become a revision.
    await expect(page.locator('.revision-chip')).toContainText('Section:');

    let revisions = 0;
    await page.unroute('**/api/llm-call**');
    await page.route('**/api/llm-call**', (r) => { revisions++; return r.abort(); });
    await page.locator('.revision-input').fill('this section heading is wrong, stub it');
    await page.locator('.revision-send').click();

    await expect(page.locator('.ticket-offer')).toBeVisible();
    expect(revisions, 'the keyword overrides where he clicked').toBe(0);
  });

  test('the section he pointed at becomes the target on the stub', async ({ page }) => {
    await drafted(page);
    await page.locator('.point-toggle').click();
    await page.getByText('Narrative of Lesson Progress', { exact: true }).click();

    let filed = null;
    await page.unroute('**/api/llm-call**');
    await page.route('**/api/admin/ticket**', async (r) => {
      filed = JSON.parse(r.request().postData() || '{}');
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, card: 'DEV-99' }) });
    });
    await page.locator('.revision-input').fill('stub: this heading is wrong');
    await page.locator('.revision-send').click();
    await page.getByRole('button', { name: 'File it' }).click();
    await expect(page.locator('.revision-panel-body')).toContainText('Filed: DEV-99 (Idea Draft).');

    expect(filed, 'the stub must record what he was looking at').toBeTruthy();
    expect(filed.target).toBe('section: Narrative of Lesson Progress');
  });

  test('a thread turn pointed at is filed as its kind and heading, not its words', async ({ page }) => {
    await drafted(page);
    await page.locator('.revision-fab').click();
    await page.locator('.point-toggle').click();
    const turn = page.locator('[data-thread-turn]').first();
    const heading = await turn.getAttribute('data-thread-turn');
    const said = (await turn.innerText()).trim().replace(/\s+/g, ' ');
    expect(said.length, 'the turn must hold words to leak').toBeGreaterThan(10);
    await turn.click();
    await expect(page.locator('.revision-chip')).toBeVisible();

    let filed = null;
    await page.unroute('**/api/llm-call**');
    await page.route('**/api/llm-call**', (r) => r.abort());
    await page.route('**/api/admin/ticket**', async (r) => {
      filed = JSON.parse(r.request().postData() || '{}');
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, card: 'DEV-7' }) });
    });
    await page.locator('.revision-input').fill('stub: the panel covers the button');
    await page.locator('.revision-send').click();
    await page.getByRole('button', { name: 'File it' }).click();
    await expect(page.locator('.revision-panel-body')).toContainText('Filed: DEV-7 (Idea Draft).');

    expect(filed.target).toBe(`quote: ${heading}`);
    expect(filed.target).not.toContain(said.slice(0, 20));
    expect(filed.note).toBe('stub: the panel covers the button');
  });

  test('triage answers on screen are not filed with the ticket', async ({ page }) => {
    const ANSWER = 'He settled after the second prompt at the table.';
    await page.route('**/api/llm-call**', (r) => r.fulfill(reply({
      sufficient: false, readiness: 70,
      questions: [{ field: 'fBehavior', question: 'How did the elopement end?', suggestions: [] }],
    })));
    // The answer boxes under each question are the author aid's floor plan.
    await fillAndGenerate(page, '/notes/bt/?aid=1');
    const box = page.locator('[data-question-answer="0"]');
    await expect(box).toBeVisible({ timeout: 20000 });
    await box.fill(ANSWER);

    let filed = null;
    await page.route('**/api/admin/ticket**', async (r) => {
      filed = JSON.parse(r.request().postData() || '{}');
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, card: 'DEV-8' }) });
    });
    await page.locator('.revision-input').fill('stub: the panel covers the button');
    await page.locator('.revision-send').click();
    await page.getByRole('button', { name: 'File it' }).click();
    await expect(page.locator('.revision-panel-body')).toContainText('Filed: DEV-8 (Idea Draft).');

    expect(filed.note).toBe('stub: the panel covers the button');
    expect(filed.note).not.toContain('settled after the second prompt');
    expect(filed.note).not.toContain('How did the elopement end');
  });

  test('a message without the word does not become a ticket', async ({ page }) => {
    // The keyword must be the only thing that diverts a message. That an
    // ordinary revision still revises is covered by the revision specs, which
    // draft a note first; here there is nothing to revise, so this asserts the
    // half it can actually see.
    await open(page, 'admin');
    await page.route('**/api/llm-call**', (r) => r.abort());
    await page.locator('.revision-input').fill('make the behaviour section shorter');
    await page.locator('.revision-send').click();
    await page.waitForTimeout(1200);
    await expect(page.locator('.ticket-offer')).toHaveCount(0);
  });

  test('a technician saying stub gets no offer, because they cannot file one', async ({ page }) => {
    await open(page, 'user');
    await page.route('**/api/llm-call**', (r) => r.abort());
    await page.locator('.revision-input').fill('stub this, the button is confusing');
    await page.locator('.revision-send').click();
    await page.waitForTimeout(1200);
    await expect(page.locator('.ticket-offer')).toHaveCount(0);
  });
});
