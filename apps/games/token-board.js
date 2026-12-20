'use strict';

/*
 * NooutcoTokens - shared FR/VR token board.
 *
 * Encapsulates the canonical reinforcement-schedule logic (Fixed Ratio /
 * Variable Ratio) and the token-board DOM contract used by the games, so games
 * that lacked a token board can gain one without re-implementing the math.
 *
 * Canonical DOM IDs (must exist on the page; same as the market game so the
 * Playwright contract holds):
 *   #chk-token-board, #token-settings,
 *   #sel-schedule-type, #inp-schedule-value, #inp-starting-tokens,
 *   #inp-goal-tokens, #sel-token-emoji,
 *   #token-board, #token-emoji-display, #token-progress-text
 *
 * API (window.NooutcoTokens.create(opts) → controller):
 *   opts.namespace  string   localStorage key suffix (required, e.g. 'emotionID')
 *   opts.onGoal()            fired once when currentTokens first reaches goal
 *   opts.onAward(n)          fired after each awarded trial (n = currentTokens)
 *   opts.onGoalLost()        fired when revokeLast() takes the bar back below goal
 *   controller.award()       call on each correct/independent trial
 *   controller.revokeLast()  undo the most recent award() (Retry voids a trial);
 *                            returns true if there was one to undo
 *   controller.startSession()reset tokens to starting + re-pick random emoji
 *   controller.reset()       alias for startSession
 *   controller.isEnabled()   boolean
 *   controller.isGoalMet()   boolean
 *   controller.getConfig()   current persisted config snapshot
 */
