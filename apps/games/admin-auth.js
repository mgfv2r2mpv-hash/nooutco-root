/* admin-auth.js - the one place a games page logs in, stores, reads or clears
 * the admin token (DEV-27).
 *
 * The password goes to POST /api/admin/auth with a Turnstile token and comes
 * back as a signed token that lasts 8 hours. The worker decides whether a token
 * is good; this file reads its expiry only to show the right state.
 *
 * Load it before any script that calls it:
 *   <script src="/admin-auth.js"></script>
 * A page with a login form also loads Turnstile:
 *   <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
 *
 * window.NoocAdminAuth:
 *   isLoggedIn()            a stored token that has not expired
 *   authHeader()            "Bearer <token>" for an admin call
 *   clear()                 forget the token (sign out, or after a 401)
 *   bindLoginForm(options)  wire a password field, a button and an error line
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'games_admin_token';
  // The hash-shaped value older pages stored. Removed on load, so no reader can
  // take it for a token.
  var LEGACY_KEY = 'admin_token';
  var LOGIN_URL = '/api/admin/auth';

  // Turnstile site keys are public. Empty until the games widget exists
  // (DEV-27 step 0); with no key the form posts without a token and the worker
  // refuses it, so nothing opens. A test may set window.NOOC_TURNSTILE_SITEKEY
  // before this file loads.
  var SITEKEY = '';

  var POLL_INTERVAL_MS = 200;
  var POLL_TRIES = 25;

  var MSG_CHECK_PENDING = 'Verification check not complete.';
  var MSG_CHECK_UNAVAILABLE = 'Verification check did not load. Reload the page.';
  var MSG_NETWORK = 'Network error - please try again.';
  var MSG_FAILED = 'Login failed.';

  function store() {
    try { return window.localStorage; } catch (e) { return null; }
  }

  (function dropLegacyToken() {
    var s = store();
    if (s) { try { s.removeItem(LEGACY_KEY); } catch (e) { /* storage blocked */ } }
  })();

  function decodePayload(token) {
    var part = String(token).split('.')[0] || '';
    try {
      var json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
      return JSON.parse(json);
    } catch (e) {
      return null;
    }
  }

  function clear() {
    var s = store();
    if (s) { try { s.removeItem(STORAGE_KEY); } catch (e) { /* storage blocked */ } }
  }

  function token() {
    var s = store();
    var t = s ? (s.getItem(STORAGE_KEY) || '') : '';
    if (!t) return '';
    var payload = decodePayload(t);
    if (!payload || typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) {
      clear();
      return '';
    }
    return t;
  }

  function isLoggedIn() { return token() !== ''; }

  function authHeader() { return 'Bearer ' + token(); }

  function siteKey() {
    return typeof window.NOOC_TURNSTILE_SITEKEY === 'string' ? window.NOOC_TURNSTILE_SITEKEY : SITEKEY;
  }

  /* Render a Turnstile widget into `container` and keep its token. Returns
   * { required, token(), reset() }. Tokens are single-use, so the caller resets
   * after every answer that is not a login. */
  function mountTurnstile(container, onUnavailable) {
    var key = siteKey();
    var current = '';
    var widgetId = null;
    if (!key) {
      return { required: false, token: function () { return ''; }, reset: function () {} };
    }
    (function render(triesLeft) {
      if (!window.turnstile || !window.turnstile.render) {
        if (triesLeft > 0) { setTimeout(function () { render(triesLeft - 1); }, POLL_INTERVAL_MS); return; }
        onUnavailable(MSG_CHECK_UNAVAILABLE);
        return;
      }
      try {
        widgetId = window.turnstile.render(container, {
          sitekey: key,
          callback: function (t) { current = t; },
          'expired-callback': function () { current = ''; },
          'error-callback': function () { current = ''; },
        });
      } catch (e) {
        onUnavailable(MSG_CHECK_UNAVAILABLE);
      }
    })(POLL_TRIES);
    return {
      required: true,
      token: function () { return current; },
      reset: function () {
        current = '';
        if (window.turnstile && widgetId !== null) {
          try { window.turnstile.reset(widgetId); } catch (e) { /* widget gone */ }
        }
      },
    };
  }

  /* POST the password. Resolves { ok, status, error }. */
  function login(password, turnstileToken) {
    return fetch(LOGIN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: password, turnstileToken: turnstileToken }),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok && data && typeof data.token === 'string') {
          var s = store();
          if (s) s.setItem(STORAGE_KEY, data.token);
          return { ok: true, status: res.status, error: '' };
        }
        return { ok: false, status: res.status, error: (data && data.error) || MSG_FAILED };
      });
    }, function () {
      return { ok: false, status: 0, error: MSG_NETWORK };
    });
  }

  /* Wire one login form.
   *   input, button, error   the password field, the submit control, the message line
   *   emptyMessage           shown on an empty password (each page keeps its own words)
   *   onSuccess()            called once a token is stored
   * The Turnstile widget is placed just before the button. */
  function bindLoginForm(opts) {
    var input = opts.input;
    var button = opts.button;
    var errorEl = opts.error;
    var holder = document.createElement('div');
    holder.className = 'nooc-turnstile';
    button.parentNode.insertBefore(holder, button);
    var gate = mountTurnstile(holder, function (msg) { errorEl.textContent = msg; });
    var busy = false;

    function submit() {
      if (busy) return;
      var pw = input.value;
      errorEl.textContent = '';
      if (!pw) { errorEl.textContent = opts.emptyMessage; return; }
      if (gate.required && !gate.token()) { errorEl.textContent = MSG_CHECK_PENDING; return; }
      busy = true;
      button.disabled = true;
      login(pw, gate.token()).then(function (result) {
        busy = false;
        button.disabled = false;
        if (result.ok) {
          input.value = '';
          gate.reset();
          opts.onSuccess();
          return;
        }
        gate.reset();
        errorEl.textContent = result.error;
        input.value = '';
        input.focus();
      });
    }

    button.addEventListener('click', submit);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
    return { submit: submit, reset: gate.reset };
  }

  window.NoocAdminAuth = {
    STORAGE_KEY: STORAGE_KEY,
    isLoggedIn: isLoggedIn,
    authHeader: authHeader,
    clear: clear,
    bindLoginForm: bindLoginForm,
  };
})();
