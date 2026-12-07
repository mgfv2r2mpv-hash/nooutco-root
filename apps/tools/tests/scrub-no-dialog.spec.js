import { test, expect } from '@playwright/test';
import { FLOOR_PAD } from './helpers/bt-floor.js';
import { isTriageCall } from './helpers/llm-call.js';

/* The scrub stopped asking, and still has to be right.
 *
 * Both dialogs are gone: the once-per-page legal acceptance and the confirm-first
 * name review. The maintainer named the second one the chief source of token error,
 * and the mechanism is alarm fatigue - thirty flags of which none are names trains a
 * person to clear the thirty-first without reading it.
 *
 * Deleting a confirmation is only safe if the thing it was confirming still happens,
 * so these are written from that angle. Every one of them would also pass against a
 * build where the dialog merely auto-clicked itself, which is deliberate: what is
 * being pinned is the OUTPUT, not the absence of a click. Two of them pin the
 * absence as well, because a modal that reappears would block the send silently.
 *
 * The notice used to carry a "not a name" button, the only interface caller of
 * nonPii.saveTerm. It wrote the word to the device for good and queued it for
 * the whole clinic, from any login, so it is gone. One test pins its absence.
 */

const NOTE_WITH_NAMES = 'Jacob eloped twice. Mom Sarah called (555) 213-4477 about it.';

function noteReply() {
  return {
    individualsPresent: ['Client'],
    clinicalStatus: ['Presented Tired'],
    clinicalStatusNarrative: 'The client presented as tired on arrival.',
    purpose: ['Worked on goals as stated in the treatment plan'],
    servicePaused: 'No',
    abaTechniques: ['Discrete Trial Training'],
    lessonProgressNarrative: 'The behavior technician used a three-item array.',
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

async function loggedIn(page, role = 'user') {
  await page.goto('/notes/bt/');
  await page.evaluate((r) => {
    const payload = { role: r, kid: 'pw:tech-1', tools: ['bt'], exp: Math.floor(Date.now() / 1000) + 3600 };
    const b64 = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    localStorage.setItem('notes_auth_token', `${b64}.local-test`);
  }, role);
  await page.reload();
}

/** Draft a note carrying names, and hand back every note-call body that was sent. */
async function draft(page, text = NOTE_WITH_NAMES, role = 'user') {
  const calls = [];
  await page.route('**/api/llm-call**', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (!isTriageCall(body)) calls.push(body);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ content: [{ text: JSON.stringify(noteReply()) }] }),
    });
  });

  await loggedIn(page, role);
  await page.getByRole('textbox', { name: /Skill Acquisition/i }).fill(text + FLOOR_PAD.lesson);
  await page.getByRole('textbox', { name: /Antecedent Strategies/i }).fill('first-then board before demands' + FLOOR_PAD.antecedent);
  await page.getByRole('textbox', { name: /Behavior & Staff Response/i }).fill('elopement, blocked and redirected' + FLOOR_PAD.behavior);
  await page.getByRole('textbox', { name: /Session Start/i }).fill(FLOOR_PAD.session);
  await page.getByRole('button', { name: 'Generate Note' }).click();
  await expect(page.getByText('Generated Note')).toBeVisible({ timeout: 30000 });
  return calls;
}

test.describe('the scrub does not ask first', () => {
  test('neither dialog opens, and the note still drafts', async ({ page }) => {
    await draft(page);
    // Asserted after the draft completes rather than during: a modal that opened
    // and closed itself would still have been in the DOM at some point, and what
    // matters is that nothing ever waited on a human.
    await expect(page.locator('#notes-ack-backdrop')).toHaveCount(0);
    await expect(page.locator('#notes-scrub-backdrop')).toHaveCount(0);
  });

  test('the names and the phone number do not reach the API', async ({ page }) => {
    const calls = await draft(page);
    expect(calls.length).toBeGreaterThan(0);
    const sent = JSON.stringify(calls);
    for (const secret of ['Jacob', 'Sarah', '555', '213-4477']) {
      expect(sent, `"${secret}" crossed the wire`).not.toContain(secret);
    }
  });

  test('what went instead is a role token, not a bracket', async ({ page }) => {
    const calls = await draft(page);
    const sent = JSON.stringify(calls);
    // "Client" for the unlabelled name, "Caregiver" for the one behind "Mom".
    // This is the half a scrub-shaped no-op would fail: proving the names are
    // absent says nothing about whether anything readable replaced them.
    expect(sent).toContain('[CLIENT]');
    expect(sent).toContain('[CAREGIVER]');
    expect(sent).not.toMatch(/\[NAME_\d\]/);
  });

  test('the legal notice is on the page before anything is sent', async ({ page }) => {
    await loggedIn(page);
    // It used to be a modal accepted once and never read again. If it is not
    // visible beside the textarea, deleting that modal deleted the notice.
    await expect(page.getByText(/without a signed Business Associate Agreement/i)).toBeVisible();
  });
});

test.describe('the notice carries the escape the dialog used to own', () => {
  test('it names what was taken, and what each became', async ({ page }) => {
    await draft(page);
    const notice = page.getByText('Removed before sending.', { exact: true }).locator('..');
    // Jacob has no cue attached to him, so he is the Client. Sarah has "Mom"
    // directly in front of her, so she is the Caregiver. A build whose role
    // inference reads the whole sentence rather than the word next to the name
    // makes Jacob a Caregiver too, which is what this pins.
    await expect(notice).toContainText('Jacob → [CLIENT]');
    await expect(notice).toContainText('Sarah → [CAREGIVER]');
  });

  for (const role of ['user', 'admin']) {
    test(`the banner offers no 'not a name' button (${role} login)`, async ({ page }) => {
      await draft(page, NOTE_WITH_NAMES, role);
      const notice = page.getByText('Removed before sending.', { exact: true }).locator('..');
      // Not a vacuous pass: the names are listed, there is just no way to keep one.
      await expect(notice).toContainText('Jacob → [CLIENT]');
      await expect(notice.locator('button', { hasText: 'not a name' })).toHaveCount(0);
      await expect(page.getByText('✓ kept next time')).toHaveCount(0);
    });
  }

  test('an identifier is not offered as "not a name"', async ({ page }) => {
    await draft(page);
    const notice = page.getByText('Removed before sending.', { exact: true }).locator('..');
    // A phone number is never "not a name" in a way worth remembering, and a
    // button offering to keep one is a button somebody will eventually press.
    await expect(notice).not.toContainText('213-4477');
    const buttons = await notice.locator('button', { hasText: 'not a name' }).count();
    const names = await notice.locator('button', { hasText: 'not a name' }).allTextContents();
    expect(buttons, `offered on: ${names.join(', ')}`).toBeLessThanOrEqual(2);
  });
});
