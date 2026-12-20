import { test, expect } from '@playwright/test';

/**
 * DEV-192: the token board's VR schedule and Retry.
 *
 * Two faults, fixed together:
 *  1. Matching Game, Matching Market and Receptive Words kept their own copy
 *     of a VR schedule that was 0-based against a 1-based trial counter, so
 *     VR 1 never paid and higher VR values could run a whole round dry. The
 *     shared board (token-board.js) had the same defect fixed earlier, but
 *     floored VR 1 to VR 2. Ruled by the maintainer: VR 1 pays every trial.
 *  2. Retry voids the trial in the data but left its token on the bar, so a
 *     retried trial could earn a second token. Retry now rewinds the board to
 *     just before the voided trial, in all eight games that have both.
 *
 * Gameplay is driven through each game's own functions with page.evaluate:
 * the point is the token bookkeeping, not the animations. `beginTrial` is a
 * top-level function declaration, so it is a writable property of window and
 * can be stubbed to keep Retry from rendering a new trial.
 */

async function freshPage(page, path) {
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForLoadState('networkidle');
}

// ── Shared board (token-board.js) ────────────────────────────────────────────

async function sharedController(page, cfg, opts = {}) {
  return page.evaluate(({ cfg, opts }) => {
    const ns = 'retryspec' + Math.random().toString(36).slice(2);
    localStorage.setItem('noaba.tokens.' + ns + '.v1', JSON.stringify(Object.assign({
      enabled: true, scheduleType: 'FR', scheduleValue: 1,
      startingTokens: 0, goalTokens: 999999, tokenEmoji: '⭐',
    }, cfg)));
    window.__goalLost = 0;
    window.__ctl = window.NooutcoTokens.create({
      namespace: ns,
      onGoalLost: () => { window.__goalLost++; },
    });
    window.__ctl.startSession();
    return true;
  }, { cfg, opts });
}

test.describe('Shared board: VR 1 and revokeLast', () => {
  test.beforeEach(async ({ page }) => { await freshPage(page, '/clock/'); });

  test('VR 1 delivers on every award', async ({ page }) => {
    await sharedController(page, { scheduleType: 'VR', scheduleValue: 1 });
    const tokens = await page.evaluate(() => {
      for (let i = 0; i < 20; i++) window.__ctl.award();
      return window.__ctl.getTokens();
    });
    expect(tokens).toBe(20);
  });

  test('nextVRGap is exported and returns 1 for VR 1', async ({ page }) => {
    const gaps = await page.evaluate(() =>
      Array.from({ length: 50 }, (_, i) => window.NooutcoTokens.nextVRGap(1, i, i)));
    expect(new Set(gaps)).toEqual(new Set([1]));
  });

  test('revokeLast restores the board once and only once', async ({ page }) => {
    await sharedController(page, { scheduleType: 'FR', scheduleValue: 1 });
    const r = await page.evaluate(() => {
      const c = window.__ctl;
      c.award(); c.award();
      const before = c.getTokens();
      c.award();
      const first = c.revokeLast();
      const after = c.getTokens();
      const second = c.revokeLast();
      return { before, after, first, second, end: c.getTokens() };
    });
    expect(r.before).toBe(2);
    expect(r.first).toBe(true);
    expect(r.after).toBe(2);
    expect(r.second).toBe(false);
    expect(r.end).toBe(2);
  });

  test('revokeLast rewinds the schedule, so FR 2 still pays on the right trial', async ({ page }) => {
    await sharedController(page, { scheduleType: 'FR', scheduleValue: 2 });
    const r = await page.evaluate(() => {
      const c = window.__ctl;
      c.award();            // trial 1: no token
      c.award();            // trial 2: token
      c.revokeLast();       // trial 2 voided
      const afterRevoke = c.getTokens();
      c.award();            // trial 2 again: token
      return { afterRevoke, end: c.getTokens() };
    });
    expect(r.afterRevoke).toBe(0);
    expect(r.end).toBe(1);
  });

  test('startSession clears the snapshot', async ({ page }) => {
    await sharedController(page, {});
    const r = await page.evaluate(() => {
      const c = window.__ctl;
      c.award();
      c.startSession();
      return c.revokeLast();
    });
    expect(r).toBe(false);
  });

  test('a revoke that drops below the goal calls onGoalLost and clears the goal mark', async ({ page }) => {
    await sharedController(page, { goalTokens: 2 });
    const r = await page.evaluate(() => {
      const c = window.__ctl;
      c.award(); c.award();
      const met = c.isGoalMet();
      c.revokeLast();
      return { met, after: c.isGoalMet(), lost: window.__goalLost };
    });
    expect(r.met).toBe(true);
    expect(r.after).toBe(false);
    expect(r.lost).toBe(1);
  });
});

