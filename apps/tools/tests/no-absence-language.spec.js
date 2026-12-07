import { test, expect } from '@playwright/test';

// A note records what was done, never what was not done.
//
// WHAT WENT WRONG. A generated BT note came back carrying "Behavior rates
// relative to recent sessions were not reported in the session documentation."
// Nothing in that sentence is invented, so every anti-fabrication rule in the
// prompt passed it, and it is still the wrong sentence: it describes the
// paperwork rather than the client, and whoever reads the record next learns
// nothing from it.
//
// WHERE IT CAME FROM. The narrative guidance ordered the comparison outright -
// "state whether behavior increased, decreased, or held steady relative to
// recent sessions" - with no condition on the technician having reported one.
// A specific standing order beats the general "leave the gap" rule that sits
// further up the prompt, so the model obeyed it the only way it could without
// fabricating: by reporting the gap. The fix makes the order conditional and
// bans absence sentences outright, in the shared register rules where it
// reaches every session note tool.
//
// The gap itself already had a channel. no_rate_comparison is a hint, and hints
// reach the technician who can still answer them, which is the whole reason the
// note can afford to say nothing.

// WHERE THE RULE IS PINNED NOW. The system prompt left the public files with
// card DEV-111, so the absence rule itself (NEVER DOCUMENT AN ABSENCE, the words
// it bans, the zero-rate carve-out, and SAP being left out of it) is pinned in
// voice-module against the stored prompts, in prompt-api/test/<key>-prompt-content.test.js
// for bt, sup, assess, parent and sap_design. What stays here is the user turn
// the browser still builds.

const BT_PAGE = '/notes/bt/index.html';

const ready = async (page, path) => {
  await page.goto(path);
  await page.waitForFunction(() => !!(window.NOTE_TOOLS && window.NOTE_TOOLS.length));
};

test.describe('the BT prompt no longer orders a comparison it may not have', () => {
  let user;

  test.beforeEach(async ({ page }) => {
    await ready(page, BT_PAGE);
    // A realistic intake that reports a behavior and its response but never
    // compares the session to any other. This is the exact input that produced
    // the reported sentence.
    user = await page.evaluate(() =>
      window.NOTE_TOOLS.find((t) => t.id === 'bt').buildUserPrompt({
        placeOfService: 'Home',
        fSession: 'Client met me at the door, calm.',
        fLesson: 'Ran tacting, 8 of 10 with a gestural prompt.',
        fAntecedent: 'Gave a two minute warning before transitions, helped.',
        fBehavior: 'Two instances of aggression, blocked and withheld attention.',
        fFollowUp: '',
      }));
  });

  test('the standing order to state a comparison is gone', async () => {
    // The removal is the fix, so the absence of the old wording is what pins it.
    expect(user).not.toMatch(/quantitative where reported; state whether behavior/i);
  });

  test('the comparison is conditional on the notes carrying one', async () => {
    expect(user).toMatch(/ONLY IF the notes give you that comparison/);
  });

  test('and a missing comparison routes to the hint, not into the note', async () => {
    expect(user).toMatch(/emit the no_rate_comparison hint/);
    expect(user).toMatch(/never state that the comparison is missing/i);
  });

  test('the copy-paste path does not write a nudge into the note either', async ({ page }) => {
    const labeled = await page.evaluate(() =>
      window.NOTE_TOOLS.find((t) => t.id === 'bt').buildLabeledPrompt({ fBehavior: 'x' }));
    expect(labeled).not.toMatch(/write a brief note prompting the BT to add detail/i);
    expect(labeled).toMatch(/leave that narrative blank/i);
  });
});

test.describe('a zero is still an observation', () => {
  // The dangerous over-correction. These tools ask for behavior counts
  // INCLUDING zero, so a rule that bans the word "not" would delete real
  // clinical content. The prompt half of this is pinned in voice-module
  // (bt-prompt-content.test.js); the intake half stays here.
  test('the intake still asks for a count even when it is zero', async ({ page }) => {
    await ready(page, BT_PAGE);
    const user = await page.evaluate(() =>
      window.NOTE_TOOLS.find((t) => t.id === 'bt').buildUserPrompt({ fBehavior: 'none today' }));
    expect(user).toMatch(/behavior of concern incl\. zero/i);
  });
});