(function () {
  const EMOJI_POOL = ['⭐', '🔷', '💎', '✨', '🎁', '🏆', '💫', '🌟'];
  const DISPLAY_CAP = 20;

  function $(id) {
    return document.getElementById(id);
  }
  function pickRandomEmoji() {
    return EMOJI_POOL[Math.floor(Math.random() * EMOJI_POOL.length)];
  }

  /**
   * Variable Ratio: how many more trials until the next reinforcement.
   *
   * Gaps are drawn one at a time rather than seeded as a fixed list, because a
   * session's length is not known in advance and a pre-seeded list cannot steer
   * itself. Before each draw we work out how many trials from now a delivery
   * would put the realised ratio exactly on target:
   *
   *     ideal = value * (delivered + 1) - trialsCompleted
   *
   * then jitter around that inside a hard window. A long gap shrinks `ideal`
   * and pulls the next delivery in; a short one pushes it out. Individual gaps
   * still vary - that is what makes it a VR rather than an FR - but the running
   * average tracks `value` over any number of trials instead of drifting.
   *
   * The first gap is capped at `value`, so a learner never waits longer than
   * the configured ratio for the first token: VR3 delivers on trial 1, 2 or 3,
   * never later. Subsequent gaps are capped at 2*value - 1, keeping the window
   * symmetric about the mean and bounding the worst case anyone can sit
   * through. A VR2 can therefore never run more than 3 trials dry.
   *
   * VR 1 is a ratio of one and pays on every trial, the same as FR 1. It used
   * to be floored to VR 2; the maintainer ruled that VR 1 means every trial.
   */
  function nextVRGap(value, trialsCompleted, delivered) {
    const n = Math.max(1, Math.round(value) || 1);
    if (n === 1) return 1;
    const lo = 1;
    const hi = delivered === 0 ? n : 2 * n - 1;
    const ideal = n * (delivered + 1) - trialsCompleted;
    const centre = Math.min(hi, Math.max(lo, ideal));
    const spread = Math.max(1, n - 1);
    const jitter = (Math.random() * 2 - 1) * spread;
    return Math.min(hi, Math.max(lo, Math.round(centre + jitter)));
  }

  function create(opts) {
    opts = opts || {};
    const namespace = opts.namespace || 'default';
    const KEY = 'noaba.tokens.' + namespace + '.v1';
    const onGoal = typeof opts.onGoal === 'function' ? opts.onGoal : function () {};
    const onAward = typeof opts.onAward === 'function' ? opts.onAward : function () {};
    const onGoalLost = typeof opts.onGoalLost === 'function' ? opts.onGoalLost : function () {};

    const el = {
      chk: $('chk-token-board'),
      settings: $('token-settings'),
      schedType: $('sel-schedule-type'),
      schedValue: $('inp-schedule-value'),
      starting: $('inp-starting-tokens'),
      goal: $('inp-goal-tokens'),
      emoji: $('sel-token-emoji'),
      board: $('token-board'),
      emojiDisplay: $('token-emoji-display'),
      progressText: $('token-progress-text'),
    };

    const cfg = {
      enabled: false,
      scheduleType: 'FR',
      scheduleValue: 1,
      startingTokens: 0,
      goalTokens: 10,
      tokenEmoji: 'random',
    };

    const run = {
      currentTokens: 0,
      chosenEmoji: '⭐',
      trialsCompleted: 0,
      vrNextAt: 0,      // absolute trial number of the next VR delivery
      vrDelivered: 0,   // VR deliveries this session (uncapped by goalTokens)
      goalFired: false,
    };

    // State as it stood just before the most recent award(), so Retry can void
    // that trial's token. One level deep: only the latest trial can be retried.
    let lastSnapshot = null;

    function load() {
      try {
        const s = JSON.parse(localStorage.getItem(KEY));
        if (s) {
          cfg.enabled = s.enabled ?? cfg.enabled;
          cfg.scheduleType = s.scheduleType ?? cfg.scheduleType;
          cfg.scheduleValue = s.scheduleValue ?? cfg.scheduleValue;
          cfg.startingTokens = s.startingTokens ?? cfg.startingTokens;
          cfg.goalTokens = s.goalTokens ?? cfg.goalTokens;
          cfg.tokenEmoji = s.tokenEmoji ?? cfg.tokenEmoji;
        }
      } catch (_) {}
    }
    function save() {
      try {
        localStorage.setItem(KEY, JSON.stringify(cfg));
      } catch (_) {}
    }

    function syncControlsFromCfg() {
      if (!el.chk) return;
      el.chk.checked = cfg.enabled;
      el.schedType.value = cfg.scheduleType;
      el.schedValue.value = cfg.scheduleValue;
      el.starting.value = cfg.startingTokens;
      el.goal.value = cfg.goalTokens;
      el.emoji.value = cfg.tokenEmoji;
    }

    function updateSettingsVisibility() {
      if (el.settings) el.settings.style.display = cfg.enabled ? 'block' : 'none';
    }

    function startSession() {
      lastSnapshot = null;
      run.trialsCompleted = 0;
      run.vrDelivered = 0;
      run.goalFired = false;
      run.chosenEmoji = cfg.tokenEmoji === 'random' ? pickRandomEmoji() : cfg.tokenEmoji;
      // Draw the opening gap up front so the first token lands within `value`
      // trials rather than wherever a seeded list happened to put it.
      run.vrNextAt = nextVRGap(cfg.scheduleValue, 0, 0);
      run.currentTokens = cfg.startingTokens;
      if (el.board) el.board.hidden = !cfg.enabled;
      render();
    }

    function shouldAward() {
      if (cfg.scheduleType === 'FR') {
        return run.trialsCompleted % cfg.scheduleValue === 0;
      }
      // VR. `>=` rather than `===` on purpose: an equality test can only fire on
      // the exact trial it names, so any drift between the counter and the
      // schedule strands the pointer and the board silently never pays out
      // again. That is not hypothetical - it is the bug this replaced, where a
      // 0-based schedule met a 1-based counter and VR2 delivered nothing at all
      // in half of all sessions.
      if (!run.vrNextAt || run.vrNextAt < 1) {
        run.vrNextAt = run.trialsCompleted + nextVRGap(cfg.scheduleValue, run.trialsCompleted, run.vrDelivered);
      }
      if (run.trialsCompleted < run.vrNextAt) return false;
      run.vrDelivered++;
      run.vrNextAt = run.trialsCompleted + nextVRGap(cfg.scheduleValue, run.trialsCompleted, run.vrDelivered);
      return true;
    }

    function award() {
      if (!cfg.enabled) {
        lastSnapshot = null;
        return;
      }
      lastSnapshot = {
        currentTokens: run.currentTokens,
        trialsCompleted: run.trialsCompleted,
        vrNextAt: run.vrNextAt,
        vrDelivered: run.vrDelivered,
        goalFired: run.goalFired,
      };
      run.trialsCompleted++;
      if (shouldAward() && run.currentTokens < cfg.goalTokens) {
        run.currentTokens++;
        onAward(run.currentTokens);
      }
      render();
    }

    function revokeLast() {
      if (!lastSnapshot) return false;
      const wasMet = run.currentTokens >= cfg.goalTokens;
      Object.assign(run, lastSnapshot);
      lastSnapshot = null;
      const nowMet = run.currentTokens >= cfg.goalTokens;
      if (el.board) el.board.classList.toggle('goal-reached', cfg.enabled && nowMet);
      render();
      if (wasMet && !nowMet) onGoalLost();
      return true;
    }

    function render() {
      if (!cfg.enabled || !el.board) return;
      if (el.emojiDisplay) {
        el.emojiDisplay.textContent = run.chosenEmoji.repeat(Math.min(run.currentTokens, DISPLAY_CAP));
      }
      if (el.progressText) {
        el.progressText.textContent = run.currentTokens + ' / ' + cfg.goalTokens;
      }
      const met = run.currentTokens >= cfg.goalTokens;
      el.board.classList.toggle('goal-reached', met);
      if (met && !run.goalFired) {
        run.goalFired = true;
        onGoal();
      }
    }

    function wire() {
      if (!el.chk) return;
      el.chk.addEventListener('change', () => {
        cfg.enabled = el.chk.checked;
        updateSettingsVisibility();
        if (el.board) {
          el.board.hidden = !cfg.enabled;
          // Clear goal-reached when disabling so anything keyed off it (e.g.
          // attachGoalSR / Finish & SR) doesn't linger while the board is off.
          if (!cfg.enabled) {
            el.board.classList.remove('goal-reached');
            run.goalFired = false;
          }
        }
        if (cfg.enabled) startSession();
        save();
      });
      el.schedType.addEventListener('change', () => {
        cfg.scheduleType = el.schedType.value;
        save();
        if (cfg.enabled) startSession();
      });
      el.schedValue.addEventListener('change', () => {
        cfg.scheduleValue = parseInt(el.schedValue.value, 10) || 1;
        el.schedValue.value = cfg.scheduleValue;
        save();
        if (cfg.enabled) startSession();
      });
      el.starting.addEventListener('change', () => {
        cfg.startingTokens = parseInt(el.starting.value, 10) || 0;
        el.starting.value = cfg.startingTokens;
        run.currentTokens = cfg.startingTokens;
        run.goalFired = false;
        lastSnapshot = null;
        save();
        render();
      });
      el.goal.addEventListener('change', () => {
        cfg.goalTokens = parseInt(el.goal.value, 10) || 10;
        el.goal.value = cfg.goalTokens;
        run.goalFired = false;
        lastSnapshot = null;
        save();
        render();
      });
      el.emoji.addEventListener('change', () => {
        cfg.tokenEmoji = el.emoji.value;
        save();
        if (cfg.enabled) startSession();
      });
    }

    // init
    load();
    syncControlsFromCfg();
    updateSettingsVisibility();
    wire();
    if (cfg.enabled) {
      startSession();
    } else if (el.board) {
      el.board.hidden = true;
    }

    return {
      award,
      revokeLast,
      startSession,
      reset: startSession,
      render,
      isEnabled: () => cfg.enabled,
      isGoalMet: () => run.currentTokens >= cfg.goalTokens,
      getConfig: () => Object.assign({}, cfg),
      getTokens: () => run.currentTokens,
    };
  }

  window.NooutcoTokens = { create, nextVRGap };
})();