// ── Own-copy games: VR schedule ──────────────────────────────────────────────

const OWN_GAMES = [
  { name: 'matching', url: '/matching/' },
  { name: 'market', url: '/market/' },
  { name: 'receptive', url: '/receptive/' },
];

/** Drive `awards` independent-correct awards through the game's own function.
 *  Each call is one trial, so the flag the Retry path reads is cleared first. */
async function ownRun(page, { scheduleType, scheduleValue, awards, rounds = 1 }) {
  return page.evaluate(({ scheduleType, scheduleValue, awards, rounds }) => {
    const out = [];
    for (let r = 0; r < rounds; r++) {
      state.tokenBoardEnabled = true;
      state.active = true;
      state.scheduleType = scheduleType;
      state.scheduleValue = scheduleValue;
      state.startingTokens = 0;
      state.goalTokens = 1000000;
      initializeTokenBoard();
      const gaps = [];
      let last = 0;
      for (let t = 1; t <= awards; t++) {
        const before = state.currentTokens;
        awardTokensForTrial();
        if (state.currentTokens > before) { gaps.push(t - last); last = t; }
      }
      out.push({ delivered: state.currentTokens, gaps });
    }
    return out;
  }, { scheduleType, scheduleValue, awards, rounds });
}

for (const g of OWN_GAMES) {
  test.describe(`${g.name}: VR schedule`, () => {
    test.beforeEach(async ({ page }) => { await freshPage(page, g.url); });

    test('VR 1 pays on every independent correct answer', async ({ page }) => {
      const [r] = await ownRun(page, { scheduleType: 'VR', scheduleValue: 1, awards: 10 });
      expect(r.delivered).toBe(10);
    });

    for (const value of [2, 5]) {
      test(`VR ${value} never runs a round dry and keeps gaps inside 2n-1`, async ({ page }) => {
        const runs = await ownRun(page, { scheduleType: 'VR', scheduleValue: value, awards: 200, rounds: 50 });
        for (const [i, r] of runs.entries()) {
          expect(r.delivered, `round ${i}`).toBeGreaterThan(0);
          expect(r.gaps[0], `round ${i}: first token`).toBeLessThanOrEqual(value);
          expect(Math.max(...r.gaps), `round ${i}: longest gap`).toBeLessThanOrEqual(2 * value - 1);
        }
      });
    }
  });
}

// ── Retry in all eight games ─────────────────────────────────────────────────

for (const g of OWN_GAMES) {
  test.describe(`${g.name}: Retry takes back the voided trial's token`, () => {
    test.beforeEach(async ({ page }) => { await freshPage(page, g.url); });

    test('earn, Retry, earn again leaves one token', async ({ page }) => {
      const r = await page.evaluate(() => {
        window.beginTrial = () => { state.tokenAwardedThisTrial = false; };
        state.tokenBoardEnabled = true;
        state.active = true;
        state.scheduleType = 'FR';
        state.scheduleValue = 1;
        state.startingTokens = 0;
        state.goalTokens = 10;
        initializeTokenBoard();
        state.tokenAwardedThisTrial = false;
        awardTokensForTrial();
        const afterFirst = state.currentTokens;
        onRetryClick();
        const afterRetry = state.currentTokens;
        awardTokensForTrial();
        return { afterFirst, afterRetry, end: state.currentTokens };
      });
      expect(r.afterFirst).toBe(1);
      expect(r.afterRetry).toBe(0);
      expect(r.end).toBe(1);
    });

    test('Retry of a trial that earned nothing leaves the bar as it was', async ({ page }) => {
      const r = await page.evaluate(() => {
        window.beginTrial = () => { state.tokenAwardedThisTrial = false; };
        state.tokenBoardEnabled = true;
        state.active = true;
        state.scheduleType = 'FR';
        state.scheduleValue = 1;
        state.startingTokens = 0;
        state.goalTokens = 10;
        initializeTokenBoard();
        state.tokenAwardedThisTrial = false;
        awardTokensForTrial();               // trial 1 earns
        state.tokenAwardedThisTrial = false; // trial 2 begins and ends with no award (e.g. an error)
        const before = state.currentTokens;
        onRetryClick();
        return { before, after: state.currentTokens };
      });
      expect(r.after).toBe(r.before);
    });
  });
}

