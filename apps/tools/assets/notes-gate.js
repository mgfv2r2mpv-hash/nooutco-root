/*
 * notes-gate.js - shared client engine for the notes tools.
 *
 * Two responsibilities:
 *   1. Auth gate  - password login that unlocks server-side "Generate Note".
 *                   Until logged in, the primary button is "Login"; after login
 *                   it becomes "Generate Note". "Generate Prompt" is unaffected.
 *   2. PII scrub  - automatic name detection + tokenization on data SENT OUT to
 *                   the API, with restoration of the real names in the returned
 *                   text. The LLM never sees client/staff names; the clinician's
 *                   drafted note still reads with the real names.
 *
 * Framework-agnostic (vanilla). The React pages read state via NotesGate.isLoggedIn()
 * and re-render by subscribing to NotesGate.subscribe().
 */
(function () {
  "use strict";

  var TOKEN_KEY = "notes_auth_token";
  var EVT = "notes-auth-change";
  // Prefix for locally-saved note drafts (one key per tool). Kept as a constant so
  // logout can wipe every tool's draft - clinician free-text may contain PHI and
  // must not linger in localStorage past the session on a shared/kiosk machine.
  var DRAFT_PREFIX = "notes_draft_";

  // Public Cloudflare Turnstile site key for the login bot check. This is a PUBLIC
  // value and safe to commit. Paste the Site Key from the Turnstile widget created for
  // tools.nooutco.me. Leave "" to disable Turnstile (login proceeds without it) - the
  // worker likewise skips verification unless TURNSTILE_SECRET is set, so both sides
  // must be configured for the check to be enforced.
  //
  // KEEP IN SYNC with SITEKEY in /assets/turnstile-gate.js, which gates the two
  // admin logins - both name the same Turnstile widget.
  var TURNSTILE_SITEKEY = "0x4AAAAAADqSIXik1l5V3Nrd";

  // Cloudflare Super Bot Fight Mode (can't be fully disabled on this plan) challenges
  // every non-static request, so fetch()/XHR to /api/* receives challenge HTML instead
  // of JSON. Static file extensions are exempt, so we suffix API paths with ".js"; the
  // worker strips it before routing. Set to "" (and remove the worker strip) once the
  // edge stops challenging /api/* (e.g. SBFM "Definitely automated" set to Allow).
  var API_SUFFIX = ".js";
  // The ".js" suffix dodges the bot challenge, but Pages' static-asset layer also
  // intercepts clean ".js" GET paths (serving the SPA fallback) until a query string
  // forces the request through to the worker. A per-call cache-buster guarantees the
  // worker is hit and the response is never served stale from cache.
  // The suffix belongs on the PATH, not on the end of the whole string. Appending it
  // last put it after any query string a caller passed, so "/api/style-card?tool=bt&seed=abc"
  // became "/api/style-card?tool=bt&seed=abc.js&_=...": the last parameter was corrupted,
  // and url.pathname no longer ended in ".js", so the exemption this whole mechanism
  // exists to trigger never fired. Split the path from the query first, then rebuild.
  function apiUrl(path) {
    var q = path.indexOf("?");
    var base = q === -1 ? path : path.slice(0, q);
    var qs = q === -1 ? "" : path.slice(q + 1);
    return base + API_SUFFIX + "?" + (qs ? qs + "&" : "") + "_=" + Date.now();
  }

  // Reject with a clear, retryable error if a request stalls at the edge. Behind
  // Super Bot Fight Mode + Pages static-asset interception an /api/* request can
  // intermittently hang; without this the login modal would sit forever on
  // "Logging in…" with neither a close nor an error, forcing a note-losing refresh.
  var LOGIN_TIMEOUT_MS = 20000;
  // Generation is a real LLM round-trip. This bounds the whole request, so it -
  // not the model's own output ceiling - is what actually limits how long a note
  // can get: any part of a tool's maxTokens budget the model can't produce
  // before this fires is unreachable, and the abort still leaves the API call
  // billed. Raised from 45s alongside sup's larger cap so the budget is real.
  // It only fires on a stall; a normal generation returns as soon as it's done.
  var GEN_TIMEOUT_MS = 90000;
  /* The expert pass runs BESIDE a draft rather than in front of it, so its
     budget is what a clinician will wait for after the note has already
     arrived, not what the note itself is worth. Well under GEN_TIMEOUT_MS on
     purpose: a stalled second opinion must give up before the draft it is
     meant to sit next to goes stale. */
  var EXPERT_TIMEOUT_MS = 45000;
  function fetchWithTimeout(url, opts, ms, timeoutMsg) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ms);
    return fetch(url, Object.assign({}, opts, { signal: ctrl.signal }))
      .catch(function (e) {
        if (e && e.name === "AbortError") throw userError(timeoutMsg);
        // Network-level failure (offline, DNS, blocked). The raw message is
        // "Failed to fetch", which tells a clinician nothing - but the situation
        // is one they can act on, so it stays visible rather than being masked.
        if (e instanceof TypeError) throw userError("Server unreachable.\nCheck the connection and retry.");
        throw e;
      })
      .finally(function () { clearTimeout(timer); });
  }

  /* ──────────────────── Error classification ──────────────────── */

  // Two classes of failure, deliberately separated.
  //
  // A *user-facing* error is one a clinician can act on - log in again, retry,
  // ask for access. Its message is written for them, so it is shown verbatim to
  // everyone.
  //
  // An *internal* error is a defect. Its message is engineering detail, so
  // non-admins see GENERIC_ERROR while the real message plus structural
  // diagnostics are filed as an internal ticket instead. Before this split a raw
  // JSON.parse SyntaxError was rendered straight into the note tool's error line,
  // and nothing was recorded about why it threw.
  var GENERIC_ERROR = "Request failed. Please retry. If it repeats, contact the administrator.";

  function userError(message) {
    var e = new Error(message);
    e.userFacing = true;
    return e;
  }

  // `diagnostics` is structural only - stop reason, lengths, parser position.
  // Never note content: model output is clinical prose even after scrubbing.
  function internalError(message, diagnostics) {
    var e = new Error(message);
    e.userFacing = false;
    e.diagnostics = diagnostics || null;
    return e;
  }

  // Compact one-line rendering of a diagnostics bag, shared by the admin's
  // on-screen message and the internal ticket.
  function diagnosticLine(d) {
    return Object.keys(d)
      .filter(function (k) { return d[k] !== null && d[k] !== undefined && d[k] !== ""; })
      .map(function (k) { return k + "=" + d[k]; })
      .join(" · ");
  }

  // What the UI renders for a caught error. Anything not explicitly marked
  // user-facing is treated as internal - an unrecognized throw fails closed to
  // the generic message rather than leaking whatever it happened to say.
  function displayError(e) {
    if (e && e.userFacing) return e.message || GENERIC_ERROR;
    if (!isAdmin()) return GENERIC_ERROR;
    var msg = (e && e.message) || GENERIC_ERROR;
    return e && e.diagnostics ? msg + " [" + diagnosticLine(e.diagnostics) + "]" : msg;
  }

  /* ───────────────────────── Auth ───────────────────────── */

  function getToken() {
    return localStorage.getItem(TOKEN_KEY) || "";
  }

  // Decode the exp claim from our `<payload>.<sig>` token without verifying the
  // signature (the server verifies on every call; this is only for UI state).
  function tokenExp(tok) {
    try {
      var payload = tok.split(".")[0];
      var json = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
      return typeof json.exp === "number" ? json.exp : 0;
    } catch (e) {
      return 0;
    }
  }

  function isLoggedIn() {
    var tok = getToken();
    if (!tok) return false;
    var exp = tokenExp(tok);
    if (exp && exp * 1000 < Date.now()) {
      localStorage.removeItem(TOKEN_KEY);
      return false;
    }
    return true;
  }

  function setToken(tok) {
    if (tok) localStorage.setItem(TOKEN_KEY, tok);
    else localStorage.removeItem(TOKEN_KEY);
    window.dispatchEvent(new Event(EVT));
  }

  /* ─────────────── Draft storage (encrypted at rest) ───────────────
   *
   * A draft is the clinician's own typing, BEFORE the scrub gate runs - the one
   * place in this system where unredacted PHI legitimately exists. It used to
   * sit in localStorage as plaintext until logout, which on a shared clinic
   * laptop meant "until someone else opens devtools".
   *
   * Now: AES-GCM, with a NON-EXTRACTABLE CryptoKey held in IndexedDB. The key
   * material cannot be read by script at all - crypto.subtle will use it but
   * never export it - so a dump of localStorage or of the IndexedDB file yields
   * ciphertext and a key handle that is useless outside this origin.
   *
   * Be clear about what this is not: script running ON this origin can still
   * call decrypt. This defends against passive inspection, device backups and
   * drafts outliving the session - not against an attacker already executing in
   * the page. The hard TTL below is the other half, and the more important one.
   */

  var DRAFT_TTL_MS = 12 * 60 * 60 * 1000; // hard expiry regardless of logout
  var KEY_DB = "noaba-notes";
  var KEY_STORE = "keys";
  var KEY_ID = "draft-key-v1";

  // In-memory plaintext cache. Reads are synchronous against this so the React
  // engine keeps its existing synchronous draft.load(); writes go through it
  // first and encrypt in the background.
  var draftCache = {};
  var draftKeyPromise = null;

  function idb() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(KEY_DB, 1);
      req.onupgradeneeded = function () {
        if (!req.result.objectStoreNames.contains(KEY_STORE)) req.result.createObjectStore(KEY_STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function idbGet(db, k) {
    return new Promise(function (resolve, reject) {
      var r = db.transaction(KEY_STORE, "readonly").objectStore(KEY_STORE).get(k);
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
    });
  }

  function idbPut(db, k, v) {
    return new Promise(function (resolve, reject) {
      var t = db.transaction(KEY_STORE, "readwrite");
      t.objectStore(KEY_STORE).put(v, k);
      t.oncomplete = function () { resolve(); };
      t.onerror = function () { reject(t.error); };
    });
  }

  // Reuse the stored key so drafts survive a reload; mint one on first use.
  // extractable:false is the whole point - do not "fix" it to true.
  function draftKey() {
    if (draftKeyPromise) return draftKeyPromise;
    draftKeyPromise = (function () {
      if (!window.indexedDB || !window.crypto || !crypto.subtle) return Promise.resolve(null);
      return idb().then(function (db) {
        return idbGet(db, KEY_ID).then(function (existing) {
          if (existing) return existing;
          return crypto.subtle
            .generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
            .then(function (k) { return idbPut(db, KEY_ID, k).then(function () { return k; }); });
        });
      }).catch(function () { return null; });
    })();
    return draftKeyPromise;
  }

  function b64(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function unb64(str) {
    var bin = atob(str);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function encryptRecord(obj) {
    return draftKey().then(function (key) {
      var plain = new TextEncoder().encode(JSON.stringify(obj));
      // No key (no WebCrypto / private-mode IndexedDB): store nothing rather
      // than silently falling back to plaintext. Losing a draft is recoverable;
      // writing unredacted PHI to disk in the clear is not.
      if (!key) return null;
      var iv = crypto.getRandomValues(new Uint8Array(12));
      return crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, plain).then(function (buf) {
        return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(new Uint8Array(buf)), savedAt: Date.now() });
      });
    });
  }

  /* `ttlMs` null means no age limit, and that is a DIFFERENT RECORD rather than a
     relaxed draft. A draft holds the clinician's own typing from before the
     scrub, which is the one place unredacted PHI legitimately exists here, so it
     dies on a clock. The type-time screen list holds no note text at all and
     expires in notes-since-last-seen instead, so a hard twelve hours would buy
     nothing and would make a technician re-answer the same six words every
     morning. */
  function decryptRecord(raw, ttlMs) {
    var rec;
    try { rec = JSON.parse(raw); } catch (e) { return Promise.resolve(null); }
    if (!rec || rec.v !== 1 || !rec.iv || !rec.ct) return Promise.resolve(null);
    if (ttlMs && (!rec.savedAt || Date.now() - rec.savedAt > ttlMs)) return Promise.resolve(null);
    return draftKey().then(function (key) {
      if (!key) return null;
      return crypto.subtle
        .decrypt({ name: "AES-GCM", iv: unb64(rec.iv) }, key, unb64(rec.ct))
        .then(function (buf) { return JSON.parse(new TextDecoder().decode(buf)); })
        .catch(function () { return null; }); // key rotated or record tampered
    });
  }

  function decryptDraft(raw) { return decryptRecord(raw, DRAFT_TTL_MS); }

  // Decrypt every stored draft into the cache once, before the UI renders.
  // Anything expired, corrupt, or written under a key we no longer hold is
  // dropped from storage here rather than lingering as undecryptable noise.
  var draftsReady = (function () {
    var pending = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(DRAFT_PREFIX) === 0) pending.push(k);
      }
    } catch (e) {}
    return Promise.all(pending.map(function (k) {
      var id = k.slice(DRAFT_PREFIX.length);
      var raw = localStorage.getItem(k);
      return decryptDraft(raw).then(function (obj) {
        if (obj) draftCache[id] = obj;
        else { try { localStorage.removeItem(k); } catch (e) {} }
      });
    })).then(function () { return true; }).catch(function () { return true; });
  })();

  // Remove every tool's saved draft. Called on logout so pre-scrub clinician
  // free-text (possible PHI) never outlives the session on a shared machine.
  function clearAllDrafts() {
    draftCache = {};
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(DRAFT_PREFIX) === 0) keys.push(k);
      }
      keys.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) {}
  }

  function logout() {
    clearAllDrafts();
    // Anything still buffered belongs to the technician who is leaving. These
    // flush under whatever token is present when they next go out, so on a
    // shared clinic laptop -- which is the normal case here, not an edge one --
    // surviving an explicit logout means one person's events land against the
    // next person's login code. Unsent is the right outcome; misattributed is
    // not. A token that merely expires still keeps its buffer, because that is
    // the same technician coming back.
    try { localStorage.removeItem(AUDIT_BUFFER_KEY); } catch (e) {}
    try { localStorage.removeItem(CORRECTION_BUFFER_KEY); } catch (e) {}
    setToken("");
  }

  // Decode the token payload (role + allowed tools). The server re-checks scope
  // on every call; this only drives the UI (which button to show per tool).
  function tokenPayload() {
    var tok = getToken();
    if (!tok) return null;
    try {
      return JSON.parse(atob(tok.split(".")[0].replace(/-/g, "+").replace(/_/g, "/")));
    } catch (e) { return null; }
  }
  // Drives whether a raw error message is shown on screen. The token is signed
  // and the server re-checks every call, so a forged "admin" payload reveals
  // engineering detail to whoever forged it and nothing more.
  function isAdmin() {
    var p = tokenPayload();
    if (!p || (p.exp && p.exp * 1000 < Date.now())) return false;
    return p.role === "admin";
  }
  function canUseTool(toolId) {
    var p = tokenPayload();
    if (!p || (p.exp && p.exp * 1000 < Date.now())) return false;
    if (isAdmin()) return true;
    return Array.isArray(p.tools) && p.tools.indexOf(toolId) !== -1;
  }

  function subscribe(cb) {
    var handler = function () { cb(isLoggedIn()); };
    window.addEventListener(EVT, handler);
    window.addEventListener("storage", function (e) {
      if (!e || e.key === null || e.key === TOKEN_KEY) handler();
    });
    return function () { window.removeEventListener(EVT, handler); };
  }

  // POST the password to the worker; on success store the returned session token.
  function login(password, turnstileToken) {
    return fetchWithTimeout(apiUrl("/api/login"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: password, turnstileToken: turnstileToken || "" }),
    }, LOGIN_TIMEOUT_MS, "Login timed out: please retry.").then(function (res) {
      // Read as text first: if a Cloudflare edge challenge intercepts the request it
      // returns HTML, not JSON. Surface a clear message instead of a raw JSON-parse error.
      return res.text().then(function (raw) {
        var data;
        try { data = JSON.parse(raw); }
        catch (e) {
          throw userError("Login service unreachable: a security check blocked the request.\nRetry. If it repeats, contact the administrator.");
        }
        if (!res.ok || !data.token) {
          throw userError(data && data.error ? data.error : "Login failed.");
        }
        setToken(data.token);
        syncNonPii();
        return data;
      });
    });
  }

  /* ─────────────────────── Login modal ─────────────────────── */

  function openLogin() {
    if (document.getElementById("notes-login-backdrop")) return;
    var wrap = document.createElement("div");
    wrap.id = "notes-login-backdrop";
    wrap.setAttribute("style",
      "position:fixed;inset:0;background:rgba(20,28,14,.55);display:flex;align-items:center;" +
      "justify-content:center;z-index:9999;padding:20px;");
    wrap.innerHTML =
      '<div role="dialog" aria-modal="true" aria-labelledby="notes-login-title" ' +
      'style="position:relative;background:#fff;border-radius:14px;max-width:380px;width:100%;' +
      'padding:26px 24px;box-shadow:0 24px 60px rgba(20,28,14,.32);font-family:inherit;">' +
      '<button id="notes-login-x" aria-label="Close" style="position:absolute;top:10px;right:12px;' +
      'border:none;background:none;font-size:22px;line-height:1;color:#7a8a68;cursor:pointer;">&times;</button>' +
      '<h2 id="notes-login-title" style="font-size:18px;font-weight:700;color:#2d3a1f;margin:0 0 6px;">Log in</h2>' +
      '<p style="font-size:13px;color:#5a6b4a;margin:0 0 14px;line-height:1.5;">' +
      'Password enables <strong>Generate Note</strong>.<br>' +
      'Generate Prompt works without login.</p>' +
      '<form id="notes-login-form">' +
      '<input id="notes-login-pw" type="password" autocomplete="current-password" placeholder="Password" ' +
      'style="width:100%;padding:11px 12px;border:1.5px solid #c0d4a8;border-radius:8px;font-size:14px;box-sizing:border-box;" />' +
      '<div id="notes-login-err" style="display:none;color:#c0392b;font-size:13px;margin-top:8px;white-space:pre-line;"></div>' +
      '<div id="notes-login-turnstile" style="margin-top:12px;"></div>' +
      '<button id="notes-login-submit" type="submit" ' +
      'style="margin-top:14px;width:100%;padding:12px;border:none;border-radius:8px;background:#374528;color:#fff;' +
      'font-size:15px;font-weight:600;cursor:pointer;">Log in</button>' +
      '</form></div>';
    document.body.appendChild(wrap);

    var close = function () { wrap.remove(); };
    wrap.addEventListener("click", function (e) { if (e.target === wrap) close(); });
    document.getElementById("notes-login-x").addEventListener("click", close);
    var escHandler = function (e) { if (e.key === "Escape") { close(); document.removeEventListener("keydown", escHandler); } };
    document.addEventListener("keydown", escHandler);

    var pw = document.getElementById("notes-login-pw");
    var err = document.getElementById("notes-login-err");
    var submit = document.getElementById("notes-login-submit");
    pw.focus();

    // Cloudflare Turnstile bot check - active only when a site key is configured.
    // The script (challenges.cloudflare.com/turnstile/v0/api.js) loads async, so poll
    // briefly for window.turnstile before rendering into the modal container.
    var tsToken = "";
    var tsWidgetId = null;
    if (TURNSTILE_SITEKEY) {
      submit.disabled = true; // require a verification token before enabling submit
      (function renderTs(tries) {
        if (!window.turnstile || !window.turnstile.render) {
          if (tries > 0) { setTimeout(function () { renderTs(tries - 1); }, 200); return; }
          // Out of retries. Saying nothing here leaves a permanently dead Log in
          // button and no reason for it, which reads as "the tool is broken and
          // I have done something wrong". Name what failed and what to try.
          err.textContent = "Verification check did not load.\nReload the page.\n"
            + "If it repeats, report it from the assistant.";
          err.style.display = "block";
          return;
        }
        try {
          tsWidgetId = window.turnstile.render("#notes-login-turnstile", {
            sitekey: TURNSTILE_SITEKEY,
            callback: function (t) { tsToken = t; submit.disabled = false; },
            "expired-callback": function () { tsToken = ""; submit.disabled = true; },
            "error-callback": function () { tsToken = ""; submit.disabled = true; },
          });
        } catch (e) {}
      })(25);
    }

    document.getElementById("notes-login-form").addEventListener("submit", function (e) {
      e.preventDefault();
      err.style.display = "none";
      if (TURNSTILE_SITEKEY && !tsToken) {
        err.textContent = "Please complete the verification check.";
        err.style.display = "block";
        return;
      }
      submit.disabled = true; submit.textContent = "Logging in…";
      login(pw.value, tsToken).then(function () {
        close();
      }).catch(function (ex) {
        var msg = ex.message || "Login failed.";
        err.textContent = msg;
        err.style.display = "block";
        submit.disabled = false; submit.textContent = "Log in";
        // Email the admin about non-credential login failures (service/config/challenge
        // errors) so breakage is noticed even if no one reports it. Routine wrong-password
        // attempts are skipped. Best-effort and tokenless (the user isn't logged in yet);
        // bounded server-side by dedupe + an hourly budget.
        if (!/incorrect password/i.test(msg)) {
          fetch(apiUrl("/api/error-report"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tool: "login", message: msg, timestamp: new Date().toISOString() }),
          }).catch(function () {});
        }
        // Turnstile tokens are single-use; reset so the clinician can retry.
        if (TURNSTILE_SITEKEY && window.turnstile && tsWidgetId !== null) {
          try { window.turnstile.reset(tsWidgetId); } catch (e) {}
          tsToken = ""; submit.disabled = true;
        }
        pw.select();
      });
    });
  }

  /* ─────────────── Authenticated note generation ─────────────── */

  // Calls the server with the session token; the server uses its own API key.
  // No provider/API key leaves the browser. The caller is responsible for
  // scrubbing names out of `userPrompt` first (see notes-scrub.js / NotesScrub):
  // the de-identified role tokens (CLIENT, CAREGIVER, …) are intentionally kept
  // in the returned draft so it stays retrievable, so we do NOT restore names.
  function generateNote(opts) {
    return llmCall({
      systemPrompt: opts.systemPrompt,
      userPrompt: opts.userPrompt,
      model: opts.model || "claude-haiku-4-5-20251001",
      maxTokens: opts.maxTokens || 3000,
      tool: opts.tool,
      output_config: outputConfigFor(opts.responseSchema),
    }).then(function (r) { return r.parsed; });
  }

  // Multi-turn variant for the revision flow: sends the whole conversation
  // ({system, messages}); the worker adds prompt-cache markers so replayed
  // history is served from Anthropic's 5-minute prefix cache instead of being
  // recomputed. Resolves {parsed, rawText, usage} - rawText must be appended to
  // the conversation verbatim so the next turn's cache prefix matches.
  /* A migrated tool sends systemSuffix instead of system: its prompt is fetched
     server-side and is not the browser's to supply. The two are mutually
     exclusive on purpose, and the Worker refuses a request carrying both, so a
     caller that half-migrates finds out immediately rather than silently getting
     the old path. */
  function systemFields(opts) {
    /* Three shapes, and the Worker refuses any request that mixes system with
       either of the others. promptKind names a prompt the store holds under a
       name other than the tool's own.

       IT MAY NOW CARRY A SUFFIX, and the distinction is what the call is for
       rather than how it is addressed. A triage kind writes no prose, so the
       per-note style block has nothing to act on and the Worker still refuses
       one. A DRAFTING kind writes the note, so it takes the block exactly as an
       unnamed drafting call does. sap asks for its prompt by name only because
       one store serves two Pages projects and the two clients have to be able
       to run side by side; that is a deploy-order fact and it should not cost
       the tool its style card. */
    if (typeof opts.promptKind === "string") {
      return typeof opts.systemSuffix === "string" && opts.systemSuffix
        ? { prompt_kind: opts.promptKind, system_suffix: opts.systemSuffix }
        : { prompt_kind: opts.promptKind };
    }
    return typeof opts.systemSuffix === "string"
      ? { system_suffix: opts.systemSuffix }
      : { system: opts.system };
  }

  function generateConversation(opts) {
    return llmCall({
      ...systemFields(opts),
      messages: opts.messages,
      model: opts.model || "claude-haiku-4-5-20251001",
      maxTokens: opts.maxTokens || 3000,
      tool: opts.tool,
      // The owning clinician's stored judgement is composed in server-side ONLY
      // when the caller asks for it, which is his ruling: an opinion never fills
      // a silence in the input. Sent as a literal true or omitted entirely, so a
      // truthy value cannot open the gate by accident. Every existing call path
      // leaves it undefined and behaves exactly as it did before.
      want_opinions: opts.wantOpinions === true ? true : null,
      output_config: outputConfigFor(opts.responseSchema),
    }, opts.expectKeys);
  }

  /* Prose, not a note. Used by "What would you do here?", which asks for advice
     to read rather than a note to serialize.
   *
   * It cannot go through llmCall, and finding out why is the reason this exists:
   * llmCall parses every response as the note JSON, and a parse failure is
   * "resamplable", so a prose answer would be requested twice and then thrown
   * away as malformed. Advice is the one call whose correct output is not JSON,
   * so it needs a path that never tries. */
  function generateProse(opts) {
    return llmPost({
      ...systemFields(opts),
      messages: opts.messages,
      model: opts.model || "claude-haiku-4-5-20251001",
      maxTokens: opts.maxTokens || 1200,
      tool: opts.tool,
      want_opinions: opts.wantOpinions === true ? true : null,
    }).then(function (res) {
      if (res.status === 401) { setToken(""); throw userError("Session expired.\nLog in again."); }
      return res.json().then(function (data) {
        if (!res.ok) {
          throw internalError(
            "API error " + res.status + ": " + (data && data.error ? data.error : res.statusText),
            { stage: "http", status: res.status }
          );
        }
        return {
          text: (data.content || []).map(function (b) { return b.text || ""; }).join("").trim(),
          usage: data.usage || null,
          stopReason: data.stop_reason || null,
        };
      });
    });
  }


  /* ── The expert pass, called from a note page ──────────────────────────
   *
   * The admin bench was the only caller until now. This is the second one, and
   * it is a DIFFERENT caller in one way that matters, so it gets its own
   * function rather than a shared one with a flag.
   *
   * WHAT THE BENCH DOES: it takes raw pasted text, scrubs it here with
   * scrubForAgent(), and restores the clinician's real words into the findings
   * before drawing them, because the bench shows the intake back as it was
   * typed.
   *
   * WHAT A NOTE PAGE DOES: it has already scrubbed. NotesScrub.review() ran
   * before the drafting call and replaced every name with a role token, and
   * that token is what the clinician WANTS left in - it goes into the note they
   * paste into their EHR. So this caller sends the same scrubbed text the
   * drafting model got, and restores nothing. The expert quotes "Client hit the
   * table" because the note says "Client hit the table", and the two agree.
   *
   * Either way the intake is de-identified before it leaves the device, which
   * is the promise the route's own comment makes.
   *
   * It never throws a note away. Every failure resolves to null: the expert is
   * a second opinion beside the draft, and a second opinion that fails is worth
   * exactly one missing panel, never a lost note. The caller decides what to
   * say about a null.
   */
  function expertPass(opts) {
    var o = opts || {};
    var tok = getToken();
    if (!tok) return Promise.resolve(null);
    return fetchWithTimeout(apiUrl("/api/expert-pass"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + tok,
      },
      body: JSON.stringify({
        tool: o.tool,
        intake: outbound(o.intake),
        sections: Array.isArray(o.sections) ? o.sections : [],
      }),
    }, EXPERT_TIMEOUT_MS, "The expert pass timed out.")
      .then(function (res) {
        if (!res.ok) return null;
        return res.json().then(function (d) {
          // Shape-checked rather than trusted. A 200 carrying something else is
          // indistinguishable from a pass that found nothing, and the panel
          // must not draw an empty verdict over a broken call.
          if (!d || !Array.isArray(d.hints)) return null;
          return {
            terms: Array.isArray(d.terms) ? d.terms : [],
            register: Array.isArray(d.register) ? d.register : [],
            hints: d.hints,
            hintsDropped: d.hintsDropped || 0,
            usage: d.usage || null,
            model: d.model || "",
          };
        }).catch(function () { return null; });
      })
      .catch(function () { return null; });
  }

  /* ── The corrections pass, called from a note page ─────────────────────
   *
   * Sends the DRAFT rather than the intake, and it is the one call from this
   * file whose answer changes what the note says. It still resolves null on
   * every failure, for the same reason the expert pass does: a technician with
   * eight notes left must never lose one because a second opinion timed out.
   * What a null costs here is a note that reads exactly as the drafting model
   * wrote it, which is what shipped before this existed.
   *
   * The draft is sent as it stands, already scrubbed - NotesScrub.review() ran
   * before the drafting call, so the role tokens in the draft are the ones the
   * clinician wants in their EHR, and nothing is restored on the way back.
   */
  function correctionsPass(opts) {
    var o = opts || {};
    var tok = getToken();
    if (!tok) return Promise.resolve(null);
    return fetchWithTimeout(apiUrl("/api/corrections-pass"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + tok,
      },
      body: JSON.stringify({
        tool: o.tool,
        intake: outbound(o.intake),
        draft: outbound(Array.isArray(o.draft) ? o.draft : []),
        /* Both optional and both new on 2026-09-20. `asks` is the technician's
           queue, spent in one turn for the whole note. `heldOut` is the wording
           they already took out, so the pass is told not to bring it back.
           A first pass sends neither and reads exactly as it did. */
        asks: outbound(Array.isArray(o.asks) ? o.asks : []),
        heldOut: outbound(Array.isArray(o.heldOut) ? o.heldOut : []),
      }),
    }, EXPERT_TIMEOUT_MS, "The corrections pass timed out.")
      .then(function (res) {
        if (!res.ok) return null;
        return res.json().then(function (d) {
          // Shape-checked rather than trusted, exactly as on the pass. A 200
          // carrying something else must not read as "it changed nothing",
          // because "it changed nothing" is a normal and common answer here.
          if (!d || !Array.isArray(d.corrections)) return null;
          return {
            corrections: d.corrections.filter(function (c) {
              return c && typeof c.section === "string" && typeof c.text === "string" && c.text;
            }),
            dropped: d.dropped || 0,
            usage: d.usage || null,
            model: d.model || "",
          };
        }).catch(function () { return null; });
      })
      .catch(function () { return null; });
  }

  // Constrains the model's answer to the tool's JSON Schema, so the note is
  // serialized by the API instead of being hand-typed as prose - which is what
  // makes the two escaping slips below impossible rather than recoverable.
  // Absent when a tool declares no schema, so tools can adopt this one at a
  // time and an un-migrated one keeps today's behaviour.
  function outputConfigFor(schema) {
    if (!schema) return null;
    return { format: { type: "json_schema", schema: schema } };
  }

  function llmPost(body) {
    // Drop null/undefined fields so an un-migrated tool sends no output_config
    // key at all, rather than an explicit null the worker has to special-case.
    var payload = {};
    Object.keys(body).forEach(function (k) {
      if (body[k] !== null && body[k] !== undefined) payload[k] = body[k];
    });
    return fetchWithTimeout(apiUrl("/api/llm-call"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + getToken(),
      },
      body: JSON.stringify(Object.assign({}, payload,
        payload.messages ? { messages: outbound(payload.messages) } : {},
        typeof payload.userPrompt === "string" ? { userPrompt: outbound(payload.userPrompt) } : {})),
    }, GEN_TIMEOUT_MS, "Note generation timed out. Please retry.");
  }

  // The model hand-serializes the whole draft as JSON, so one missed escape
  // anywhere in a ~1000-token object used to throw away the clinician's entire
  // note. repairModelJson (below) recovers the losslessly-fixable slips; this
  // covers the rest with a single resample. Resampling is the only safe answer
  // to an unescaped interior quote - a tacting SAP quotes its demands verbatim
  // ("What is it?"), and repairing that would mean guessing where the string was
  // meant to end, silently dropping clinical text. Sampling variance is what
  // makes the second call likely to land; the request is byte-identical, so it
  // reuses the same server-side prompt-cache prefix.
  // `expectKeys` are the top-level keys the tool's prompt contracts for. Parsing
  // proves the bytes are JSON, not that they are the note: the brace slice is a
  // greedy first-{ to last-}, so a stray brace in model prose can yield a
  // fragment that parses perfectly and carries none of the note. normalizeOutput
  // is deliberately tolerant of missing keys, so such a fragment used to render
  // as a note with silently blank sections. Checking shape here is what makes it
  // safe to be more forgiving about syntax above.
  function llmCall(body, expectKeys) {
    var attempt = function () {
      return llmPost(body).then(parseNoteResponse).then(function (r) {
        var missing = missingKeys(r.parsed, expectKeys);
        if (!missing.length) return r;
        // Key names are schema, not note content - safe to name in a ticket.
        throw internalError("Model response is missing required sections.", {
          stage: "shape",
          stopReason: r.stopReason,
          missingKeys: missing.join(","),
        });
      });
    };
    return attempt().catch(function (e) {
      if (!isResamplable(e)) throw e;
      return attempt().catch(function (e2) {
        if (e2 && e2.diagnostics) e2.diagnostics.retried = true;
        throw e2;
      });
    });
  }

  // Presence, not substance. A key present but thin is a clinical judgement the
  // hints system already covers; a key absent means the object is not the note
  // the prompt asked for. Callers that pass no key list opt out entirely.
  function missingKeys(parsed, expectKeys) {
    if (!expectKeys || !expectKeys.length) return [];
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return expectKeys.slice();
    return expectKeys.filter(function (k) {
      return !Object.prototype.hasOwnProperty.call(parsed, k);
    });
  }

  // Only a defect in what the model produced earns a second call. A max_tokens
  // truncation is not a slip - the resample hits the same cap, and it is the one
  // case that can present as either bad syntax or missing keys, so both stages
  // check it. HTTP/auth/timeout failures are the caller's or the network's
  // business, not the sampler's.
  function isResamplable(e) {
    var d = e && !e.userFacing && e.diagnostics;
    if (!d || d.stopReason === "max_tokens") return false;
    return d.stage === "parse" || d.stage === "shape";
  }

  // A control character is never legal inside a JSON string literal, so finding
  // one there is unambiguous: the model wrote the character where it owed the
  // escape. Rewriting it is lossless and - because the scan tracks string state
  // the same way a parser does - cannot alter text that already parses. Runs
  // only after a straight parse has failed.
  var CONTROL_ESCAPE = { "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t" };

  function repairModelJson(text) {
    var out = "", inStr = false, esc = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (!inStr) { out += ch; if (ch === '"') inStr = true; continue; }
      if (esc)         { out += ch; esc = false; continue; }
      if (ch === "\\") { out += ch; esc = true; continue; }
      if (ch === '"')  { out += ch; inStr = false; continue; }
      var code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += CONTROL_ESCAPE[ch] || ("\\u" + ("000" + code.toString(16)).slice(-4));
        continue;
      }
      out += ch;
    }
    return out;
  }

  function tryParse(s) {
    try { return { ok: true, value: JSON.parse(s) }; }
    catch (err) { return { ok: false, error: (err && err.message) || "unknown" }; }
  }

  function parseNoteResponse(res) {
    if (res.status === 401) { setToken(""); throw userError("Session expired - please log in again."); }
    if (res.status === 403) {
      return res.json().then(function (data) {
        throw userError((data && data.error) || "Your access doesn't include this tool.");
      });
    }
    return res.json().then(function (data) {
      if (!res.ok) {
        throw internalError(
          "API error " + res.status + ": " + (data && data.error ? data.error : res.statusText),
          { stage: "http", status: res.status }
        );
      }
      var raw = (data.content || []).map(function (b) { return b.text || ""; }).join("");
      // Structural only, never note content. This is enough to tell the two
      // failure modes apart: a response truncated at the token cap
      // (stopReason=max_tokens, sliceChars near the limit) versus one the model
      // simply malformed, where parseError names the offending position.
      var diag = {
        stage: "parse",
        model: data.model || null,
        stopReason: data.stop_reason || null,
        rawChars: raw.length,
        outputTokens: (data.usage && data.usage.output_tokens) || null,
      };
      // Greedy first-{ to last-} slice: tolerant of a stray preamble, but it also
      // means a brace anywhere in the model's prose can start the slice off the
      // JSON entirely. Recorded so a bad slice is distinguishable from bad JSON.
      var match = raw.match(/\{[\s\S]*\}/);
      if (!match) {
        diag.braceMatch = false;
        throw internalError("No JSON object found in the model response.", diag);
      }
      diag.sliceChars = match[0].length;
      var attempt = tryParse(match[0]);
      if (!attempt.ok) {
        var repaired = tryParse(repairModelJson(match[0]));
        // Recorded either way: a draft that only survived repair is still a
        // model that is mis-serializing, and worth seeing in the ticket stream.
        if (repaired.ok) { diag.repaired = true; attempt = repaired; }
      }
      // stopReason rides along so the shape check downstream can tell a model
      // that dropped sections from one that was cut off at the cap.
      if (attempt.ok) {
        return {
          parsed: attempt.value,
          rawText: raw,
          usage: data.usage || null,
          stopReason: data.stop_reason || null,
        };
      }
      // The first parse's position is the informative one - the repaired text is
      // not what the model actually emitted.
      diag.parseError = attempt.error;
      throw internalError(
        data.stop_reason === "max_tokens"
          ? "Model output hit the token cap mid-JSON - raise maxTokens for this tool."
          : "Model returned malformed JSON.",
        diag
      );
    });
  }

  /* ───────────────────────── Scrub ───────────────────────── */

  /* Words that are Title-Case but are not person names.
   *
   * This comment used to say over-scrubbing was safe because it round-trips back
   * identically. That held on the expert path and was false on the drafting path,
   * which never restored, and the gap is what put "Client 25" where a clinician
   * had written "Red". It is true again now: a word with no person-evidence
   * leaves as an opaque token and NotesScrub.restoreOutput() puts it back. So
   * this list is an optimisation for the model's context, not the thing standing
   * between a colour and a signed note.
   *
   * Excludes the common offenders: roles, place-of-service, days, months, and
   * frequent sentence-initial words.
   */
  var STOPWORDS = {};
  ("Monday Tuesday Wednesday Thursday Friday Saturday Sunday " +
   "January February March April May June July August September October November December " +
   "Home School Clinic Community Telehealth Center Office Daycare " +
   "BCBA BCaBA RBT BT ABA EHR PHI AI Client Caregiver Parent Technician Teacher Staff Specialist Mom Dad Mother Father " +
   "He She They The This That These Those There Their When While After Before During With Without And But For " +
   "No Yes None Note Session Today Tomorrow Yesterday Goal Target Program Behavior Antecedent Response " +
   "I We You It If As At In On Of To Per " +
   "Mr Mrs Ms Dr " +
   // Common capitalized sentence-initial words & high-frequency clinical verbs that
   // are NOT names. Filtering these keeps a leading word from riding along with a
   // real name ("Then Jacob" -> "Jacob", "Saw MacArthur" -> "MacArthur").
   "Then Also Additionally However Therefore Overall Throughout Initially Later Afterward Subsequently " +
   "Once Upon Each Both Either Neither Some Most Many Several Few Another Other Next First Second Third Final " +
   "Met Saw Worked Used Ran Reviewed Completed Started Continued Did Was Were Been Had Has Have Got Went Came " +
   "Took Gave Said Asked Began Run Tried Made Put Kept Held Played Ate Drank Slept Arrived Left Returned Spoke " +
   "Talked Walked Sat Stood Helped Modeled Practiced Provided Observed Noted Demonstrated Engaged Discussed " +
   "Reported Initiated Prompted Redirected Reinforced Transitioned Followed Implemented Conducted Administered " +
   "Will Would Could Should May Might Must Can Do Does Done Get Go Come Make Take See " +
   // Pronouns that capitalise at sentence start
   "His Her Him Hers Them Their " +
   // Greetings / common sentence-starters
   "Hi Hello Hey " +
   // Common verbs / imperatives that capitalise at sentence start
   "Call Called Ask Asked Tell Told Send Sent " +
   // Number words and quantifiers
   "One Two Three Four Five Six Seven Eight Nine Ten " +
   // Role tokens (added as roles, should never be re-detected as names)
   "Sibling Peer")
    .split(/\s+/).forEach(function (w) { if (w) STOPWORDS[w.toLowerCase()] = true; });

  /* Stopwords merged from /api/scrub-config at load, kept apart from the
     built-in ones above because a role cue beats them (detectNames) and does
     not beat a built-in one. */
  var LEARNED_STOPWORDS = {};

  /* PROGRAM, GOAL AND BEHAVIOUR WORDS, which are Title Case in a program title
   * and are not names. Approved 2026-10-02, from a production Supervision note
   * whose goal names reached the model as a row of [[Tn]] tokens: "Personal
   * Information", "Safety Questions" and "Task Refusal" each had every word
   * flagged, the review dialog that once let someone wave them off went on
   * 2026-08-24, and the case blind replace took the lowercase uses as well.
   *
   * KEPT APART FROM STOPWORDS, because a stopword is dropped wherever it stands
   * and these are not. A word here is set aside only when nothing that could be
   * a name stands next to it. "Sarah Matching" or "Kowalski Safety" is a first
   * and last name pair as far as the scrubber can tell, so the whole pair is
   * still masked (see nameLikeNeighbour). And the first-names dictionary pass
   * never reads this list, so a word the dictionary knows is caught whatever is
   * written here; program-words-not-names.spec.js also holds every word below
   * outside that dictionary.
   *
   * CURATED FROM THE TOOLS' OWN VOCABULARY (the intake examples, the drafting
   * prompts, the PHI census corpus and the specs), short on purpose. A word
   * belongs here only if it is common in an ABA program, goal or behaviour
   * title, is not a given name, and is not a surname or a place someone could
   * be from. Delay (a surname), Mand (a surname) and Reading (a town) were left
   * off for that reason. Tact and Echoic were left off as well: the token round
   * trip specs use them as their standing example of a word that leaves as
   * [[Tn]] and comes back, and nothing in the bad note needed them. A real name
   * that reaches the model is the worst outcome this list can have, so when in
   * doubt a word stays off it and is masked as before. */
  var PROGRAM_WORDS = {};
  ("Personal Information Safety Questions Responding Task Refusal Aggression " +
   "Manding Mands Tacting Imitation Matching Listener Receptive Expressive " +
   "Identification Labeling Sorting Counting Toileting Feeding Dressing " +
   "Tolerating Tolerance Requesting Breaks Delays Demands Waiting Sharing " +
   "Following Directions Instructions Transition Transitions Greetings " +
   "Communication Functional Compliance Attention Conversation Social Skills Play " +
   "Elopement Tantrum Tantrums Noncompliance Hitting Biting Kicking Screaming " +
   "Crying Throwing Flopping Pinching Scratching Injury " +
   // Added 2026-10-03 from a production parent note: "Implement Toilet
   // Training Plan" and "Functional One-Step Instructions" went out as rows
   // of [[Tn]] tokens. Same test as the words above: common in a program
   // title, not a given name, not a surname, not a place.
   "Complete Implement Toilet Training One-Step Two-Step Step Steps " +
   "Prompt Prompts Sit Interval Production Bathroom Use Timer Resp Responses " +
   // Added 2026-10-03 from the parent note test cases, run through the page:
   // a behaviour row ("Climbing (Bx Reduction)") and the goal titles a parent
   // intake writes ("Present Token Board Before Demand", "Use First-Then
   // Language", "Follow Visual Schedule", "Transitions Between Activities")
   // still left as tokens. Same test as above.
   "Bx Reduction Climbing Stand Add Deliver Present Demand Token Board " +
   "First-Then Language Follow Visual Schedule Picture Point Between Activities " +
   // Added 2026-10-04 from the PHI census (Kaleb picked this slice on his
   // Masking Quality review): colour words in a target or a material ("the Red
   // card", "Blue blocks") were the largest class of words masked by mistake.
   // Same test as above, so the colours that are also surnames or places stay
   // masked: Brown, White, Black, Green, Gray, Tan, Orange. Pink, Teal and
   // Lavender stay off as doubtful. Crystal, Amber, Jade and Ruby are first
   // names, and the first-names list keeps masking them on its own.
   "Yellow Blue Red Purple Turquoise Beige Maroon Navy " +
   // Added 2026-10-04 from Kaleb's Assessment note: the reduction target
   // "Hugging/Jumping on People" left as three tokens, and the draft wrote
   // "jumping on People" with Hugging gone. The behaviour-target words a note
   // names the same way, same test as above.
   "Hugging Jumping People Running Spitting Licking Mouthing Grabbing Pushing " +
   "Pulling Yelling Whining Disrobing Stereotypy Self-Injury Property Destruction")
    .split(/\s+/).forEach(function (w) { if (w) PROGRAM_WORDS[w.toLowerCase()] = true; });

  /* GOAL AND SECTION HEADERS AFTER A ROLE WORD. "Client Goals:" and "Parent
   * Goals:" head a list in an intake; they are not "client Jacob". Before this,
   * the role-label cue below read "Goals" as the client's name, minted
   * [CLIENT] for it, and "Parent Goals:" reached the model as "Parent
   * [CLIENT]:" - so the note came back saying "BCBA met with Parent Goals".
   * Approved 2026-10-03 with the parent note plan. Narrow on purpose: only
   * these header nouns skip the role cue; every other word after a role word
   * is still treated as a possible name. A header that is not already a
   * stopword (Goal, Target and Program are) also joins the program words, so
   * the pair pass sets it aside unless a name-like word stands beside it. */
  var HEADER_WORDS = {};
  ("Goal Goals Program Programs Target Targets Skill Skills Plan Plans Objective Objectives Behaviors")
    .split(/\s+/).forEach(function (w) {
      if (!w) return;
      var wl = w.toLowerCase();
      HEADER_WORDS[wl] = true;
      if (!STOPWORDS[wl]) PROGRAM_WORDS[wl] = true;
    });

  /* THE ENGLISH WORD LIST, for the lowercase-name pass in detectNames. Loaded
   * as its own script (assets/english-words.js, SCOWL size 50) before this
   * file, and read once into a lookup the first time a note is scanned. Null
   * when the page did not load it, which turns the lowercase pass off. */
  var ENGLISH = null;
  function englishWords() {
    if (ENGLISH) return ENGLISH;
    var raw = typeof window !== "undefined" ? window.NotesEnglishWords : null;
    if (typeof raw !== "string" || !raw) return null;
    ENGLISH = {};
    raw.split("\n").forEach(function (w) { if (w) ENGLISH[w] = true; });
    return ENGLISH;
  }

  /* The tool's own words that SCOWL lacks: ABA terms, assessment names and
   * everyday tech words, lowercase as a note types them. Kept short; a word
   * missing here costs one "not a name" tap, a name added here leaks. Each is
   * checked against FIRST_NAMES by lowercase-names.spec.js. */
  var LOWER_OK = {};
  ("manding manded mands tacting tacted tacts echoic echoics intraverbal intraverbals " +
   "reinforcer reinforcers toileting stimming stims eloped eloping elopes tantruming gestural " +
   "reauthorization reauthorizations reauthorisation reauthorisations " +
   "vbmapp ablls afls bcba bcbas bcaba rbts " +
   "app apps ipad ipads iphone youtube email emails emailed texted texting online " +
   "website websites wifi playdough legos")
    .split(/\s+/).forEach(function (w) { if (w) LOWER_OK[w] = true; });

  // Common US first names (lowercase). Any word in the note matching one of these
  // is flagged as a name candidate regardless of capitalisation, giving the clinician
  // a chance to certify it as non-PII or assign a role token. Sourced from SSA
  // most-popular baby names; intentionally excludes words that are also common English
  // nouns/verbs (e.g. "grace", "may" are intentionally included as they are more
  // often names in ABA clinical context than regular words).
  var FIRST_NAMES = {};
  ("james john robert michael william david richard joseph thomas charles " +
   "christopher daniel matthew anthony mark donald steven paul andrew joshua " +
   "kenneth kevin brian george timothy ronald edward jason jeffrey ryan jacob " +
   "gary nicholas eric jonathan stephen larry justin scott brandon benjamin " +
   "samuel raymond gregory frank alexander patrick jack dennis jerry tyler " +
   "aaron adam nathan henry zachary douglas peter kyle noah ethan jeremy " +
   "christian walter keith austin roger terry sean gerald carl harold dylan " +
   "arthur lawrence jordan jesse bryan billy joe bruce gabriel logan albert " +
   "willie alan wayne elijah roy eugene randy louis russell bobby philip " +
   "johnny vincent liam mason caleb hunter evan carter eli luke landon owen " +
   "oliver cole max aiden gavin cameron jayden ian brody blake nolan xavier " +
   "chase sebastian tristan marcus travis cody garrett derek ricky nelson " +
   "darius devonte jamal jaylen malik rashard tariq tyrone zion denzel " +
   "marquis dante terrence lamar quinton deon demarcus jeremiah isaiah " +
   "jose juan carlos miguel jorge alejandro diego pablo sergio andres " +
   "manuel mario victor roberto enrique rafael raphael raphy omar ivan felix julian abel " +
   "arturo hugo oscar pedro raul ernesto javier francisco alfonso hector " +
   "armando antonio emilio rodrigo alberto mauricio leandro tomas " +
   "wei ming jin yang kenji hiroshi yuki jun chen lei tao kai " +
   "mary patricia jennifer linda barbara elizabeth susan jessica sarah karen " +
   "lisa nancy betty margaret sandra ashley kimberly emily donna michelle " +
   "carol amanda melissa deborah stephanie rebecca sharon laura cynthia " +
   "kathleen amy angela shirley anna brenda pamela emma nicole helen samantha " +
   "katherine christine debra rachel carolyn janet catherine maria heather " +
   "diane julie joyce victoria kelly christina lauren joan evelyn olivia " +
   "judith megan cheryl martha andrea frances hannah teresa jacqueline gloria " +
   "kathryn sara janice jean alice madison doris abigail julia grace amber " +
   "denise beverly danielle marilyn brittany diana natalie sophia rose " +
   "isabella alexis tiffany kayla charlotte alyssa taylor brooke crystal " +
   "destiny jasmine sierra autumn brianna savannah skylar sydney kaylee " +
   "avery aaliyah alexa ava chloe claire ella gianna hailey haley lily " +
   "mia naomi paige piper ruby stella zoe layla maya ariana kylie mackenzie " +
   "peyton kennedy leah vanessa mariah tonya robin connie misty angie holly " +
   "erica molly miranda penny vera agnes miriam yolanda wanda tanya candace " +
   "felicia tracey stacy wendy gina sylvia lori tara april georgia dawn " +
   "eleanor edna tina kristen monique nakia raven tanisha tiara imani " +
   "keisha latoya ebony latasha shanice camille rosalyn deja essence fatima " +
   "amara nadia sofia valentina camila lucia gabriela alejandra claudia " +
   "monica rosa elena isabel carmen fernanda catalina adriana natalia " +
   "daniela paola ana bianca carolina diana esperanza eva graciela " +
   "guadalupe ingrid iris liliana lorena luisa marisol marta norma pilar " +
   "raquel rocio rosario silvana verónica xochitl yasmin " +
   "abby brianna breanna caitlin caroline cassandra cassidy cecilia celeste " +
   "cheyenne courtney dakota darlene dawn deanna destiny devon diamond " +
   "dolores dominique dora elaine elisa eliza elsie erin estelle esther " +
   "eve faith flora florence gail genevieve gertrude ginger gladys glenda " +
   "greta harriet ilene irene jade jada jenna jenny jewel jillian jolene " +
   "josephine joy judy june justine kate katie kaylee kelsey kendra kim " +
   "kira kirsten lacey leila lenora leona lillian lindsay lynne macy " +
   "madeline madelyn maggie mandy maxine melanie mindy muriel myra nadine " +
   "nellie nora norah paulette phyllis polly priscilla renee rhonda rita " +
   "roberta rowena ruth sabrina sally selena selina sherry stacy stefanie " +
   "sue tamara tammie tammy theresa tori traci tricia valerie viola violet " +
   "virginia vivian whitney wilma zelda bethany concepcion consuela delia " +
   "dominga elba elvira flor hortensia lupe marina marisol nereida nilda " +
   "rafaela soledad xiomara yareli")
    .split(/\s+/).forEach(function (w) { if (w) FIRST_NAMES[w] = true; });

  /* ─────────────── Certified-non-PII store ─────────────── */

  // Certified-non-PII store. localStorage is the fast cache; /api/nonpii is the
  // source of truth, synced on every authenticated page load and on every save.
  // Each entry: { term: string (lowercase), certifiedAt: ISO string }.
  var NONPII_KEY = "noaba.nonpii.v2";

  /* THE v1 DEVICE LIST IS REMOVED ON LOAD, AND NEVER READ FIRST. Any login's
     "not a name" wrote a word to v1 for good, and from then on that word went
     to the model as written in every note on the device. The list is dropped
     whole rather than filtered, so nothing in it is ever read into the page.
     Sync refills v2 from the server list. */
  try { localStorage.removeItem("noaba.nonpii.v1"); } catch (e) {}

  function loadNonPii() {
    try { return JSON.parse(localStorage.getItem(NONPII_KEY)) || []; } catch (e) { return []; }
  }

  function _writeLocal(list) {
    try { localStorage.setItem(NONPII_KEY, JSON.stringify(list)); } catch (e) {}
  }

  // Pull from server and merge into localStorage (union by term).
  function syncNonPii() {
    var tok = getToken();
    if (!tok) return;
    fetch(apiUrl("/api/nonpii"), { headers: { "Authorization": "Bearer " + tok } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !Array.isArray(d.terms)) return;
        var local = loadNonPii();
        var seen = {};
        local.forEach(function (e) { seen[e.term] = true; });
        var merged = local.slice();
        d.terms.forEach(function (e) { if (!seen[e.term]) { merged.push(e); seen[e.term] = true; } });
        _writeLocal(merged);
      })
      .catch(function () {});
  }

  function saveNonPiiTerm(term) {
    var lc = (term || "").toLowerCase().trim();
    if (!lc) return;
    var list = loadNonPii();
    if (list.some(function (e) { return e.term === lc; })) return;
    var entry = { term: lc, certifiedAt: new Date().toISOString() };
    _writeLocal(list.concat([entry]));
    // Fire-and-forget to server; localStorage already updated so detection is instant.
    var tok = getToken();
    if (tok) {
      fetch(apiUrl("/api/nonpii"), {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + tok },
        body: JSON.stringify(entry),
      }).catch(function () {});
    }
  }

  function clearNonPii() {
    try { localStorage.removeItem(NONPII_KEY); } catch (e) {}
    var tok = getToken();
    if (tok) {
      fetch(apiUrl("/api/nonpii"), {
        method: "DELETE",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + tok },
        body: JSON.stringify({}),
      }).catch(function () {});
    }
  }

  /* ─────────────── Type-time screen list ───────────────
   *
   * The technician's own answer to a highlighted word, kept on this device and
   * keyed to the technician who gave it. A word cleared as "not a person" stops
   * being flagged; a word they confirm stays flagged.
   *
   * WHY THIS IS NOT THE nonPii STORE ABOVE. That one is a shared vocabulary: it
   * syncs to /api/nonpii so the whole clinic stops seeing the same programme
   * name flagged. This one is the opposite on purpose. A screening answer is
   * given at typing speed, about one word, by one person, and the word may well
   * BE a name that this technician decided not to protect. Sending that anywhere
   * would turn a local convenience into a disclosure, so nothing here is ever
   * transmitted and there is no endpoint to transmit it to.
   *
   * WHICH IS WHY IT IS ENCRYPTED AT REST, the same way a draft is, under the
   * same non-extractable AES-GCM key out of IndexedDB. Not the same STORE:
   * decryptDraft drops a record after twelve hours and logout wipes every
   * notes_draft_ key, both right for a note and both wrong for a list that holds
   * no note text and exists to save a technician re-answering every morning.
   *
   * The owner is inside the ciphertext as well as in the key name, so renaming a
   * localStorage key cannot hand one technician another technician's answers.
   *
   * EXPIRY IS IN NOTES, NOT HOURS. An entry unseen for SCREEN_TTL_NOTES notes is
   * dropped, so a word screened once during one placement does not sit in the
   * list for a year waiting to suppress a real name.
   */
  var SCREEN_PREFIX = "noaba_screen_";
  var SCREEN_MAX = 200;        // a convenience list, not a dictionary
  var SCREEN_TTL_NOTES = 25;   // an entry unseen for this many notes is dropped

  /* { owner, notes, terms: [{ t, seen }] } for the CURRENT owner, or null when
     nobody is signed in. Reads are synchronous against this because detectNames
     is synchronous and runs on a keystroke. Before the decrypt lands the cache
     is empty, so the list suppresses nothing and every word is still flagged,
     which is the direction this has to fail in. */
  var screenCache = null;

  function screenOwner() {
    var p = tokenPayload();
    if (!p || (p.exp && p.exp * 1000 < Date.now())) return null;
    if (p.role === "admin") return "admin";
    var kid = String(p.kid || "");
    return /^[A-Za-z0-9_-]{1,64}$/.test(kid) ? kid : null;
  }

  /* LETTERS ONLY, one word or two, and that is the identifier exclusion rather
     than a tidiness rule. Every shape detectIdentifiers matches carries a digit,
     an @ or a slash: a phone, a ZIP, an SSN, a date, an address, an email, a
     labelled record number. A pattern admitting none of those cannot admit an
     identifier whatever a caller passes in. screenRefusesIdentifier is the
     second lock on the same door rather than the only one. */
  function screenNormalize(word) {
    var s = String(word == null ? "" : word).trim().toLowerCase().replace(/['\u2019]s$/, "");
    if (!s || s.length > 40) return "";
    if (!/^[a-z\u00c0-\u024f'\u2019-]+(?: [a-z\u00c0-\u024f'\u2019-]+)?$/.test(s)) return "";
    return s;
  }

  function screenRefusesIdentifier(word) {
    try { return detectIdentifiers(String(word || "")).length > 0; } catch (e) { return true; }
  }

  function screenPrune(rec) {
    if (!rec || !rec.terms) return rec;
    var floor = rec.notes - SCREEN_TTL_NOTES;
    var live = rec.terms.filter(function (e) { return e && e.t && e.seen > floor; });
    // Freshest first, so the cap drops the answer nobody has needed in longest.
    live.sort(function (a, b) { return b.seen - a.seen; });
    rec.terms = live.slice(0, SCREEN_MAX);
    return rec;
  }

  function screenBlank(owner) { return { owner: owner, notes: 0, terms: [] }; }

  function screenFind(term) {
    if (!term || !screenCache) return null;
    for (var i = 0; i < screenCache.terms.length; i++) {
      if (screenCache.terms[i].t === term) return screenCache.terms[i];
    }
    return null;
  }

  function screenSave() {
    if (!screenCache || !screenCache.owner) return;
    var owner = screenCache.owner;
    encryptRecord({ owner: owner, notes: screenCache.notes, terms: screenCache.terms.slice() })
      .then(function (blob) {
        // No WebCrypto means no write at all. Re-answering costs a tap; writing
        // these words to disk in the clear is not a trade worth making.
        if (!blob) return;
        try { localStorage.setItem(SCREEN_PREFIX + owner, blob); } catch (e) {}
      })
      .catch(function () {});
  }

  function screenLoad(owner) {
    if (!owner) { screenCache = null; return Promise.resolve(null); }
    var raw = null;
    try { raw = localStorage.getItem(SCREEN_PREFIX + owner); } catch (e) {}
    if (!raw) { screenCache = screenBlank(owner); return Promise.resolve(screenCache); }
    return decryptRecord(raw, null)
      .then(function (obj) {
        screenCache = (obj && obj.owner === owner && Array.isArray(obj.terms))
          ? screenPrune({ owner: owner, notes: obj.notes || 0, terms: obj.terms })
          : screenBlank(owner);
        return screenCache;
      })
      .catch(function () { screenCache = screenBlank(owner); return screenCache; });
  }

  /* Chained off the draft store's own ready promise rather than racing it. Both
     want the same IndexedDB key, and minting it twice on a cold device is how
     two AES-GCM keys end up written where one was meant to be. A caller that
     already awaits NotesGate.draft.ready is not waiting a second time for this. */
  var screenReady = draftsReady
    .then(function () { return screenLoad(screenOwner()); })
    .then(function () { return true; })
    .catch(function () { return true; });

  // A different technician signing in on the same laptop reads their own list
  // and never this one. Logging out leaves the record on disk, encrypted: it
  // holds no note text, and wiping it would mean re-answering after every shift.
  window.addEventListener(EVT, function () {
    var owner = screenOwner();
    if (screenCache && screenCache.owner === owner) return;
    screenReady = screenLoad(owner).then(function () { return true; });
  });

  function screenHas(word) {
    return !!screenFind(screenNormalize(word));
  }

  function screenAdd(word) {
    var term = screenNormalize(word);
    if (!term) return false;
    if (screenRefusesIdentifier(word)) return false;
    if (!screenCache || !screenCache.owner) return false; // nobody to key it to
    var hit = screenFind(term);
    if (hit) { hit.seen = screenCache.notes; screenSave(); return true; }
    screenCache.terms.push({ t: term, seen: screenCache.notes });
    screenPrune(screenCache);
    screenSave();
    return true;
  }

  function screenRemove(word) {
    var term = screenNormalize(word);
    if (!term || !screenCache) return false;
    var before = screenCache.terms.length;
    screenCache.terms = screenCache.terms.filter(function (e) { return e.t !== term; });
    if (screenCache.terms.length === before) return false;
    screenSave();
    return true;
  }

  // Refresh the expiry clock for words this note actually used. Called from the
  // drafting path only: the highlight overlay runs on a keystroke and would
  // write an encrypted record per character.
  function screenSeen(words) {
    if (!screenCache || !words || !words.length) return 0;
    var n = 0;
    words.forEach(function (w) {
      var hit = screenFind(screenNormalize(w));
      if (hit) { hit.seen = screenCache.notes; n += 1; }
    });
    if (n) screenSave();
    return n;
  }

  function screenAdvanceNote() {
    if (!screenCache) return 0;
    screenCache.notes += 1;
    screenPrune(screenCache);
    screenSave();
    return screenCache.notes;
  }

  function screenClear() {
    if (!screenCache) return;
    var owner = screenCache.owner;
    screenCache = screenBlank(owner);
    try { localStorage.removeItem(SCREEN_PREFIX + owner); } catch (e) {}
  }

  /* ─────────────── Audit / usage events ───────────────
   *
   * Content-free by construction. An event carries counts, durations and a tool
   * id - never a word of the note. That is what makes it safe to keep a durable
   * record at all given this system stores nothing else.
   *
   * Two jobs, one mechanism: an audit trail of who generated what and when, and
   * the usage signal a supervisor needs to see whether the tool is being engaged
   * with or pasted past. The server re-validates the shape, so a modified client
   * cannot turn this into a text channel.
   *
   * Buffered locally and flushed opportunistically: a failed POST must never
   * cost a clinician their note, so nothing here is awaited on a hot path.
   */
  var AUDIT_BUFFER_KEY = "noaba.audit.buffer.v1";
  var AUDIT_MAX = 500; // bounded ring - a long offline stretch must not grow forever

  function auditBuffer() {
    try { return JSON.parse(localStorage.getItem(AUDIT_BUFFER_KEY)) || []; } catch (e) { return []; }
  }
  function writeAuditBuffer(list) {
    try { localStorage.setItem(AUDIT_BUFFER_KEY, JSON.stringify(list.slice(-AUDIT_MAX))); } catch (e) {}
  }

  // Numbers and short enums only. Anything else is dropped here, before it can
  // reach the buffer - the client-side half of "this cannot carry note text".
  //
  // BOTH BOUNDS HERE MUST MATCH sanitizeAuditEvent IN _worker.js. This runs in
  // front of it, so whatever this one throws away the worker never gets a
  // chance to keep, and for a long time it threw away the two things the worker
  // had been carefully fixed to preserve.
  function sanitizeAuditData(data) {
    var out = {};
    if (!data || typeof data !== "object") return out;
    /* 24, matching the worker. note_register carries 22 keys and was capped at
       12 here, so its last ten never left the page: actorRate, clientRate,
       imperativeRate, topOpener and the whole register-remediation block
       through score. Those are exactly the counts added so the Friday report
       could say whether the fix that took a note from 53% to 0% still held, and
       the cap in front of them meant it never could. String keys iterate in
       insertion order, so a positional cap does not sample - it decapitates. */
    Object.keys(data).slice(0, 24).forEach(function (k) {
      var v = data[k];
      /* THREE DECIMALS, NOT A WHOLE NUMBER, for the reason spelled out beside
         the same line in the worker: burstiness runs 0.55 to 0.82 and the two
         section coefficients sit well under 1, so rounding to an integer sent
         0.34 as 0. index.js folds a note into the shape profile only when
         sectionCv and sectionStep are finite AND greater than zero, so the fold
         was skipped every time. Bounding the precision is what the rounding was
         for, and three decimals still bounds it: a sentence cannot survive this
         any more than it could before. */
      if (typeof v === "number" && isFinite(v)) out[k] = Math.round(v * 1000) / 1000;
      else if (typeof v === "boolean") out[k] = v;
      else if (typeof v === "string" && /^[a-z0-9_-]{1,24}$/i.test(v)) out[k] = v;
    });
    return out;
  }

  function auditEmit(type, data) {
    if (!/^[a-z_]{1,32}$/.test(type || "")) return;
    var list = auditBuffer();
    list.push({ type: type, tool: (data && data.tool) || null, ts: Date.now(), data: sanitizeAuditData(data) });
    writeAuditBuffer(list);
    auditFlush();
  }

  /* ── Style corrections ──────────────────────────────────────────────
     A measurement of how the technician rewrote a draft, never the rewrite
     itself. window.NoteStyleFeatures produces these; this only carries them.
     Buffered separately from audit events because they mean different things
     and are stored in different places, but flushed on the same request so a
     revision does not cost two round trips. ── */

  var CORRECTION_BUFFER_KEY = "noaba.corrections.buffer.v1";

  function correctionBuffer() {
    try { return JSON.parse(localStorage.getItem(CORRECTION_BUFFER_KEY)) || []; } catch (e) { return []; }
  }
  function writeCorrectionBuffer(list) {
    try { localStorage.setItem(CORRECTION_BUFFER_KEY, JSON.stringify(list.slice(-AUDIT_MAX))); } catch (e) {}
  }

  // The same "drop it, never coerce it" rule the audit path uses. A feature is
  // a short slug from a closed list; a direction is exactly -1 or 1.
  function sanitizeCorrection(c, tool) {
    if (!c || typeof c !== "object") return null;
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(c.feature || "")) return null;
    var direction = c.direction > 0 ? 1 : c.direction < 0 ? -1 : 0;
    if (!direction) return null;
    var mag = typeof c.magnitude === "number" && isFinite(c.magnitude)
      ? Math.max(0, Math.min(1, c.magnitude)) : 1;
    var which = typeof tool === "string" && /^[a-z0-9_-]{1,16}$/.test(tool) ? tool : null;
    return {
      feature: c.feature,
      direction: direction,
      magnitude: mag,
      source: c.source === "manual" ? "manual" : "revision",
      /* WHICH TOOL THIS WAS MADE IN, stamped here rather than left for the
         server to take from the request. This buffer is shared across tools
         and survives a reload, so by the time it flushes it can hold
         corrections from more than one, and a request carries only one label.
         The server learns a style rule into a pool keyed off this, so a wrong
         label does not merely mislabel a row: it teaches the rule into another
         document class. Still a slug from a closed shape, so it cannot carry
         anything but a tool id. */
      tool: which,
      ts: Date.now(),
    };
  }

  function auditCorrections(list, tool) {
    if (!list || !list.length) return;
    var clean = [];
    for (var i = 0; i < list.length && clean.length < 20; i++) {
      var c = sanitizeCorrection(list[i], tool);
      if (c) clean.push(c);
    }
    if (!clean.length) return;
    writeCorrectionBuffer(correctionBuffer().concat(clean));
    auditFlush();
  }

  /* ── A note's voice reading ──────────────────────────────────────────
     One entry per note: which house levels it measured and which synonyms the
     technician reached for, as numbers and ids. window.NoteVoice builds it; this
     only carries it, on the same flush as corrections and for the same reason.
     The profile store rebuilds every entry against its closed lists, so this is
     the client half of the shape check and not the gate. ── */

  var VOICE_BUFFER_KEY = "noaba.voice.buffer.v1";
  var VOICE_PER_FLUSH = 20;

  function voiceBuffer() {
    try { return JSON.parse(localStorage.getItem(VOICE_BUFFER_KEY)) || []; } catch (e) { return []; }
  }
  function writeVoiceBuffer(list) {
    try { localStorage.setItem(VOICE_BUFFER_KEY, JSON.stringify(list.slice(-AUDIT_MAX))); } catch (e) {}
  }

  function sanitizeVoiceNote(v) {
    if (!v || typeof v !== "object" || !/^[a-z0-9_-]{1,16}$/.test(v.tool || "")) return null;
    var levels = {};
    var given = v.levels && typeof v.levels === "object" ? v.levels : {};
    Object.keys(given).slice(0, 8).forEach(function (k) {
      if (/^[a-z][a-z0-9_]{0,31}$/.test(k) && typeof given[k] === "number" && isFinite(given[k])) levels[k] = given[k];
    });
    var diction = (Array.isArray(v.diction) ? v.diction : []).filter(function (r) {
      return r && /^[a-z][a-z0-9_]{0,31}$/.test(r.family_id || "")
        && Number.isInteger(r.variant_index) && r.variant_index >= 0
        && Number.isInteger(r.count) && r.count > 0;
    }).slice(0, 85).map(function (r) {
      return { family_id: r.family_id, variant_index: r.variant_index, count: r.count };
    });
    if (!Object.keys(levels).length && !diction.length) return null;
    var out = { tool: v.tool, levels: levels, diction: diction };
    // A share, or nothing: the Worker refuses a malformed one and defaults an
    // absent one to full weight, so only a genuine share is worth sending.
    if (typeof v.engagement === "number" && isFinite(v.engagement) && v.engagement >= 0 && v.engagement <= 1) out.engagement = v.engagement;
    return out;
  }

  function auditVoice(entry) {
    var clean = sanitizeVoiceNote(entry);
    if (!clean) return;
    writeVoiceBuffer(voiceBuffer().concat([clean]));
    auditFlush();
  }

  var auditFlushing = false;
  /* AN EMIT THAT LANDS MID-FLIGHT USED TO WAIT FOR THE NEXT ONE. The guard
     below is right - two overlapping POSTs would each slice the buffer from the
     front and the second would drop what the first had already sent - but
     returning at it left the new event with nothing scheduled to carry it. It
     went out only when some later emit happened to start a fresh flush, and the
     last events before a technician closes the tab have no later emit. They
     survive in localStorage and arrive on the next page load, so this delayed
     rather than lost, but "arrives tomorrow" is not what a usage signal is for.
     Measured 2026-09-03: engine.jsx emits note_postpass and note_hints on
     consecutive statements, and the second one never reached the server in a
     full drafting run.

     This flag remembers that someone asked while the line was busy, and the
     completion handler makes exactly one more attempt. Bounded on purpose: a
     failing request leaves the buffer undrained, and re-arming only on a NEW
     emit is what stops a 5xx from turning into a retry loop. */
  var auditFlushPending = false;
  function auditFlush() {
    if (auditFlushing) { auditFlushPending = true; return; }
    var tok = getToken();
    if (!tok) return; // events for a logged-out page have no technician to attribute
    var list = auditBuffer();
    var corr = correctionBuffer();
    var voice = voiceBuffer();
    if (!list.length && !corr.length && !voice.length) return;
    auditFlushing = true;
    var batch = list.slice(0, 50);
    var corrBatch = corr.slice(0, 50);
    var voiceBatch = voice.slice(0, VOICE_PER_FLUSH);
    fetch(apiUrl("/api/audit"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
      body: JSON.stringify({ events: batch, corrections: corrBatch, voice: voiceBatch }),
    })
      .then(function (r) {
        // Only drop what the server accepted. A 5xx leaves the batch buffered
        // for the next attempt rather than silently losing the record.
        if (!r.ok) return;
        writeAuditBuffer(auditBuffer().slice(batch.length));

        // Corrections are a separate question. The request succeeds even when
        // the profile store is unreachable or not yet deployed - that is the
        // fail-open design and it is right for the note - but dropping them on
        // that basis would discard the evidence while reporting success.
        // Keeping them means a technician's card starts populated the day the
        // store goes live, instead of needing five fresh corrections first.
        // The buffer is a bounded ring, so a store that never arrives costs a
        // fixed amount of localStorage and nothing else.
        return r.json().then(function (d) {
          if (d && d.profile === "ok") {
            writeCorrectionBuffer(correctionBuffer().slice(corrBatch.length));
            // Kept on the same terms: a store that is not there yet has not
            // learned the note, so the reading waits for one that is.
            writeVoiceBuffer(voiceBuffer().slice(voiceBatch.length));
          }
        });
      })
      .catch(function () {})
      .then(function () {
        auditFlushing = false;
        if (auditFlushPending) { auditFlushPending = false; auditFlush(); }
      });
  }

  /* ─────────────── Learned style card ───────────────
     The technician's own card: rules derived from their corrections, plus the
     block that gets folded into the system prompt. Read through the tools
     worker, never from the profile store directly - the browser has no route
     to that and must not have one.

     Fails soft on every path. An empty card is a legitimate answer (a new
     technician has one), and so is an unreachable profile store, so callers
     cannot tell those apart and do not need to. ── */

  /* opts.tool and opts.seed decide the sentence shape target that comes back
     alongside the card. The seed must be stable for one note and different
     across notes: stable so a revision replays the same prompt prefix and stays
     inside the five minute cache, different so a hundred notes do not all land
     on the same target. Called without them, this behaves exactly as before. */
  function styleCardGet(opts) {
    var tok = getToken();
    var empty = { rules: [], block: "", shapeBlock: "", available: false };
    if (!tok) return Promise.resolve(empty);
    var qs = "";
    if (opts && opts.tool) qs += (qs ? "&" : "?") + "tool=" + encodeURIComponent(opts.tool);
    if (opts && opts.seed) qs += (qs ? "&" : "?") + "seed=" + encodeURIComponent(opts.seed);
    return fetch(apiUrl("/api/style-card" + qs), { headers: { Authorization: "Bearer " + tok } })
      .then(function (r) { return r.ok ? r.json() : empty; })
      .catch(function () { return empty; });
  }

  // Muting is a deliberate action, so unlike the read this reports failure -
  // a rule the technician switched off must not keep shaping their notes while
  // the UI says otherwise.
  function styleCardMute(feature, muted) {
    var tok = getToken();
    if (!tok) return Promise.resolve(false);
    return fetch(apiUrl("/api/style-card/mute"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
      body: JSON.stringify({ feature: feature, muted: !!muted }),
    })
      .then(function (r) { return r.ok; })
      .catch(function () { return false; });
  }

  /* ─────────────── PII candidate capture (admin review queue) ─────────────── */

  // Fire-and-forget: report bare scrubbed words into the admin PII review queue.
  // PHI-safe by construction - only the lowercase word is sent (no surrounding text,
  // no client/session/date linkage), and words already in the FIRST_NAMES dictionary
  // are dropped here so we transmit only the heuristic-only catches worth reviewing.
  function reportScrubbed(terms) {
    var tok = getToken();
    if (!tok || !terms || !terms.length) return;
    var seen = {};
    var out = [];
    terms.forEach(function (t) {
      var lc = (t || "").toLowerCase().trim();
      if (!lc || seen[lc]) return;
      seen[lc] = true;
      if (FIRST_NAMES[lc]) return; // already in the dictionary - nothing to learn
      out.push(lc);
    });
    if (!out.length) return;
    fetch(apiUrl("/api/scrub-report"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + tok },
      body: JSON.stringify({ count: out.length }),
    }).catch(function () {});
  }

  // Detect candidate person names: runs of 1-2 capitalized words not in the
  // stoplist. ALL-CAPS acronyms (CLIENT, BCBA, ABA) are never matched. A trailing
  // possessive (‘s) is stripped so "Jacob’s" maps to "Jacob".
  //
  // Sentence-position heuristic: words at sentence starts are capitalized by grammar,
  // not necessarily because they are proper nouns. They are downgraded - skipped
  // unless they also appear capitalized mid-sentence elsewhere, are in FIRST_NAMES,
  // or appear in a high-confidence grammatical context (possessive, role label,
  // preposition). This suppresses false positives from ABA program names like
  // "Tolerating Delays" or "Requesting Breaks" that open sentences.
  var NAME_WORD = "[A-Z][A-Za-z’’\\-]*[a-z]";
  /* A capital FOLLOWED BY A LOWERCASE LETTER, tested without the "i" flag.
     The cue patterns below carry "gi", which lets their [A-Z][a-z] match any
     letter at all. Checking only the first letter stopped "client labeled" and
     let "with ABC" through, and on 2026-09-23 "ABC" for the direct assessment
     reached the signed note as Client--1. A name in capitals is still caught
     by the first-names dictionary pass, which ignores case. */
  var TITLE_CASE = /^[A-Z][a-z]/;

  /* THE ROLE CUES cueRole() reads in notes-scrub.js, word for word. A spec
     holds the two lists equal (name-exemption-cue.spec.js). */
  var ROLE_CUE_WORDS =
    "mom|mother|dad|father|parent|grandma|grandpa|grandmother|grandfather|guardian|" +
    "caregiver|aunt|uncle|foster|bt|rbt|tech|technician|aide|para|bcba|bcaba|analyst|" +
    "supervisor|teacher|sped|slp|ot|pt|speech|occupational|physical|therapist|specialist|" +
    "client|kiddo|learner|student|sibling|brother|sister|peer|classmate";
  var CUE_BEFORE_RE = new RegExp("\\b(?:" + ROLE_CUE_WORDS + ")\\.?\\s+(?=([A-Za-z][A-Za-z’'\\-]*))", "gi");
  var CUE_AFTER_RE = new RegExp("\\b([A-Za-z][A-Za-z’'\\-]*)(?=\\s*[,(-]\\s*(?:(?:his|her|their|the|a|an)\\s*)?(?:" + ROLE_CUE_WORDS + ")\\b)", "gi");

  /* Every word a role cue is attached to, lowercased, in either case: "client
     Kaelen", "client kaelen", "Kaelen, his brother". The same two shapes
     cueRole() matches, with "i" on both halves, because a cue typed in
     lowercase says "person" as plainly as one in Title Case. */
  function cuedWords(text) {
    var cued = {};
    [CUE_BEFORE_RE, CUE_AFTER_RE].forEach(function (re) {
      re.lastIndex = 0;
      var m;
      while ((m = re.exec(text)) !== null) {
        cued[m[1].replace(/['‘’]s$/i, "").toLowerCase()] = true;
      }
    });
    return cued;
  }

  function detectNames(text) {
    if (!text) return [];

    // Load clinician-certified non-PII terms so they are never flagged again.
    var excluded = {};
    loadNonPii().forEach(function (e) { excluded[e.term] = true; });

    /* A ROLE CUE BEATS AN EXEMPTION THAT WAS ADDED AT RUN TIME. A non-PII term
       and a stopword merged from /api/scrub-config are both lists a person
       fills, so a real name can be on either. "client Penny" is the text saying
       this time it is a person, so the cue wins, in either case. The built-in
       STOPWORDS are not overridden: they are role words, days and months, and
       "client Mom" is two role words, not a name. */
    var cued = cuedWords(text);
    function isExcluded(wl) { return !!excluded[wl] && !cued[wl]; }
    function isStop(wl) { return !!STOPWORDS[wl] && !(LEARNED_STOPWORDS[wl] && cued[wl]); }

    // Build sentence-start and mid-sentence capitalized sets from sentence structure.
    var sentenceStartWords = {};
    var midSentenceCapitalized = {};
    text.split(/[.!?]\s+|\n/).forEach(function (sent) {
      var tokens = sent.trim().split(/\s+/);
      tokens.forEach(function (tok, idx) {
        var clean = tok.replace(/[^A-Za-z’\-]/g, "").replace(/[‘’]s$/i, "");
        if (clean.length < 2) return;
        var cl = clean.toLowerCase();
        if (idx === 0) {
          sentenceStartWords[cl] = true;
        } else if (/^[A-Z]/.test(clean)) {
          midSentenceCapitalized[cl] = true;
        }
      });
    });

    // Context-signal pre-pass: near-certain name positions in ABA clinical notes.
    // These bypass the sentence-start downgrade even if only at sentence starts.
    var contextNames = {};
    var SIMPLE_CAP = "([A-Z][a-z]{1,15}(?:[\\-’][A-Za-z]{1,})?)";
    // after common prepositions: "with Jacob", "for Sarah", "beside Mark"
    var PREPOSITION_CUE = new RegExp("\\b(?:with|for|beside)\\s+" + SIMPLE_CAP + "\\b", "gi");
    [
      // role label immediately followed by a capitalized word: "client Jacob", "mom Sarah"
      new RegExp("\\b(?:client|caregiver|mom|dad|mother|father|guardian|bt|rbt|technician|teacher)\\s+" + SIMPLE_CAP + "\\b", "gi"),
      // possessive form - separate simple pattern avoids NAME_WORD consuming the ‘s
      new RegExp("\\b" + SIMPLE_CAP + "[‘’]s\\b", "g"),
      PREPOSITION_CUE,
    ].forEach(function (cr) {
      var cm;
      while ((cm = cr.exec(text)) !== null) {
        var cname = cm[1];
        /* SIMPLE_CAP ASKS FOR A CAPITAL AND THE "i" FLAG THROWS THE ASK AWAY.
         *
         * Two of these three patterns carry "gi" so the cue half matches
         * "Client" and "client" alike. That same flag makes SIMPLE_CAP's [A-Z]
         * match a lowercase letter, so the pattern written to read "client
         * Jacob" read "client labeled" just as happily, and the word after ANY
         * cue became a name candidate whatever part of speech it was.
         *
         * The two faults then compound. A candidate sitting next to a role cue
         * is exactly what personEvidence reads as proof of a person, so the verb
         * got a ROLE token, and a role token is the one kind that never restores.
         * Measured before this guard: "Client labeled Blue, Red and Yellow
         * cards." reached the model as "Client Client--1 [[T2]], [[T3]] and
         * [[T1]] cards." The colours came back because they were opaque, the
         * verb did not, and Client--1 stayed in the signed note. labeled,
         * chased, tolerated, honored, reports, mands and breaks all did it.
         *
         * The guard sits here rather than in the patterns because the cue half
         * still has to match either case. Nothing real is lost: a name typed in
         * lowercase is caught by the first-names dictionary pass below.
         */
        if (!TITLE_CASE.test(cname)) continue;
        var cl = cname.toLowerCase();
        /* "for Toileting" and "with Imitation" are how a program is named in
           running prose, so a preposition alone is no evidence of a person for
           a program word. The role label and the possessive still count. */
        if (cr === PREPOSITION_CUE && PROGRAM_WORDS[cl]) continue;
        // "Client Goals", "Parent Goals": a header after a role word, not a name.
        if (HEADER_WORDS[cl]) continue;
        if (!isExcluded(cl) && !isStop(cl)) contextNames[cl] = cname;
      }
    });

    var seen = {};
    var out = [];
    function push(name) {
      var key = name.toLowerCase();
      if (!seen[key] && !isExcluded(key)) { seen[key] = true; out.push(name); }
    }

    // Add context-signal names first (bypass sentence-start filter).
    Object.keys(contextNames).forEach(function (k) { push(contextNames[k]); });

    /* COULD THIS WORD BE PART OF A NAME? Capitalised, and on neither list. A
       word at a sentence start counts too: the downgrade below decides whether
       it is flagged, not whether it can make a program word beside it a
       surname, and reading it the other way would unmask "Matching" in a name
       pair that opens a sentence. */
    function nameLike(w) {
      var wl = String(w || "").replace(/[‘’]s$/i, "").toLowerCase();
      return !!wl && !isStop(wl) && !isExcluded(wl) && !PROGRAM_WORDS[wl];
    }
    /* The pair regex reads two words at a time, so in "Mom Matching Kowalski"
       the window is "Mom Matching" and "Kowalski" is the next one. A program
       word with a name-like capitalised word right beside it, on the same
       line, is kept as part of a possible name whichever window it fell in. */
    var NEXT_CAP = new RegExp("^[ \\t]+(" + NAME_WORD + ")");
    var PREV_CAP = new RegExp("(" + NAME_WORD + ")[ \\t]+$");
    function nameLikeNeighbour(start, end) {
      var after = NEXT_CAP.exec(text.slice(end, end + 64));
      var before = PREV_CAP.exec(text.slice(Math.max(0, start - 64), start));
      return !!((after && nameLike(after[1])) || (before && nameLike(before[1])));
    }

    var re = new RegExp("\\b(" + NAME_WORD + "(?:\\s+" + NAME_WORD + ")?)\\b", "g");
    var m;
    while ((m = re.exec(text)) !== null) {
      var phrase = m[1].replace(/[‘’]s$/, ""); // drop possessive
      var words = phrase.split(/\s+/);
      // A program word is set aside only when nothing beside it could be a name.
      var besideName = (words.length > 1 && words.some(nameLike)) ||
        nameLikeNeighbour(m.index, m.index + m[0].length);
      var meaningful = words.filter(function (w) {
        var wl = w.toLowerCase();
        if (isStop(wl) || isExcluded(wl)) return false;
        if (PROGRAM_WORDS[wl] && !besideName) return false;
        // Downgrade: sentence-start word that never appears mid-sentence capitalized,
        // not in FIRST_NAMES, and not in a high-confidence context → skip.
        if (sentenceStartWords[wl] && !midSentenceCapitalized[wl] && !FIRST_NAMES[wl] && !contextNames[wl]) return false;
        return true;
      });
      if (meaningful.length === 0) continue;
      if (meaningful.length === words.length) {
        push(phrase);
        // Also push each word individually so that a standalone lowercase occurrence
        // (e.g. "barbara" when "Barbara Jean" was detected) is covered by
        // applyScrub’s case-insensitive flag on the individual-word entry.
        if (words.length > 1) words.forEach(push);
      } else {
        meaningful.forEach(push);
      }
    }

    // Nickname/prefix pass - flag any 3+ char word (any case) that is a strict
    // prefix of a detected name (e.g. "barb" matches "barbara").
    var lowerDetected = out.map(function (n) { return n.toLowerCase(); });
    var pfxRe = /\b([A-Za-z]{3,})\b/g;
    var pm;
    while ((pm = pfxRe.exec(text)) !== null) {
      var w = pm[1];
      var wl = w.toLowerCase();
      if (seen[wl] || isExcluded(wl) || isStop(wl)) continue;
      if (lowerDetected.some(function (n) { return n !== wl && n.startsWith(wl); })) {
        push(w);
      }
    }

    // First-names dictionary pass - flags any word (any case) whose lowercase
    // form is in the known-names list. Catches "mark", "barbara", etc. even when
    // typed all-lowercase and not caught by the NAME_WORD capitalisation heuristic.
    var dictRe = /\b([A-Za-z]{2,})\b/g;
    var dm;
    while ((dm = dictRe.exec(text)) !== null) {
      var dw = dm[1];
      var dwl = dw.toLowerCase();
      if (seen[dwl] || isExcluded(dwl) || isStop(dwl)) continue;
      if (FIRST_NAMES[dwl]) push(dw);
    }

    /* LOWERCASE NAMES, as of 2026-10-04 (Kaleb's Masking Quality review).
       A name typed in lowercase with nothing before it, and too uncommon for
       FIRST_NAMES ("kaelen", "tavion"), went to the model in the clear. Now a
       lowercase word of 4 or more letters that is not English (SCOWL size 50,
       assets/english-words.js), not one of the tool's own words, and not one
       he excused is flagged like any name. His ruling: it is masked until he
       excuses it. The "not a name" offer after a draft that did that is gone,
       because it persisted on every device; an admin-approved non-PII term
       still excuses a word.

       Off when the word list has not loaded, which is the behaviour before
       this existed. */
    var english = englishWords();
    if (english) {
      var lowRe = /(?:^|[^A-Za-z'’\-])([a-z]+(?:['’][a-z]+)*)(?![A-Za-z'’\-])/g;
      var lm;
      while ((lm = lowRe.exec(text)) !== null) {
        var lw = lm[1].replace(/’/g, "'");
        // A possessive or a contraction is checked as its base word: "client's"
        // as client, "didn't" as did, "can't" and "won't" as can and will.
        var bare = lw === "can't" ? "can" : lw === "won't" ? "will" : lw === "shan't" ? "shall"
          : lw.replace(/(?:'s|n't|'re|'ve|'ll|'d|'m)$/, "");
        if (bare.length < 4 && bare !== lw) continue;
        if (bare.length < 4) continue;
        if (seen[lw] || seen[bare] || isExcluded(lw) || isExcluded(bare)) continue;
        if (english[lw] || english[bare] || isStop(bare) || PROGRAM_WORDS[bare] || HEADER_WORDS[bare] || LOWER_OK[bare]) continue;
        push(bare);
      }
    }

    // Longest first so "Barbara Jean" is replaced before "Barbara".
    out.sort(function (a, b) { return b.length - a.length; });
    return out;
  }

  function buildNameMap(text) {
    return detectNames(text).map(function (name, i) {
      return { name: name, token: "[NAME_" + (i + 1) + "]" };
    });
  }

  /* ─────────── Non-name identifiers ───────────
   *
   * The on-page disclaimer has always named dates of birth, addresses, phone
   * numbers and ID/insurance numbers as PHI. Detection only ever covered person
   * names, so the tool was advertising a control it did not have.
   *
   * These are handled differently from names, deliberately. A name gets a review
   * modal because the clinician may want to map it to a role, or certify it as
   * not a person at all ("Grace" the program). None of that applies to a phone
   * number: there is no clinical reason for one to be in a session note, so
   * these are tokenised outright and merely reported afterwards. Removing the
   * click removes the chance of clicking through.
   *
   * Ordered longest-match-first at the call site so a ZIP inside an address is
   * not replaced before the address that contains it.
   */
  var MONTH_CAP = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
  var COUNT_UNIT_RE = /^\s+(?:blocks?|mm|cm|km|kg|g|mg|ml|lbs?|oz|in|inch(?:es)?|ft|feet|m|times|x|trials?|minutes?|mins?|hours?|hrs?|seconds?|secs?|days?|weeks?|months?|years?|sessions?|steps?|items?|tokens?|points?|percent|reps?|prompts?|opportunit(?:y|ies)|cards?|pieces?|miles?|dollars?|cents?|units?|targets?|programs?|goals?|objectives?|attempts?|instances?|episodes?|incidents?|bites?|hits?)\b/i;

  // True when a yearless-date candidate is a date and not a count or a unit.
  // m[1] is the day in the month-first form and m[1] again in the day-first
  // form (the only capture group), so both read the same.
  function keepYearless(m) {
    var day = parseInt(m[1], 10);
    if (!(day >= 1 && day <= 31)) return false;
    var text = m.input;
    var before = m.index > 0 ? text.charAt(m.index - 1) : "";
    var after = text.slice(m.index + m[0].length);
    if (/[\d:.$#\/\-]/.test(before)) return false;                // inside a larger figure or time
    if (/^\s*[:%]/.test(after) || /^\.\d/.test(after) || /^[\/\-]\d/.test(after)) return false; // 3:30, 3%, 3.5, 3/4
    if (COUNT_UNIT_RE.test(after)) return false;                   // "March 3 blocks", "Mar 3 mm"
    return true;
  }

  var IDENTIFIER_PATTERNS = [
    // Do SSN before the generic ID rule so it is labelled correctly.
    { type: "SSN", re: /\b\d{3}-\d{2}-\d{4}\b/g },
    { type: "EMAIL", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
    // Street address: number + up to three words + a street-type suffix.
    // No trailing \.? - swallowing the sentence's full stop into the literal
    // would leave the replacement dangling against the next word.
    { type: "ADDRESS", re: /\b\d{1,6}\s+(?:[A-Za-z][A-Za-z.'-]*\s+){1,3}(?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Ln|Lane|Blvd|Boulevard|Ct|Court|Way|Pl|Place|Ter|Terrace|Cir|Circle|Hwy|Highway)\b/gi },
    // Numeric and written dates. Deliberately broad: a session note never needs
    // one, and the notice tells the clinician exactly what was taken.
    { type: "DATE", re: /\b(?:0?[1-9]|1[0-2])[/\-.](?:0?[1-9]|[12]\d|3[01])[/\-.](?:19|20)?\d{2}\b/g },
    { type: "DATE", re: /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t)?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?,?\s+(?:19|20)\d{2}\b/gi },
    /* A WRITTEN DATE WITH NO YEAR, as of 2026-10-17: "March 14", "Feb 9th",
       "9 March", "the 3rd of June". The year-bearing rule above let these
       through, and a visit date is an identifier whether or not the year is
       typed. Mirrors YEARLESS_DATE_RE in the NoMe app's identifiers pass.
       The month must be CAPITALISED (no `i` flag), so the words "may" and
       "march" never match. keepYearless refuses a day that is really a count
       or a unit ("March 3 blocks", "Mar 3 mm"), a clock time ("March 3:30")
       and a decimal. A month on its own never matches: it needs a day. */
    { type: "DATE", re: new RegExp("\\b" + MONTH_CAP + "\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b", "g"), keep: keepYearless },
    { type: "DATE", re: new RegExp("\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?" + MONTH_CAP + "\\b\\.?", "g"), keep: keepYearless },
    // Phone, with or without country code / punctuation.
    { type: "PHONE", re: /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g },
    // Labelled record/member/policy identifiers.
    /* THE CUE IS A WHOLE WORD AND THE NUMBER IS CAPITALS OR DIGITS, as of
       2026-10-04 (Kaleb's Masking Quality review). The cue had no boundary and
       the `i` flag reached the number, so "Chartreuse" read as chart + "reuse"
       and "chart review", "insurance company", "policy change" and "record
       keeping" all left as [ID_n]. The cue stays case-blind; the number is
       checked case-sensitively in `keep`, so "MRN 4471-22", "policy XK22918"
       and "member ID ABCDEFG" are still caught. */
    {
      type: "ID",
      re: /\b(?:(?:MRN|member(?:\s+ID)?|policy|insurance|subscriber|chart|record)\b|MR#)\s*(?:#|no\.?|number|id)?\s*:?\s*([A-Z0-9][A-Z0-9-]{4,})\b/gi,
      keep: function (m) { return /^[A-Z0-9][A-Z0-9-]{4,}$/.test(m[1]); },
    },
    // A bare 5-digit ZIP only when it follows a state abbreviation.
    { type: "ZIP", re: /\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/g },
  ];

  // Returns [{text, type}] - the literal matched substrings, longest first, with
  // any match wholly contained in an earlier (longer) one dropped so nested
  // replacements cannot corrupt each other.
  function detectIdentifiers(text) {
    if (!text) return [];
    var hits = [];
    IDENTIFIER_PATTERNS.forEach(function (p) {
      var re = new RegExp(p.re.source, p.re.flags);
      var m;
      while ((m = re.exec(text)) !== null) {
        if (!m[0] || !m[0].trim()) continue;
        if (p.keep && !p.keep(m)) continue;
        hits.push({ text: m[0].trim(), type: p.type, at: m.index });
        if (m.index === re.lastIndex) re.lastIndex++; // zero-width guard
      }
    });
    hits.sort(function (a, b) { return b.text.length - a.text.length; });
    var kept = [];
    hits.forEach(function (h) {
      var swallowed = kept.some(function (k) {
        return k.text !== h.text && k.text.indexOf(h.text) !== -1;
      });
      var dupe = kept.some(function (k) { return k.text === h.text; });
      if (!swallowed && !dupe) kept.push({ text: h.text, type: h.type });
    });
    return kept;
  }

  // Map entries in the same {name, token} shape the name map uses, so they flow
  // through applyScrub and the "removed before this left your device" notice
  // without either needing to know there are two kinds.
  /* `seedCounts` is {type: highest number already issued} and carries the
     numbering across a second scrub of the same note. Without it a phone number
     given in a revision is tokenised [phone_1] a second time, and the note then
     shows one token standing for two different numbers - the same collision the
     opaque tokens had. It matters more now than it did, not less: a token that
     restores and stands for two different numbers puts the WRONG number in the
     note, where one that stayed a token merely looked wrong.

     IDENTIFIERS RESTORE, AS OF 2026-09-19. They did not before, and the
     clinician read [DATE_1] in a signed supervision note because of it. The old
     reasoning was that a session note has no business carrying a phone number,
     so leaving the token visible made the clinician delete it. The maintainer
     overruled that: the note is going into an EHR, where this information
     belongs, and the tool's job is to keep it off the WIRE, not out of the
     record. applyScrub on the outbound path is what enforces that, and it is
     untouched. Nothing restored here has ever been seen by the model. */
  function buildIdentifierMap(text, seedCounts) {
    var counts = {};
    if (seedCounts) Object.keys(seedCounts).forEach(function (k) { counts[k] = seedCounts[k]; });
    return detectIdentifiers(text).map(function (h) {
      counts[h.type] = (counts[h.type] || 0) + 1;
      return {
        name: h.text,
        token: "[" + h.type + "_" + counts[h.type] + "]",
        identifier: true,
        kind: h.type.toLowerCase(),
        restore: true,
      };
    });
  }

  /* ─────────── Role tokens, inferred rather than asked for ───────────
   *
   * The drafting call gets its role tokens from a human: the review modal shows
   * every detected name and the clinician maps each one to a role. That is the
   * right control when the answer becomes a note somebody signs.
   *
   * The expert pass has no human in the loop by design, so the role has to be
   * inferred. It is inferred from the same signal that finds the name in the
   * first place: a role label sitting immediately before it. "client Jacob"
   * makes Jacob the Client, "mom Sarah" makes Sarah a Caregiver.
   *
   * A name with no label in front of it anywhere becomes "Person", NOT "Client".
   * Guessing Client would be the one wrong guess with teeth, because it would
   * tell the expert that a peer or a sibling is the person the programme is
   * about, and the expert would then rank its questions around the wrong human.
   * "Person" is less useful and cannot mislead, which is the correct trade on a
   * path where nothing is written down.
   */
  var ROLE_LABELS = {
    client: "Client", kiddo: "Client", learner: "Client", student: "Client",
    caregiver: "Caregiver", mom: "Caregiver", dad: "Caregiver", mother: "Caregiver",
    father: "Caregiver", guardian: "Caregiver", parent: "Caregiver",
    bt: "Technician", rbt: "Technician", technician: "Technician", tech: "Technician",
    teacher: "Teacher", sibling: "Sibling", peer: "Peer",
  };

  // { lowercased name -> canonical role } for every name that has a role label
  // directly in front of it somewhere in the text. First label wins, so a name
  // labelled once and bare later still keeps its role.
  function inferRoles(text) {
    var found = {};
    if (!text) return found;
    var labels = Object.keys(ROLE_LABELS).join("|");
    var re = new RegExp("\\b(" + labels + ")\\s+([A-Z][a-z]{1,15}(?:[\\-\u2019][A-Za-z]{1,})?)\\b", "gi");
    var m;
    while ((m = re.exec(text)) !== null) {
      /* The same "gi" trap detectNames carried, in the same file, for the same
         reason: the flag that lets the label match either case also lets [A-Z]
         match a lowercase letter, so "mom reports" filed the verb "reports" as
         a caregiver. buildRoleMap reads this, so the wrong entry renames an
         ordinary word everywhere it appears in what the expert is sent. */
      if (!TITLE_CASE.test(m[2])) continue;
      var who = m[2].toLowerCase();
      if (!found[who]) found[who] = ROLE_LABELS[m[1].toLowerCase()];
    }
    return found;
  }

  // Same {name, token} shape as the other two maps so applyScrub and restoreDeep
  // need to know nothing about where a token came from.
  function buildRoleMap(text) {
    var roles = inferRoles(text);
    var counts = {};
    return detectNames(text).map(function (name) {
      var role = roles[name.toLowerCase()] || "Person";
      counts[role] = (counts[role] || 0) + 1;
      // First of a role is bare, the rest are numbered from 2: the option the
      // maintainer picked reads "Client, Caregiver 2, Technician".
      var token = counts[role] === 1 ? role : role + " " + counts[role];
      return { name: name, token: token, role: true };
    });
  }

  /* The whole scrub, for a caller with nobody to ask.
   *
   * Identifiers go first and names second. A phone number or an address can
   * contain a capitalised word that detectNames would otherwise take for a
   * person ("1420 Maple Street"), so replacing the longer literal first means
   * the name pass never sees it.
   *
   * Returns the scrubbed text, the map needed to put the real words back, and a
   * plain summary of what went. The summary is counts and types only: it is
   * meant for telling a clinician what happened, and it must stay safe to log,
   * which the map itself is not.
   */
  function scrubForAgent(text) {
    var idMap = buildIdentifierMap(text);
    var afterIds = applyScrub(text, idMap);
    var roleMap = buildRoleMap(afterIds);
    var map = idMap.concat(roleMap);
    var removed = {};
    map.forEach(function (e) {
      var kind = e.role ? "name" : (e.token.match(/^\[([A-Z]+)_/) || [, "other"])[1].toLowerCase();
      removed[kind] = (removed[kind] || 0) + 1;
    });
    return { text: collapseRoleLabels(applyScrub(afterIds, roleMap)), map: map, removed: removed, count: map.length };
  }

  /* "client Jacob" scrubs to "client Client", which is both ugly and ambiguous:
   * a reader cannot tell whether the note named one person or two. The label
   * that told us the role has done its job by the time the token carries it, so
   * it is absorbed. Only a label sitting directly in front of the token it
   * produced is removed, so "Client played near Person" keeps every word it
   * earned. */
  function collapseRoleLabels(text) {
    var out = text;
    Object.keys(ROLE_LABELS).forEach(function (label) {
      var role = ROLE_LABELS[label];
      out = out.replace(new RegExp("\\b" + label + "\\s+(" + role + "(?:\\s\\d+)?)\\b", "gi"), "$1");
    });
    return out;
  }

  function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  function applyScrub(text, map) {
    var result = text;
    map.forEach(function (e) {
      // \b only asserts anything next to a WORD character. Names are words, so
      // wrapping them was fine; identifier literals are not - "(555) 213-4477"
      // starts with "(" and "1420 Maple Street." ends with ".", and demanding a
      // boundary there makes the replace silently match nothing. Apply each
      // boundary only on the side that actually has a word character.
      var lead = /^\w/.test(e.name) ? "\\b" : "";
      var tail = /\w$/.test(e.name) ? "\\b" : "";
      result = result.replace(new RegExp(lead + escapeRe(e.name) + tail, "gi"), e.token);
    });
    return result;
  }

  /* Recursively replace tokens back with the original names in any string value.
   *
   * LONGEST TOKEN FIRST, and that ordering is load-bearing. The role tokens are
   * "Client", "Client 2" ... "Client 12", so "Client" is a prefix of every other
   * one. Restoring in map order reaches "Client" first, rewrites the "Client"
   * inside "Client 12", and leaves a stray "12" behind for a token that can now
   * never match. Sorting by token length descending is the whole fix, and it is
   * why this is not simply a loop over the map.
   */
  /* THE MODEL DOES NOT TYPE THE TOKEN BACK THE WAY IT WAS HANDED IT.
   *
   * [[T3]] goes out and [T3] comes back. notes-scrub.js picked the double
   * bracket because it "carries no meaning for the model to act on", and that is
   * the assumption this repairs. A model reads [[...]] as a wiki link or a
   * markdown artefact and normalises the second bracket away, exactly as it
   * would anywhere else in prose.
   *
   * The literal pass below matches the whole token, so a single-bracket [T3]
   * misses every entry and rides into the note. He hit this on a sup note on
   * 2026-09-08: fourteen ordinary clinical terms reached the EHR as [T1]
   * through [T14], none of them PHI, and none of them recoverable from the note
   * once it was there.
   *
   * WHY MATCHING ON THE NUMBER IS SAFE. Nothing is substituted unless this note
   * actually issued that number. [T99] with no entry behind it stays exactly as
   * the model wrote it, so a clinician who brackets a term of their own keeps
   * it. The number is the identity, and the brackets around it are decoration
   * the model is free to mangle.
   *
   * ROLE TOKENS ARE UNTOUCHED. The index is built only from tokens shaped
   * [[Tn]], so [CLIENT] (or a saved draft's Client--1) cannot reach this even
   * when a caller passes a map that restores names, which the bench does. And
   * no role tag carries a T followed by a digit, so the tolerant patterns below
   * cannot read [TEACHER-2] or [BT] as one.
   */
  /* THE DELIMITERS A MODEL REACHES FOR. Measured 2026-09-18 by running the
     plausible reshapings of [[T3]] through this function and through the check
     in alert-budget.js that exists to catch its failures. Six of them came back
     unrestored AND unflagged: an escaped \\[T3\\], a parenthesised (T3), a bare
     T3, a hyphenated [T-3], a merged [[T3, T4]] and unicode brackets. Each one
     reaches the EHR as a token with nothing on screen saying so, which is the
     shape of the fault he hit on 2026-09-08 and reported again as intermittent.

     It is intermittent because it is the model's typing, not ours. Widening the
     shape is the only honest fix: we cannot make a model stop normalising
     brackets, and every shape we do not cover is a silent one. */
  /* WIDENED 2026-09-24: braces, angle brackets, guillemets and the rest of the
     CJK pairs. Each of them otherwise restored the word and left the delimiter
     welded to it, {Throwing}, which reads as a typo the clinician made. */
  var OPENERS = "\\[\\(\\{<\\u00AB\\u2039\\uFF08\\uFF3B\\uFF5B\\u3008\\u300A\\u300C\\u300E\\u3010\\u3014\\u301A\\uFF62";
  var CLOSERS = "\\]\\)\\}>\\u00BB\\u203A\\uFF09\\uFF3D\\uFF5D\\u3009\\u300B\\u300D\\u300F\\u3011\\u3015\\u301B\\uFF63";

  /* One T-number: optional separator between the T and its digits, because a
     model writes T-3 and T_3 as readily as T3. */
  /* WIDENED 2026-09-24: a fullwidth T or fullwidth digits, which an input
     method hands a model as readily as ASCII, a # between the T and its number,
     and the word spelled out, [Token 3], inside brackets. */
  var T_LETTER = "[Tt\\uFF34\\uFF54]";
  var DIGITS = "([0-9\\uFF10-\\uFF19]+)";
  var ONE = T_LETTER + "(?:oken)?\\s*[-_#]?\\s*" + DIGITS;

  /* THE BARE FORM, T3 with no delimiter at all. Kaleb's sup note on 2026-09-24
     came back reading "Goal: T2 (Behavior T3)" and "prompted 'T6 now'", six
     words gone from a signed note, and his ruling was that what was removed
     MUST be put back. This used to be left to the alert check, on the fear that
     a loose T3 in prose might be the clinician's own. notes-scrub.js now closes
     that at the mint: it never issues a number the intake already spells, so a
     bare T-number that matches this note's map is ours and nobody else's.

     The edges are what keep it off ordinary words. Not after a letter, digit or
     underscore (AT3, BT3, GT-3), not before one (T3a, T3B, T30), and not before
     a decimal (T3.5). The separator is a single - _ or #, never a space, so
     "at 3" and "Part 3" cannot be read as one. "Token 3" is the one spelling
     allowed a space, because the word itself is the evidence. Glued runs,
     T101T102, are read as one hit and restored all or nothing. */
  var BARE =
    "(^|[^A-Za-z0-9_\\uFF10-\\uFF19\\uFF21-\\uFF3A\\uFF41-\\uFF5A])" +
    "((?:" + T_LETTER + "(?:oken ?)?[-_#]?[0-9\\uFF10-\\uFF19]+)+)" +
    "(?![A-Za-z0-9_\\uFF10-\\uFF19\\uFF21-\\uFF3A\\uFF41-\\uFF5A]|\\.[0-9])";

  /* Fullwidth digits read as the number they spell, so T\uFF13 is T3. */
  function numberOf(digits) {
    var ascii = String(digits).replace(/[\uFF10-\uFF19]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    });
    return String(parseInt(ascii, 10));
  }

  function looseTokenRun() {
    /* An opening delimiter, optionally backslash-escaped the way markdown does
       it, then one or more T-numbers separated by commas or slashes, then a
       closing delimiter. Built per call: a /g regex at module scope carries
       lastIndex between calls and every caller of this is in a loop. */
    return new RegExp(
      "\\\\?[" + OPENERS + "]{1,2}\\s*" +
        ONE.replace("(\\d+)", "\\d+") +
        "(?:\\s*[,;/]\\s*" + ONE.replace("(\\d+)", "\\d+") + ")*" +
        "\\s*\\\\?[" + CLOSERS + "]{1,2}",
      "g",
    );
  }

  function eachNumber() { return new RegExp(ONE, "g"); }

  /* Index the map by the number the token carries. The number is the identity
     and the brackets around it are decoration, so a zero-padded T03 resolves to
     3 as well. Nothing is substituted unless THIS note issued that number, so a
     clinician who brackets a term of their own keeps it. */
  function issuedNumbers(map) {
    var byNumber = {};
    (map || []).forEach(function (e) {
      var m = /^\[\[T(\d+)\]\]$/.exec(String((e && e.token) || ""));
      if (m) byNumber[String(parseInt(m[1], 10))] = e.name;
    });
    return byNumber;
  }

  function restoreLooseOpaque(text, map) {
    var byNumber = issuedNumbers(map);
    if (!Object.keys(byNumber).length) return text;

    return String(text).replace(looseTokenRun(), function (run) {
      /* A RUN IS ALL OR NOTHING. [[T3, T99]] holds one number this note issued
         and one it did not. Rewriting half of it would leave a token inside a
         sentence that now reads as finished prose, which is the silent failure
         this whole function exists to stop. Leave the run alone and let the
         check in alert-budget.js put it in front of the technician. */
      var numbers = [];
      var m;
      var scan = eachNumber();
      while ((m = scan.exec(run)) !== null) numbers.push(numberOf(m[1]));
      if (!numbers.length) return run;
      var allIssued = numbers.every(function (n) {
        return Object.prototype.hasOwnProperty.call(byNumber, n);
      });
      if (!allIssued) return run;
      return numbers.map(function (n) { return byNumber[n]; }).join(", ");
    });
  }

  /* The bare pass, run on whatever the bracket pass left. Only a number this
     note issued is touched, so T99 and a clinician's own T-number stay put. */
  function restoreBareOpaque(text, map) {
    var byNumber = issuedNumbers(map);
    if (!Object.keys(byNumber).length) return text;
    return String(text).replace(new RegExp(BARE, "g"), function (hit, lead, tok) {
      var numbers = (tok.match(/[0-9\uFF10-\uFF19]+/g) || []).map(numberOf);
      var allIssued = numbers.length && numbers.every(function (n) {
        return Object.prototype.hasOwnProperty.call(byNumber, n);
      });
      if (!allIssued) return hit;
      return lead + numbers.map(function (n) { return byNumber[n]; }).join(", ");
    });
  }

  /* The same tolerance, for the [TYPE_N] family.
   *
   * Written for the same reason restoreLooseOpaque exists: the shape that leaves
   * the browser is not reliably the shape that comes back. A model writing prose
   * lowercases a token inside a sentence, drops the underscore, or pads the
   * brackets, and every one of those misses a literal match. The identity here is
   * the TYPE plus the NUMBER; the brackets, the case and the separator are
   * decoration.
   *
   * THE SAFETY IS THE SAME AND IT IS NOT THE REGEX. Nothing is substituted unless
   * this note actually issued that type and number. [DATE_9] in a note that minted
   * one date stays exactly as the clinician wrote it, so somebody bracketing a
   * term of their own keeps it. A permissive pattern with a closed index is safe;
   * the index is what makes it so.
   */
  /* WIDENED 2026-09-22, TO THE SAME WIDTH AS ITS SIBLING AND FOR THE SAME REASON.
     This was written to match one bracket or two, a single separator, and a
     number spelled exactly as the page spelled it. Driven against the shapes a
     model actually returns, six of eleven came back unrestored: the escaped
     \[DATE_1\], the parenthesised (DATE_1), a zero-padded [DATE_01], unicode
     brackets, a merged [DATE_1, TEL_2] run, and a doubled [[DATE_1]].

     Kaleb ruled these can never be screened off or exempted, which makes a
     stranded identifier the worse of the two families: the note reaches the EHR
     with a token where a date belongs. I had already written down that a check
     must be strictly wider than the restorer it watches, then applied it to the
     opaque family and not to this one. */
  var ONE_ID = "([A-Za-z]{2,12})\\s*[_\\s-]?\\s*(\\d+)";

  function looseIdentifierRun() {
    /* Same construction as looseTokenRun: an optionally escaped opener, one or
       more TYPE_N pairs separated by commas or slashes, an optionally escaped
       closer. Built per call, because a /g regex at module scope carries
       lastIndex between calls and every caller is in a loop. */
    var bare = ONE_ID.replace("([A-Za-z]{2,12})", "[A-Za-z]{2,12}").replace("(\\d+)", "\\d+");
    return new RegExp(
      "\\\\?[" + OPENERS + "]{1,2}\\s*" + bare +
        "(?:\\s*[,;/]\\s*" + bare + ")*" +
        "\\s*\\\\?[" + CLOSERS + "]{1,2}",
      "g",
    );
  }

  function eachIdentifier() { return new RegExp(ONE_ID, "g"); }

  /* Index by TYPE plus the number, with the number read as a number so a padded
     DATE_01 resolves to the DATE_1 this note issued. The index is the safety,
     not the pattern: nothing is substituted unless this note issued that exact
     type and number, so a clinician who writes [PLAN_2] of their own keeps it. */
  function issuedIdentifiers(map) {
    var byKey = {};
    (map || []).forEach(function (e) {
      var m = /^\[([A-Za-z]{2,12})_(\d+)\]$/.exec(String((e && e.token) || ""));
      if (m) byKey[m[1].toUpperCase() + "_" + String(parseInt(m[2], 10))] = e.name;
    });
    return byKey;
  }

  function restoreLooseIdentifier(text, map) {
    var byKey = issuedIdentifiers(map);
    if (!Object.keys(byKey).length) return text;

    return String(text).replace(looseIdentifierRun(), function (run) {
      /* A RUN IS ALL OR NOTHING, for the reason the opaque side is. A run
         holding one identifier this note issued and one it did not would, if
         half rewritten, leave a token sitting inside a sentence that now reads
         as finished prose. Leave it whole and let the check in alert-budget.js
         put it in front of the technician. */
      var keys = [];
      var m;
      var scan = eachIdentifier();
      while ((m = scan.exec(run)) !== null) {
        keys.push(m[1].toUpperCase() + "_" + String(parseInt(m[2], 10)));
      }
      if (!keys.length) return run;
      var allIssued = keys.every(function (k) {
        return Object.prototype.hasOwnProperty.call(byKey, k);
      });
      if (!allIssued) return run;
      return keys.map(function (k) { return byKey[k]; }).join(", ");
    });
  }

  /* ─────────── The words he types into the put-back table ───────────
   *
   * His ruling, 2026-09-28: the note shows his words in place of the role
   * tokens, and every review goes out DEHYDRATED. A word typed there is a real
   * name and it is in no scrub map, so nothing upstream would catch it. The
   * page keeps its own state as tokens and dehydrates what he edits; this is
   * the second lock, at the only three doors a note leaves by. Each word goes
   * back to its token wherever it stands whole.
   *
   * `list` is [{token, word}]. Longest word first, so "Mary Beth" is taken
   * before "Mary". Case-sensitive: the word is what he typed, and a case-blind
   * match would take "mom" in prose for the "Mom" he typed for [CAREGIVER]. */
  var outboundWords = [];

  /* A token already in the text is left whole. Without this a word spelled like
     a token's own letters ("CLIENT", "T1") was matched inside "[CLIENT-2]" or
     "[[T1]]" and broke it on the wire. The capture group keeps the tokens in
     the split, at the odd indexes. */
  var TOKEN_SPLIT = /(\[\[[^\]\s]+\]\]|\[[A-Z]+(?:-\d+)?\])/;

  function dehydratePlain(text, sorted) {
    var out = text;
    sorted.forEach(function (e) {
      var w = String(e.word).trim();
      var lead = /^\w/.test(w) ? "\\b" : "";
      var tail = /\w$/.test(w) ? "\\b" : "";
      out = out.split(TOKEN_SPLIT).map(function (part, i) {
        return i % 2 ? part : part.replace(new RegExp(lead + escapeRe(w) + tail, "g"), e.token);
      }).join("");
    });
    return out;
  }

  function dehydrateWords(text, list) {
    var sorted = (list || [])
      .filter(function (e) { return e && e.word && e.token && String(e.word).trim(); })
      .slice()
      .sort(function (a, b) { return String(b.word).length - String(a.word).length; });
    return dehydratePlain(String(text == null ? "" : text), sorted);
  }

  // Keys whose values are structure the Worker reads, never prose.
  var OUTBOUND_SKIP = { id: true, section: true, tool: true, type: true, role: true, cache_control: true };

  /* THE LAST NET AT EVERY MODEL DOOR, as of 2026-10-17. The callers scrub
     first (NotesScrub.review mints the tokens and keeps the put-back map), but
     the check that nothing slipped past lived in each caller, and a path that
     forgot it sent a raw date, phone or address. This runs on every string that
     leaves through outbound(), so a miss upstream is tokenised here instead of
     sent. Identifiers only: names need a human's call and stay with review().
     A token minted here is [TYPE_R1], with an R, so it can never equal one the
     engine issued (the engine's own put-back would otherwise fill it with a
     different person's number). The same literal gets the same token for the
     whole page session, so a replayed conversation is byte-stable. They are not
     restored; a clinician who sees [DATE_R1] in a draft types the date. */
  var netIssued = {};
  var netCounts = {};

  function netToken(type, literal) {
    var key = type + "|" + literal.toLowerCase();
    if (!netIssued[key]) {
      netCounts[type] = (netCounts[type] || 0) + 1;
      netIssued[key] = "[" + type + "_R" + netCounts[type] + "]";
    }
    return netIssued[key];
  }

  function tokeniseIdentifiers(text) {
    var hits = detectIdentifiers(text);
    if (!hits.length) return text;
    return applyScrub(text, hits.map(function (h) { return { name: h.text, token: netToken(h.type, h.text) }; }));
  }

  function outbound(value) {
    if (typeof value === "string") {
      return tokeniseIdentifiers(outboundWords.length ? dehydrateWords(value, outboundWords) : value);
    }
    if (Array.isArray(value)) return value.map(outbound);
    if (value && typeof value === "object") {
      var o = {};
      Object.keys(value).forEach(function (k) { o[k] = OUTBOUND_SKIP[k] ? value[k] : outbound(value[k]); });
      return o;
    }
    return value;
  }

  function setOutboundWords(list) {
    outboundWords = (Array.isArray(list) ? list : []).filter(function (e) {
      return e && typeof e.word === "string" && e.word.trim() && typeof e.token === "string" && e.token;
    }).map(function (e) { return { token: e.token, word: e.word.trim() }; });
  }

  function restoreDeep(value, map) {
    if (typeof value === "string") {
      var s = value;
      /* THE IDENTIFIER PASS RUNS BEFORE THE LITERAL ONE, AND ONLY THIS ONE DOES.
         An identifier is minted with ONE bracket, [DATE_1], so a model that
         doubles the brackets writes [[DATE_1]], which HOLDS the minted token as
         a substring. The literal pass then rewrote the inside and left the
         outside, handing the clinician [3/14/2025] with stray brackets welded to
         their date. That is worse than a miss, because a miss is visible and
         this reads as prose.

         The opaque family has no such hazard: it is minted doubled, [[T3]], so
         the literal pass matching it exactly is right, and it keeps its old
         place after the literal pass. */
      s = restoreLooseIdentifier(s, map);
      var ordered = map.slice().sort(function (a, b) { return b.token.length - a.token.length; });
      ordered.forEach(function (e) { s = s.split(e.token).join(e.name); });
      /* The literal pass still wins for names and role tokens, so a token the
         model echoed back correctly never reaches the tolerant opaque one. It
         only ever sees the survivors. */
      return restoreBareOpaque(restoreLooseOpaque(s, map), map);
    }
    if (Array.isArray(value)) return value.map(function (v) { return restoreDeep(v, map); });
    if (value && typeof value === "object") {
      var o = {};
      Object.keys(value).forEach(function (k) { o[k] = restoreDeep(value[k], map); });
      return o;
    }
    return value;
  }

  // On page load, pull server list so detectNames benefits immediately.
  if (isLoggedIn()) syncNonPii();

  // Load AI-learned algorithm overrides (public endpoint, no token needed).
  // Merges Claude-suggested stopwords/firstNames into the in-memory dictionaries.
  fetch(apiUrl("/api/scrub-config"))
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      if (!d) return;
      (d.firstNames || []).forEach(function (w) {
        if (typeof w === "string" && w) FIRST_NAMES[w.toLowerCase()] = true;
      });
      /* A stopword on FIRST_NAMES is never merged: an approval for "penny" the
         coin would otherwise send every "Penny" to the model as written.
         First names merge first, so one in this same reply counts too. */
      (d.stopwords || []).forEach(function (w) {
        if (typeof w !== "string" || !w) return;
        var wl = w.toLowerCase();
        if (FIRST_NAMES[wl] || STOPWORDS[wl]) return;
        STOPWORDS[wl] = true;
        LEARNED_STOPWORDS[wl] = true;
      });
    })
    .catch(function () {});

  window.NotesGate = {
    isLoggedIn: isLoggedIn,
    canUseTool: canUseTool,
    subscribe: subscribe,
    openLogin: openLogin,
    login: login,
    logout: logout,
    token: getToken,
    apiUrl: apiUrl,
    isAdmin: isAdmin,
    generateNote: generateNote,
    generateConversation: generateConversation,
    generateProse: generateProse,
    // The expert pass, for a caller that has already scrubbed. Resolves null on
    // every failure rather than throwing - see expertPass above for why.
    expertPass: expertPass,
    // The corrections pass. Resolves null on every failure too, and a null here
    // means the note stands as the drafting model wrote it.
    correctionsPass: correctionsPass,
    // Error rendering - callers pass the caught error, never e.message, so the
    // user-facing/internal split is applied in one place.
    displayError: displayError,
    // Certified-non-PII store - localStorage cache + KV server backing.
    nonPii: { load: loadNonPii, saveTerm: saveNonPiiTerm, clear: clearNonPii, sync: syncNonPii },
    // PII candidate capture - reports bare scrubbed words to the admin review queue.
    pii: { reportScrubbed: reportScrubbed },
    // Content-free audit / usage events. Counts and enums only, never note text.
    styleCard: { get: styleCardGet, mute: styleCardMute },
    audit: {
      emit: auditEmit,
      corrections: auditCorrections,
      voice: auditVoice,
      flush: auditFlush,
      _buffer: auditBuffer,
      _corrections: correctionBuffer,
      _voice: voiceBuffer,
    },
    /* The type-time screen list. Device-local, encrypted at rest under the
       draft key, keyed to the signed-in technician, and NEVER transmitted -
       there is no route that carries it and no route that could.

       `ready` is a getter rather than a fixed promise because the list is
       reloaded when the signed-in technician changes, and a property captured at
       export time would go on resolving against the person who left. */
    screen: {
      get ready() { return screenReady; },
      has: screenHas,
      add: screenAdd,
      remove: screenRemove,
      seen: screenSeen,
      advanceNote: screenAdvanceNote,
      clear: screenClear,
      count: function () { return screenCache ? screenCache.terms.length : 0; },
      owner: screenOwner,
      // Diagnostics. The words are the technician's own and never leave the
      // device, so a reader is safe here; it is what a future "words you have
      // cleared" list would read, and it is how a test sees the shape.
      _terms: function () { return screenCache ? screenCache.terms.slice() : []; },
      _noteCount: function () { return screenCache ? screenCache.notes : 0; },
    },
    // Local draft persistence for the note tools - keeps a clinician's typed note
    // across a page reload so a refresh (or an errant one) never loses their work.
    // Encrypted at rest (see "Draft storage" above) and hard-expired after 12h.
    // `ready` resolves once stored drafts are decrypted; the UI awaits it before
    // first render, which is what lets load() stay synchronous.
    draft: {
      ready: draftsReady,
      load: function (key) {
        var v = draftCache[key];
        return v === undefined ? null : v;
      },
      save: function (key, obj) {
        // Cache first so a reload during the async write still sees the note,
        // and so load() right after save() is consistent.
        draftCache[key] = obj;
        encryptRecord(obj).then(function (blob) {
          /* Write only if this is still the record the key holds. The encrypt
             is async, so a clear() (or a newer save) can land while it runs,
             and writing anyway would put a cleared record, a name or a note,
             back on disk for the next load to decrypt. */
          if (!blob || draftCache[key] !== obj) return;
          try { localStorage.setItem(DRAFT_PREFIX + key, blob); } catch (e) {}
        }).catch(function () {});
      },
      clear: function (key) {
        delete draftCache[key];
        try { localStorage.removeItem(DRAFT_PREFIX + key); } catch (e) {}
      },
      clearAll: clearAllDrafts,
    },
    // exposed for testing / advanced use
    _scrub: {
      detectNames: detectNames, buildNameMap: buildNameMap,
      detectIdentifiers: detectIdentifiers, buildIdentifierMap: buildIdentifierMap,
      // A POSITIVE test for a personal first name, for callers that need to gate
      // storage rather than offer a human a list to review. detectNames is
      // deliberately over-inclusive because a person adjudicates every hit; used
      // as a gate it refuses ordinary clinical prose ("Behavioral Skills",
      // "Receptive Identification") and keeps nothing.
      isFirstName: function (w) {
        return !!FIRST_NAMES[String(w || "").toLowerCase().replace(/[^a-z'\-]/g, "")];
      },
      // The program-word list, read by the spec that holds it outside FIRST_NAMES.
      programWords: function () { return Object.keys(PROGRAM_WORDS); },
      lowerOkWords: function () { return Object.keys(LOWER_OK); },
      roleCueWords: function () { return ROLE_CUE_WORDS; },
      hasEnglishWords: function () { return !!englishWords(); },
      applyScrub: applyScrub, restoreDeep: restoreDeep, dehydrateWords: dehydrateWords,
      inferRoles: inferRoles, buildRoleMap: buildRoleMap,
    },
    /* The de-identification the expert pass runs, PUBLIC rather than under
     * _scrub, because it is a supported way to call the model and not a test
     * hook. scrubForAgent(text) out, restoreDeep(findings, map) back. */
    scrubForAgent: scrubForAgent,
    /* The put-back table's words, taken back to their tokens at every model
       door (llm-call messages, expert pass, corrections pass). The engine sets
       it whenever the table changes. */
    setOutboundWords: setOutboundWords,
    /* Every string through the put-back words and the identifier net. For a
       page that posts to /api/llm-call itself (graphVA). */
    outbound: outbound,
    _json: { repair: repairModelJson },
  };
})();