const SHARED_GAMES = [
  { name: 'clock', url: '/clock/', ns: 'clock' },
  { name: 'intraverbal', url: '/intraverbal/', ns: 'intraverbal' },
  { name: 'patterns', url: '/patterns/', ns: 'patterns' },
  // Sequences has no settings panel for the token board today (its old
  // #extra-panel was retired), so the board is switched on through its saved
  // config rather than the checkbox. The Retry path is the same code.
  { name: 'sequences', url: '/sequences/', ns: 'sequences' },
  { name: 'ffc', url: '/ffc/', ns: 'ffc' },
];

/** Switch the shared board on through its saved config, then reload so the
 *  controller starts with it. Works whether or not the page shows the checkbox. */
async function enableBoard(page, ns, goal) {
  await page.evaluate(({ ns, goal }) => {
    localStorage.setItem('noaba.tokens.' + ns + '.v1', JSON.stringify({
      enabled: true, scheduleType: 'FR', scheduleValue: 1,
      startingTokens: 0, goalTokens: goal, tokenEmoji: '⭐',
    }));
  }, { ns, goal });
  await page.reload();
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => {
    window.__nooutcoTokens.startSession();
    window.beginTrial = () => { state.tokenAwardedThisTrial = false; };
  });
}

for (const g of SHARED_GAMES) {
  test.describe(`${g.name}: Retry takes back the voided trial's token`, () => {
    test.beforeEach(async ({ page }) => { await freshPage(page, g.url); });

    test('earn, Retry, earn again leaves one token', async ({ page }) => {
      await enableBoard(page, g.ns, 10);
      const r = await page.evaluate(() => {
        state.tokenAwardedThisTrial = false;
        awardTrialToken();
        const afterFirst = window.__nooutcoTokens.getTokens();
        onRetryClick();
        const afterRetry = window.__nooutcoTokens.getTokens();
        awardTrialToken();
        return { afterFirst, afterRetry, end: window.__nooutcoTokens.getTokens() };
      });
      expect(r.afterFirst).toBe(1);
      expect(r.afterRetry).toBe(0);
      expect(r.end).toBe(1);
    });

    test('Retry of a trial that earned nothing leaves the bar as it was', async ({ page }) => {
      await enableBoard(page, g.ns, 10);
      const r = await page.evaluate(() => {
        state.tokenAwardedThisTrial = false;
        awardTrialToken();
        state.tokenAwardedThisTrial = false;
        const before = window.__nooutcoTokens.getTokens();
        onRetryClick();
        return { before, after: window.__nooutcoTokens.getTokens() };
      });
      expect(r.after).toBe(r.before);
    });
  });
}

// ── Finish & SR hides when a Retry takes the bar below the goal ──────────────

test('matching: Retry of the goal trial hides Finish & SR', async ({ page }) => {
  await freshPage(page, '/matching/');
  await page.evaluate(() => {
    window.beginTrial = () => { state.tokenAwardedThisTrial = false; };
    state.tokenBoardEnabled = true;
    state.active = true;
    state.scheduleType = 'FR';
    state.scheduleValue = 1;
    state.startingTokens = 0;
    state.goalTokens = 1;
    initializeTokenBoard();
    state.tokenAwardedThisTrial = false;
    awardTokensForTrial();
  });
  await expect(page.locator('#btn-finish-sr')).toBeVisible();
  await page.evaluate(() => onRetryClick());
  await expect(page.locator('#token-board')).not.toHaveClass(/goal-reached/);
  await expect(page.locator('#btn-finish-sr')).toBeHidden();
});

for (const g of [{ name: 'clock', url: '/clock/' }, { name: 'ffc', url: '/ffc/' }]) {
  test(`${g.name}: Retry of the goal trial hides Finish & SR`, async ({ page }) => {
    await freshPage(page, g.url);
    await page.evaluate(() => {
      const chk = document.getElementById('chk-token-board');
      if (!chk.checked) { chk.checked = true; chk.dispatchEvent(new Event('change', { bubbles: true })); }
      const goalInp = document.getElementById('inp-goal-tokens');
      goalInp.value = '1';
      goalInp.dispatchEvent(new Event('change', { bubbles: true }));
      window.__nooutcoTokens.startSession();
      window.beginTrial = () => { state.tokenAwardedThisTrial = false; };
      state.tokenAwardedThisTrial = false;
      awardTrialToken();
    });
    await expect(page.locator('#btn-finish-sr')).toBeVisible();
    await page.evaluate(() => onRetryClick());
    await expect(page.locator('#token-board')).not.toHaveClass(/goal-reached/);
    await expect(page.locator('#btn-finish-sr')).toBeHidden();
  });
}
