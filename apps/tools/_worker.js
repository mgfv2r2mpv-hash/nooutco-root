// Shared helpers (generated copies - canonical source in packages/shared; run
// `npm run sync:shared`). Bundled into this worker by wrangler at deploy time.
import { jsonRes, sha256Hex } from "./shared/helpers.js";
import { handleSuggest } from "./shared/suggest.js";
import { recordError, listErrors, errorFingerprint, errorRecordFields } from "./worker/error-record.js";
import { checkedWhy, checkedReasons } from "./worker/change-claims.js";
import {
  NONPII_LIVE_KEY, NONPII_SUGGEST_KEY, NONPII_BODY_MAX,
  addSuggestion, countMasked, maskedHashes, normalizeTerm, holdsFirstName,
} from "./worker/nonpii-suggest.js";

// Notes tools that can be scoped to a managed password.
const NOTES_TOOLS = ["bt", "sup", "parent", "assess", "sap", "graphva"];

// Old URL → new URL prefix mapping (specific paths before their parent prefix).
const LEGACY_PREFIXES = [
  ['/NoteDrafter/BTNotes',       '/notes/bt/'],
  ['/NoteDrafter/SupNotes',      '/notes/sup/'],
  ['/NoteDrafter/PTNotes',       '/notes/parent/'],
  ['/NoteDrafter/AssessNotes',   '/notes/assess/'],
  ['/NoteDrafter/SAPGoalsDrafter', '/notes/sap/'],
  ['/NoteDrafter',               '/'],
  ['/SessionFlow',               '/session-flow/'],
  ['/CPRAnalyzer',               '/cpr/'],
];

// Addresses that name a page rather than a prefix. /cpr/index.html is the Vite
// source entry, whose /src/ script is never deployed, so it rendered blank.
const EXACT_REDIRECTS = {
  '/cpr': '/cpr/dist/',
  '/cpr/': '/cpr/dist/',
  '/cpr/index.html': '/cpr/dist/',
};

// Each BCBA note tool has its own address, and all four share the page in
// notes/bcba/, which reads the tool from the address (notes/bcba/tool-nav.js).
// The Worker SERVES that page here instead of redirecting: until 2026-09 these
// addresses answered 301 → /notes/bcba/?tool=<id>, browsers keep a 301
// indefinitely, and redirecting ?tool= back to here would loop for anyone
// holding the old one. Old ?tool= links load normally and the page rewrites
// its own address.
const NOTE_TOOL_PATH = /^\/notes\/(sup|assess|parent|sap)\/?$/;

// The pages a Horae Zone email link opens: /account/ (sign-up code),
// /account/reopen/ (reopen token) and /account/reset/ (app PIN reset code). The code rides in the URL fragment, and a
// browser never sends the fragment to a server, so it is in no request line,
// no access log and no Referer, and this Worker never sees it. These headers
// keep the page itself from doing anything with it: no connect-src means the
// browser refuses any fetch, and only this site's own script and styles load.
// The web font tokens.css @imports is refused too, on purpose. Set here and
// not in _headers, because a _worker.js puts Pages in advanced mode, where
// _headers is never applied.
const ACCOUNT_LINK_PATH = /^\/account(\/|$)/;
const ACCOUNT_LINK_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

function withAccountLinkHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(ACCOUNT_LINK_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/* HEADERS ON EVERY RESPONSE (#141).
 *
 * apps/tools/_headers used to hold these rules, and none of them ever reached a
 * browser: a _worker.js puts Pages in advanced mode, which routes every request
 * here and never applies _headers. Measured 2026-09-04, /assets/notes-gate.js
 * came back with the platform default max-age=14400. So the Worker sets them,
 * on the way out of fetch(), for every route it answers.
 *
 * SECURITY. The same set apps/games/_headers sends. Nothing here is framed by
 * anything, so DENY costs nothing. The microphone stays allowed for this site
 * because dictation (notes/bcba/speech.js) uses it. A route that already set
 * one of these, like /account/ with its stricter policy, keeps its own value.
 */
const SITE_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=(self)",
};

/* CACHE. The note pages are made of files that MUST move together: the page
 * HTML, notes-gate.js, notes-scrub.js, engine.jsx, revision-panel.jsx and
 * notes-page.css. Cached for four hours each and independently, a browser could
 * hold any mixture of old and new after a deploy. On 2026-08-04 that produced
 * "NotesGate.generateProse is not a function" (a fresh engine.jsx against an
 * old notes-gate.js) and an unstyled routing card (fresh JSX against an old
 * stylesheet). Both files were correct on the server. The mixture was the bug.
 *
 * So anything that moves in lockstep is no-cache. That is not "download every
 * time": the browser revalidates with its ETag and gets an empty 304 when
 * nothing changed. The vendored libraries carry their version in the filename,
 * so they can be immutable, which is what keeps this cheap: the 3MB of Babel is
 * fetched once. tokens.css sits at the root, outside /assets/, and a stale one
 * is the same failure, only quieter.
 *
 * First match wins. Error responses keep the platform default. So does an HTML
 * answer under /vendor/: Pages serves the root page with a 200 for a path that
 * has no file, and caching that for a year under a library's name would break
 * the page until the version in the filename changed.
 */
const CACHE_NO_CACHE = "no-cache";
const CACHE_IMMUTABLE = "public, max-age=31536000, immutable";
const underPath = (pathname, dir) => pathname === dir || pathname.startsWith(dir + "/");
const SITE_CACHE_RULES = [
  { matches: (p) => p.startsWith("/vendor/"), value: CACHE_IMMUTABLE, notForHtml: true },
  { matches: (p) => p.startsWith("/assets/") && (p.endsWith(".js") || p.endsWith(".css")), value: CACHE_NO_CACHE },
  { matches: (p) => underPath(p, "/notes"), value: CACHE_NO_CACHE },
  { matches: (p) => underPath(p, "/admin"), value: CACHE_NO_CACHE },
  { matches: (p) => p === "/tokens.css", value: CACHE_NO_CACHE },
];

export function siteCacheControl(pathname, contentType = "") {
  const rule = SITE_CACHE_RULES.find((r) => r.matches(pathname));
  if (!rule) return null;
  if (rule.notForHtml && contentType.includes("text/html")) return null;
  return rule.value;
}

function withSiteHeaders(response, pathname) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SITE_SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  const cacheControl = response.status < 400
    ? siteCacheControl(pathname, headers.get("content-type") || "")
    : null;
  if (cacheControl) headers.set("Cache-Control", cacheControl);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  // Every response leaves through withSiteHeaders, so a route added later gets
  // the security and cache headers without having to remember them.
  async fetch(request, env, ctx) {
    const response = await routeRequest(request, env, ctx);
    return withSiteHeaders(response, new URL(request.url).pathname);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScrubLearning(env));
  },
};

// ctx only so the knowledge fetch log can be written after the response goes
// out. Nothing a clinician waits on depends on it.
async function routeRequest(request, env, ctx) {
  const url = new URL(request.url);

  // Bot Fight Mode (cannot be disabled on this plan) challenges every non-static
  // request, which breaks fetch()/XHR to /api/* - an XHR can't solve an interactive
  // challenge, so it receives challenge HTML instead of JSON. Cloudflare exempts
  // static file extensions from the challenge, so the client appends a ".js" suffix
  // to API paths (see API_SUFFIX in notes-gate.js). Strip it here so routing is
  // unchanged. REMOVE this and API_SUFFIX once the edge stops challenging /api/*.
  if (url.pathname.startsWith("/api/") && url.pathname.endsWith(".js")) {
    url.pathname = url.pathname.slice(0, -3);
  }

  // Password login - returns a signed session token that unlocks Generate Note
  if (url.pathname === "/api/login" && request.method === "POST") {
    return handleLogin(request, env);
  }

  // API proxy endpoint for LLM calls (server-side key, requires a session token)
  if (url.pathname === "/api/llm-call" && request.method === "POST") {
    return handleLlmCall(request, env);
  }

  // The expert pass: reads a scrubbed intake and returns findings. It never
  // writes a note, and its response schema is fixed in the Worker.
  if (url.pathname === "/api/expert-pass" && request.method === "POST") {
    return handleExpertPass(request, env, ctx);
  }

  // The oracle: keep talking to the expert about a pass it already returned.
  // Admin only, and it never writes a note either.
  if (url.pathname === "/api/expert-chat" && request.method === "POST") {
    return handleExpertChat(request, env);
  }

  // The corrections pass: reads the DRAFT and returns it as the handout says
  // it should read. It is the one route here that writes into a note, so
  // every difference it returns is marked in the browser rather than applied
  // out of sight.
  if (url.pathname === "/api/corrections-pass" && request.method === "POST") {
    return handleCorrections(request, env);
  }

  // Research: the expert reads a fixed list of sources before it answers.
  // Admin only, a larger model than everything else here, and it writes
  // nothing - the report is something he argues with, not a rule.
  if (url.pathname === "/api/expert-research" && request.method === "POST") {
    return handleExpertResearch(request, env);
  }

  // The knowledge store, for the console on the admin page. Admin only, and
  // the browser names an operation rather than an upstream path.
  if (url.pathname === "/api/expert-knowledge") {
    return handleExpertKnowledge(request, env);
  }

  // Admin-only CRUD for managed access passwords (GET/POST/PATCH/DELETE)
  if (url.pathname === "/api/admin/passwords") {
    return handleAdminPasswords(request, env);
  }

  if (url.pathname === "/api/nonpii") {
    return handleNonPii(request, env);
  }

  // Hashes of words that went out masked, counted against suggestions only.
  if (url.pathname === "/api/nonpii/masked" && request.method === "POST") {
    return handleNonPiiMasked(request, env, ctx);
  }

  if (url.pathname === "/api/error-report" && request.method === "POST") {
    return handleErrorReport(request, env);
  }

  if (url.pathname === "/api/report-error" && request.method === "POST") {
    return handleUserReport(request, env);
  }

  if (url.pathname === "/api/suggest" && request.method === "POST") {
    return handleSuggest(request, env);
  }

  // Public endpoint - returns learned stopwords/firstNames (generic vocab, not PHI)
  if (url.pathname === "/api/scrub-config" && request.method === "GET") {
    return handleScrubConfig(request, env);
  }

  // Admin-only: manage problem strings queue for next nightly learning run
  if (url.pathname === "/api/admin/scrub-learn") {
    return handleScrubLearn(request, env);
  }

  // Admin-only: view current scrub override state
  if (url.pathname === "/api/admin/scrub-overrides" && request.method === "GET") {
    return handleScrubOverrides(request, env);
  }

  // Admin-only: review queue - list pending AI suggestions, approve/reject
  if (url.pathname === "/api/admin/scrub-suggestions") {
    return handleScrubSuggestions(request, env);
  }

  // Trigger the learning run - admin token OR CRON_SECRET (for the scheduled GitHub Action)
  if (url.pathname === "/api/admin/scrub-run" && request.method === "POST") {
    return handleScrubRun(request, env);
  }

  // Any authenticated user: silently report bare scrubbed words (no context, no
  // linkage) into the PII review queue. PHI-safe vocabulary capture only.
  if (url.pathname === "/api/scrub-report" && request.method === "POST") {
    return handleScrubReport(request, env);
  }

  // Any authenticated user: content-free audit / usage events.
  if (url.pathname === "/api/audit" && request.method === "POST") {
    return handleAudit(request, env);
  }

  // The technician's own learned style card. The browser talks to us, never
  // to the profile Worker - see profileFetch.
  if (url.pathname === "/api/style-card" && request.method === "GET") {
    return handleStyleCard(request, env);
  }
  if (url.pathname === "/api/style-card/mute" && request.method === "POST") {
    return handleStyleCardMute(request, env);
  }

  // Admin-only: anonymised, cohort-level view of what the tool has learned
  // across technicians. Names nobody - see handleInsights in the profile app.
  if (url.pathname === "/api/admin/style-insights" && request.method === "GET") {
    return handleStyleInsights(request, env);
  }

  // Admin-only: read back the house voice block that is currently live.
  if (url.pathname === "/api/admin/voice-block" && request.method === "GET") {
    return handleVoiceBlockRead(request, env);
  }

  // Admin-only: read back who the slice 6 voice read is switched on for.
  if (url.pathname === "/api/admin/voice-read" && request.method === "GET") {
    return handleVoiceReadSwitchRead(request, env);
  }

  // Admin-only: file a ticket stub from inside the site as an Idea Draft card
  // in the Work database in Notion. See handleTicket.
  if (url.pathname === "/api/admin/ticket" && request.method === "POST") {
    return handleTicket(request, env);
  }

  // Admin-only: the supervisor view of individual technician profiles, and
  // removing a rule that is not in line with policy. See handleProfileAdmin.
  if (url.pathname.startsWith("/api/admin/profile/")) {
    return handleProfileAdmin(request, env, url);
  }

  // Admin-only: the durable record of production errors (issue #152), newest
  // first, counts per day per fingerprint, no message text.
  if (url.pathname === "/api/admin/errors" && request.method === "GET") {
    return handleErrorRecord(request, env, url);
  }

  // Admin-only: review queue for tech-submitted PII/non-PII candidate terms
  if (url.pathname === "/api/admin/term-queue") {
    return handleTermQueue(request, env);
  }

  // Admin-only: directly curate (add/remove) a live PII or non-PII term
  if (url.pathname === "/api/admin/terms") {
    return handleTerms(request, env);
  }

  // Weekly term digest - admin token OR CRON_SECRET (the Friday GitHub Action)
  if (url.pathname === "/api/admin/term-digest" && request.method === "POST") {
    return handleTermDigest(request, env);
  }

  const exact = EXACT_REDIRECTS[url.pathname];
  if (exact) {
    return Response.redirect(new URL(exact + url.search, request.url).href, 301);
  }

  for (const [old, next] of LEGACY_PREFIXES) {
    if (url.pathname === old || url.pathname.startsWith(old + '/')) {
      // Targets with a query string are exact destinations - don't append the rest.
      const rest = next.includes('?') ? '' : url.pathname.slice(old.length).replace(/^\//, '');
      return Response.redirect(new URL(next + rest, request.url).href, 301);
    }
  }

  if (ACCOUNT_LINK_PATH.test(url.pathname)) {
    return withAccountLinkHeaders(await env.ASSETS.fetch(request));
  }

  const assetRequest = NOTE_TOOL_PATH.test(url.pathname)
    ? new Request(new URL("/notes/bcba/", request.url), request)
    : request;
  const response = await env.ASSETS.fetch(assetRequest);

  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("text/html")) {
    return response;
  }

  const secret = (env.ADMIN_SECRET ?? "").trim();
  const hash = await sha256Hex(secret);
  let html = await response.text();
  html = html.replace(
    /const ADMIN_SECRET_HASH = "[a-f0-9]{64}";/g,
    `const ADMIN_SECRET_HASH = "${hash}";`
  );

  const headers = new Headers(response.headers);
  headers.delete("content-length");

  return new Response(html, { status: response.status, headers });
}

// Repeats of an identical tool+message are counted rather than emailed. The
// first mails immediately; after that only these thresholds do, each carrying
// the running count. A single email cannot report a count that has not happened
// yet, so frequency arrives by escalation instead of by delaying the first
// alert - which matters because the clinician is told to make contact if it
// happens again, and the plain dedupe would have discarded exactly that repeat.
const ERROR_ESCALATE_AT = [5, 25, 100];

// Email an operational error to the admin, so failures are seen even if no user
// reports them. Bounded against flooding by (a) a per-message occurrence counter
// that only mails at the escalation thresholds and (b) a global hourly budget.
// `context` feeds the durable record only: { request, status, error, code,
// noteTool }. Never throws.
async function notifyError(env, tool, message, meta, diagnostics, context = {}) {
  try {
    const msg = (message || "").toString().slice(0, 2000);
    if (!msg) return;
    // Counted on every occurrence, before the email throttle and whether or
    // not email is configured, so the morning review sees the real number
    // (issue #152). The record is structure only, never the message, the
    // diagnostics bag or anything typed: see worker/error-record.js.
    const fields = errorRecordFields({ tool, meta, diagnostics, context, env });
    await recordError(env.SUGGEST_DUPES, sha256Hex, { fields });
    if (!env.RESEND_API_KEY) return;

    let occurrence = 1;
    if (env.SUGGEST_DUPES) {
      // Per-message occurrence count, on a one-hour sliding window.
      const dedupeKey = "errmail:" + (await sha256Hex((tool || "") + "|" + msg));
      occurrence = parseInt((await env.SUGGEST_DUPES.get(dedupeKey)) || "0", 10) + 1;
      await env.SUGGEST_DUPES.put(dedupeKey, String(occurrence), { expirationTtl: 3600 });
      if (occurrence > 1 && !ERROR_ESCALATE_AT.includes(occurrence)) return;

      // Global hourly budget so a flood of distinct messages can't email-bomb.
      const hour = new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
      const budgetKey = "errmail:budget:" + hour;
      const used = parseInt((await env.SUGGEST_DUPES.get(budgetKey)) || "0", 10);
      if (used >= 30) return;
      await env.SUGGEST_DUPES.put(budgetKey, String(used + 1), { expirationTtl: 3600 });
    }

    const toEmail = env.SUGGEST_TO_EMAIL || "feedback@nooutco.me";
    const diagLines = diagnostics
      ? Object.keys(diagnostics).map((k) => `  ${k}: ${diagnostics[k]}`)
      : [];
    const text = [
      `Tool: ${tool || "(unknown)"}`,
      `Time: ${new Date().toISOString()}`,
      occurrence > 1 ? `Occurrences: ${occurrence} in the past hour` : `Occurrences: 1 (first this hour)`,
      `Fingerprint: ${await errorFingerprint(sha256Hex, fields)} (the admin error record counts it by this)`,
      meta ? `Context: ${meta}` : null,
      ``,
      `Error:`,
      msg,
      diagLines.length ? `\nDiagnostics (structural only - no note content):` : null,
      ...diagLines,
    ].filter((l) => l !== null).join("\n");
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.RESEND_API_KEY}` },
      body: JSON.stringify({
        from: "No Outcome ABA <noreply@nooutco.me>",
        to: [toEmail],
        subject: `[Error${occurrence > 1 ? ` ×${occurrence}` : ""}] ${tool || "notes"} - ${msg.slice(0, 60)}`,
        text,
      }),
    });
  } catch (e) {
    // Reporting must never break the request path.
    console.error("notifyError failed:", e && e.message ? e.message : "unknown");
  }
}

// GET /api/admin/errors?days=7. Admin token only. The record holds no message
// text, so it is safe to show in the admin console as is.
async function handleErrorRecord(request, env, url) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const payload = secret ? await readToken(token, secret) : null;
  if (!payload || payload.role !== "admin") return jsonRes(401, { error: "Admin access required." });
  if (!env.SUGGEST_DUPES) return jsonRes(503, { error: "Storage not configured." });
  return jsonRes(200, await listErrors(env.SUGGEST_DUPES, { days: url.searchParams.get("days") }));
}

// Client-reported error. A valid session token is optional: authenticated reports
// (generation failures) are trusted; tokenless reports (e.g. login-stage failures,
// where the user has no token yet) are still accepted but bounded by notifyError's
// dedupe + hourly budget so the open path can't be abused to flood email.
async function handleErrorReport(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const authed = !!secret && (await verifyToken(token, secret));

  let body;
  try { body = await request.json(); }
  catch { return jsonRes(400, { error: "Invalid request." }); }

  const { message, tool, diagnostics } = body;
  if (!message) return jsonRes(400, { error: "Missing message." });

  await notifyError(
    env,
    tool || "notes",
    message,
    authed ? "client (authenticated)" : "client (unauthenticated)",
    sanitizeDiagnostics(diagnostics),
    { request }
  );
  return jsonRes(200, { ok: true });
}

// PRIVACY: the diagnostics bag comes from the browser and is echoed into an
// email, so it is whitelisted rather than trusted - known keys only, scalars
// only, each capped. Every permitted key is structural (stop reason, lengths,
// parser position); none can carry note content.
const DIAGNOSTIC_KEYS = [
  "stage", "status", "model", "stopReason",
  "rawChars", "sliceChars", "outputTokens", "braceMatch", "parseError",
  // Recovery outcome: whether the escape-repair pass salvaged the draft, and
  // whether a resample was spent. Both are needed to tell a model that is
  // mis-serializing (repaired/retried, clinician saw nothing) apart from one
  // that defeated both recoveries.
  "repaired", "retried",
  // Which contracted sections the model omitted. Schema key names, not content.
  "missingKeys",
];

function sanitizeDiagnostics(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const out = {};
  for (const k of DIAGNOSTIC_KEYS) {
    const v = d[k];
    if (v === null || v === undefined || v === "") continue;
    if (typeof v === "object") continue;
    out[k] = String(v).slice(0, 200);
  }
  return Object.keys(out).length ? out : null;
}

// User-initiated error report from the floating ⚠️ button on tool pages.
// Unlike notifyError(), this is never silently dropped - no hourly budget cap.
// Dedup prevents the same report being submitted twice within 24 hours.
async function handleUserReport(request, env) {
  const MIN_CHARS = 10;

  let body;
  try { body = await request.json(); }
  catch { return jsonRes(400, { error: "Invalid request." }); }

  const { message, tool, replyTo } = body;
  const msg = (message || "").trim();

  if (msg.length < MIN_CHARS) {
    return jsonRes(400, { error: `Please describe the error (at least ${MIN_CHARS} characters).` });
  }

  if (env.SUGGEST_DUPES) {
    const dedupeKey = "userreport:" + (await sha256Hex((tool || "") + "|" + msg.toLowerCase()));
    if (await env.SUGGEST_DUPES.get(dedupeKey)) {
      return jsonRes(409, { error: "Already reported." });
    }
  }

  if (!env.RESEND_API_KEY) {
    return jsonRes(503, { error: "Email delivery not configured." });
  }

  const toEmail = env.SUGGEST_TO_EMAIL || "feedback@nooutco.me";
  const subject = `[⚠️ Error Report] ${tool || "App"}: ${msg.slice(0, 60)}${msg.length > 60 ? "…" : ""}`;
  const lines = [
    `Tool: ${tool || "(unknown)"}`,
    `Time: ${new Date().toISOString()}`,
    ``,
    msg,
    replyTo ? `\nReply to: ${replyTo.trim()}` : null,
  ].filter(l => l !== null);

  const resendBody = {
    from: "No Outcome ABA <noreply@nooutco.me>",
    to: [toEmail],
    subject,
    text: lines.join("\n"),
  };
  if (replyTo) resendBody.reply_to = [replyTo.trim()];

  const sendResp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(resendBody),
  });

  if (!sendResp.ok) {
    const err = await sendResp.json().catch(() => ({}));
    console.error("handleUserReport Resend error", sendResp.status, err);
    return jsonRes(502, { error: "Send failed. Please try again." });
  }

  if (env.SUGGEST_DUPES) {
    const dedupeKey = "userreport:" + (await sha256Hex((tool || "") + "|" + msg.toLowerCase()));
    await env.SUGGEST_DUPES.put(dedupeKey, "1", { expirationTtl: 60 * 60 * 24 });
  }

  return jsonRes(200, { ok: true });
}

// Validate a password and issue a signed session token.
// Two tiers: the ADMIN_SECRET (role "admin", also unlocks the passwords admin)
// and managed access passwords in the API_PASSWORDS KV (role "user", Generate
// Note only). The token is an HMAC over {exp, role[, kid]} signed with
// ADMIN_SECRET, so rotating the secret invalidates every outstanding token.
async function handleLogin(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return jsonRes(400, { error: "Invalid request." }); }

  const secret = (env.ADMIN_SECRET ?? "").trim();
  const password = (body.password ?? "").trim();

  if (!secret) {
    await notifyError(env, "login", "Login is not configured (ADMIN_SECRET missing).", null, null,
      { request, status: 503, code: "not_configured" });
    return jsonRes(503, { error: "Login is not configured." });
  }
  if (!password) return jsonRes(401, { error: "Incorrect password." });

  try {
    // Turnstile bot check - enforced only when TURNSTILE_SECRET is configured. It runs
    // before any password comparison so /api/login can be safely exempted from
    // Cloudflare's edge bot challenge (which otherwise blocks the fetch outright).
    const turnstileSecret = (env.TURNSTILE_SECRET ?? "").trim();
    if (turnstileSecret) {
      const ok = await verifyTurnstile(
        turnstileSecret,
        (body.turnstileToken ?? "").trim(),
        request.headers.get("CF-Connecting-IP") || ""
      );
      if (!ok) return jsonRes(403, { error: "Verification failed.\nPlease complete the check and retry." });
    }

    const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;

    // Admin password - full access including the API Passwords admin screen.
    if (password === secret) {
      const token = await signToken({ exp, role: "admin" }, secret);
      return jsonRes(200, { token, role: "admin" });
    }

    // Managed access passwords (API_PASSWORDS KV) - scoped to specific tools.
    if (env.API_PASSWORDS) {
      const rec = await findPassword(env.API_PASSWORDS, password);
      if (rec && rec.active) {
        const tools = Array.isArray(rec.tools) ? rec.tools : [];
        const token = await signToken({ exp, role: "user", kid: rec.id, tools }, secret);
        return jsonRes(200, { token, role: "user", tools });
      }
    }

    return jsonRes(401, { error: "Incorrect password." });
  } catch (err) {
    // Unexpected failure (KV, crypto, Turnstile siteverify) - email the admin; a
    // wrong password returns 401 above and is intentionally NOT reported.
    await notifyError(env, "login", err && err.message ? err.message : "Unknown login error.", null, null,
      { request, status: 500, error: err, code: "unhandled" });
    return jsonRes(500, { error: "Login failed: server error.\nTry again." });
  }
}

// Verify a Cloudflare Turnstile token via siteverify. Returns true only on success.
async function verifyTurnstile(secret, token, ip) {
  if (!token) return false;
  try {
    const form = new URLSearchParams();
    form.append("secret", secret);
    form.append("response", token);
    if (ip) form.append("remoteip", ip);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    const data = await res.json().catch(() => ({}));
    return !!data.success;
  } catch {
    return false;
  }
}

// What a logged-in browser may ask /api/llm-call for (Kaleb, 14 Oct 2026: Haiku
// and Sonnet only, 4000 output tokens, a prompt size cap). The graph reader
// asks for 8000 because a graph's data returns as JSON that a shorter limit
// would cut off, so that one tool has its own ceiling. Admin keeps the scope
// bypass but not these limits.
const LLM_DEFAULT_MODEL = "claude-haiku-4-5-20251001";
const LLM_MODELS = new Set([LLM_DEFAULT_MODEL, "claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-5"]);
const LLM_DEFAULT_MAX_TOKENS = 3000;
const LLM_MAX_TOKENS_CAP = 4000;
const LLM_MAX_TOKENS_BY_TOOL = Object.freeze({ graphva: 8000 });
const LLM_MAX_PROMPT_CHARS = 100000;

function llmLimits(body) {
  const { systemPrompt, userPrompt, system, messages, model, maxTokens, tool } = body;
  if (model && !LLM_MODELS.has(model)) return { error: "That model is not available." };
  const chars = (typeof systemPrompt === "string" ? systemPrompt.length : 0)
    + (typeof userPrompt === "string" ? userPrompt.length : 0)
    + (typeof system === "string" ? system.length : 0)
    + (Array.isArray(messages)
      ? messages.reduce((n, m) => n + (m && typeof m.content === "string" ? m.content.length : 0), 0)
      : 0);
  if (chars > LLM_MAX_PROMPT_CHARS) return { error: "Prompt is too long.", status: 413 };
  const cap = LLM_MAX_TOKENS_BY_TOOL[tool] || LLM_MAX_TOKENS_CAP;
  const wanted = Number(maxTokens);
  const tokens = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.floor(wanted), cap) : LLM_DEFAULT_MAX_TOKENS;
  return { model: model || LLM_DEFAULT_MODEL, maxTokens: tokens };
}

async function handleLlmCall(request, env) {
  // Read in the catch below, so the error record can name the note tool. The
  // record checks it against the tool list; nothing else of the body is kept.
  let noteTool = null;
  try {
    const secret = (env.ADMIN_SECRET ?? "").trim();
    const auth = request.headers.get("Authorization") || "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const payload = secret ? await readToken(token, secret) : null;

    if (!payload) {
      return jsonRes(401, { error: "Not logged in. Please log in to generate a note." });
    }

    const body = await request.json();
    const { systemPrompt, userPrompt, system, messages, model, maxTokens, tool } = body;
    noteTool = tool;
    const limits = llmLimits(body);
    if (limits.error) return jsonRes(limits.status || 400, { error: limits.error });
    // The schema comes from the browser, so it is shape-checked rather than
    // forwarded verbatim - this is a field we hand to the upstream API.
    const outputConfig = sanitizeOutputConfig(body.output_config);
    if (body.output_config && !outputConfig) {
      return jsonRes(400, { error: "Invalid output_config." });
    }

    // For a migrated tool the system prompt is fetched, never accepted. See
    // SERVER_PROMPT_TOOLS above for why a stale caller is refused rather than
    // corrected.
    let convSystem = system;
    const wantsServerPrompt = serverPromptRequest(body, tool);
    if (wantsServerPrompt.serverSide) {
      if (wantsServerPrompt.error) return jsonRes(400, { error: wantsServerPrompt.error });
      const promptKey = promptKeyFor(tool, wantsServerPrompt.kind);
      const base = await promptForTool(env, promptKey);
      if (!base) {
        // Deliberately not a fallback. A note is worth more than a note written
        // to an unknown prompt, and the clinician is told nothing was sent.
        await notifyError(env, "prompt-api", "no prompt available for key " + promptKey, null, null,
          { request, status: 503, code: "prompt_unavailable", noteTool: tool });
        return jsonRes(503, {
          error: "Prompt service unavailable.\nNote not drafted; nothing sent to the model.",
        });
      }
      convSystem = composeServerSystem(base, wantsServerPrompt.suffix);
    }
    // Two accepted shapes: legacy single-shot {systemPrompt, userPrompt}, or a
    // conversation {system, messages} for the multi-turn revision flow.
    const isConversation = typeof convSystem === "string" && Array.isArray(messages);
    if (!isConversation && (!systemPrompt || !userPrompt)) {
      return jsonRes(400, { error: "Missing required fields: systemPrompt+userPrompt or system+messages" });
    }
    if (isConversation) {
      const err = validateConversation(convSystem, messages);
      if (err) return jsonRes(400, { error: err });
    }
    // Images ride the single-shot path only. Rejecting rather than ignoring
    // them on the conversation path keeps a caller from believing an image was
    // read when it was silently dropped.
    const imageResult = sanitizeImages(body.images);
    if (!imageResult.ok) return jsonRes(400, { error: imageResult.error });
    if (isConversation && imageResult.images.length) {
      return jsonRes(400, { error: "Images are supported on the single-shot path only." });
    }

    // Managed passwords: re-check the KV every call for instant revocation AND
    // per-tool scope enforcement. Admin bypasses scope. A scoped login that
    // names no tool is refused, not waved through: every page and script that
    // calls this route sends `tool`, so leaving it out was only ever a way past
    // the scope, the same check expert-pass and corrections-pass already make.
    if (payload.role !== "admin") {
      const rec = env.API_PASSWORDS ? await getPasswordRecord(env.API_PASSWORDS, payload.kid) : null;
      if (!rec || !rec.active) return jsonRes(401, { error: "Access revoked. Please log in again." });
      if (!tool || !rec.tools.includes(tool)) {
        return jsonRes(403, { error: "This login does not include this tool." });
      }
    }

    const apiKey = (env.ANTHROPIC_API_KEY ?? "").trim();
    if (!apiKey) return jsonRes(503, { error: "Server API key is not configured." });

    // Append the house voice, server-side, so the rules never reach a browser.
    // An unlisted tool, or any failure reading the block, leaves the prompt
    // exactly as it arrived.
    const voice = await getVoiceBlock(env);
    const advisory = { wantsRecommendation: body.want_opinions === true };
    let sys = composeVoice(isConversation ? convSystem : systemPrompt, voice, tool, advisory);
    // His clinical judgement, only where the caller explicitly asked for a
    // recommendation. Ruling 2: an opinion never fills a silence in the input.
    sys = composeOpinions(sys, voice, tool, advisory);

    const llmResponse = isConversation
      ? await callAnthropicConversation(
          apiKey, sys, messages, limits.model, limits.maxTokens, outputConfig
        )
      : await callAnthropicApi(
          apiKey, sys, userPrompt, limits.model, limits.maxTokens, outputConfig,
          imageResult.images
        );
    return jsonRes(200, llmResponse);
  } catch (error) {
    // PRIVACY: never log the request body, systemPrompt, or userPrompt. The client
    // de-identifies (scrubs names to role tokens) before sending, and we keep it that
    // way - log only the error message, never prompt content.
    const m = error && error.message ? error.message : "unknown";
    console.error("LLM call error:", m);
    await notifyError(env, "llm-call", m, null, null, { request, status: 500, error, code: "unhandled", noteTool });
    return jsonRes(500, { error: error.message || "Internal server error" });
  }
}

/* ── The expert pass ──────────────────────────────────────────────────────
 *
 * WHAT IT IS. One call that reads a scrubbed intake with the ABA glossary and
 * the mentalism lexicon in front of it, and returns three lists: what the
 * abbreviations mean, which constructions are mentalistic and what to do with
 * each, and what the note most needs, ranked.
 *
 * WHY IT IS A ROUTE OF ITS OWN RATHER THAN A TOOL ON /api/llm-call. Three
 * things about it are the Worker's to decide rather than the browser's. The
 * response schema is fixed here, so the pass cannot be asked for a different
 * shape by whoever is calling. The house voice and his stored opinions are NOT
 * composed in, because this call returns findings rather than prose and a voice
 * card would only teach it to write them prettily. And it is a read: it never
 * drafts, never revises, and nothing it returns is applied to a note by this
 * Worker.
 *
 * IT RUNS BESIDE THE EXISTING LOOP, NOT INSIDE IT. The browser still drives.
 * The point of this phase is to find out whether the expert beats the hint
 * catalog - eight fixed codes per tool, which between them cannot say "you
 * wrote 'he wanted attention', and that is a function claim" - before any of
 * the loop is rewritten around it.
 *
 * PRIVACY. The intake arrives de-identified: NotesGate.scrubForAgent() replaces
 * identifiers and names with role tokens in the browser before send, and the
 * caller restores the real words into the findings on the way back, so they
 * never make the trip. Nothing here logs the intake, and the prompt store this
 * fetches from never sees it at all.
 *
 * Where that differs from the drafting call, and why. Drafting shows the
 * clinician every detected name and asks them to map each one, because a
 * mis-mapped role there is written into a note somebody signs. This route
 * writes nothing, so it scrubs automatically and reports what it took
 * afterwards rather than asking first. The role behind an unlabelled name is
 * "Person" and never "Client": a wrong Client would tell the expert that the
 * wrong human is the one the programme is about.
 *
 * This comment described a control that did not exist until 2026-08-24. The
 * route was written expecting a scrubbed intake and its only caller sent the
 * raw textarea. If you are adding a caller, it scrubs too, or this comment goes
 * back to being a lie.
 *
 * THE SECOND CALLER, from 2026-08-25, is the note pages themselves: the engine
 * runs this beside the drafting turn on the same intake, so the expert's
 * reading and the hint catalog's can be read against each other on one note.
 * It scrubs, but it scrubs EARLIER and by a different route, and the difference
 * is worth knowing before anyone reconciles the two.
 *
 * The bench scrubs at the moment it calls, with scrubForAgent(), and restores
 * the clinician's real words into the findings before drawing them. The note
 * page has already scrubbed: NotesScrub.review() ran before the drafting call
 * and put a role token in place of every name, and that token is what the
 * clinician wants LEFT IN - it is what they paste into their EHR. So the note
 * page restores nothing, and the expert's quotes match the note's own wording
 * rather than the clinician's typing. Both send a de-identified intake, which
 * is the only thing this route is entitled to assume.
 */

/* The intake is bounded by MAX_MESSAGE_CHARS rather than by a number of its
   own, because it is the same clinician typing the same session that a
   conversation message carries. It is read inside the functions below rather
   than aliased to a const up here: this block sits above that declaration in
   the file, and a top-level alias would be a ReferenceError at module load,
   which in a Worker means the whole thing refuses to boot. */
// Section ids for the enum. A generous ceiling on a list that is really five to
// twenty, so a malformed caller fails here rather than at the upstream API.
const MAX_EXPERT_SECTIONS = 40;
const MAX_SECTION_ID_CHARS = 60;
// Sits above what a real note produces, and exists only so a runaway response
// cannot hand the browser a thousand hints. The same reasoning as HINT_CEILING
// in note-tools-util.js, and deliberately the same number.
const EXPERT_HINT_CEILING = 24;
/* THE SAME MODEL THE CATALOG RUNS ON, and that is the whole reason it is
   pinned here rather than taken from the request. The question this phase asks
   is whether the KNOWLEDGE beats the catalog. Letting the expert run on a
   larger model would answer a different question and answer it flatteringly. */
const EXPERT_MODEL = "claude-haiku-4-5-20251001";
const EXPERT_MAX_TOKENS = 4000;

export function expertLimits() {
  return {
    intakeChars: MAX_MESSAGE_CHARS,
    sections: MAX_EXPERT_SECTIONS,
    sectionIdChars: MAX_SECTION_ID_CHARS,
    hintCeiling: EXPERT_HINT_CEILING,
    model: EXPERT_MODEL,
  };
}

/* A finding about the note as a whole rather than any one section. Same string
   the browser's hint channel uses, because a technician reading two channels
   should not meet two names for the same idea. */
const EXPERT_WHOLE_NOTE = "note";

/* Validate and normalize the request. Pure, and exported, so the shape rules
   are tested directly rather than inferred from a 400. */
export function expertPassRequest(body) {
  const b = body || {};
  const tool = typeof b.tool === "string" ? b.tool : "";
  if (!tool) return { error: "Missing tool." };

  const intake = typeof b.intake === "string" ? b.intake : "";
  if (!intake.trim()) return { error: "Missing intake." };
  if (intake.length > MAX_MESSAGE_CHARS) {
    return { error: "Intake too long." };
  }

  // Absent means the tool has no sections and every finding is about the note.
  const raw = b.sections;
  if (raw !== undefined && !Array.isArray(raw)) return { error: "Section list unreadable." };
  const list = Array.isArray(raw) ? raw : [];
  if (list.length > MAX_EXPERT_SECTIONS) return { error: "Too many sections." };
  const sections = [];
  for (const s of list) {
    if (typeof s !== "string" || !s || s.length > MAX_SECTION_ID_CHARS) {
      return { error: "Each section must be a short string id." };
    }
    // Ids, not prose. This value goes into a schema enum that reaches the
    // upstream API, so it is checked rather than trusted.
    if (!/^[A-Za-z0-9_-]+$/.test(s)) return { error: "A section id has characters that are not allowed." };
    // "note" is added by the schema builder. Passing it too would put the same
    // value in the enum twice.
    if (s === EXPERT_WHOLE_NOTE) continue;
    if (sections.indexOf(s) === -1) sections.push(s);
  }
  return { tool, intake, sections };
}

/* The response schema. Built here rather than accepted from the browser, which
   is the difference between this route and /api/llm-call: the pass has one
   shape and no caller gets to ask for another.

   The descriptions are thin ON PURPOSE. What each field means is in the expert
   prompt, which is composed in the store and reaches this call whole, so a
   second copy here would be a second place to keep in step. Compare the hint
   schema in note-tools-util.js, where the descriptions carry the meaning
   because BT's prompt is server-side and the schema is the only channel left. */
export function expertSchema(sections, withLookup) {
  const list = Array.isArray(sections) ? sections : [];
  /* `used` exists ONLY when the lookup tool is on the call. When the tool is
     on, the field is REQUIRED, because a model that may omit it turns "changed
     nothing" and "did not answer" into the same silence, and that silence is
     what elevation would have to read.

     The parameter survives although every caller now passes true. It was the
     switch that kept the pass byte-identical to the five note tools before the
     store existed; since the glossary split there is always something to look
     up, so the tool is always on. Keeping the parameter keeps the two shapes
     testable side by side, which is the only place the older one still runs. */
  const used = withLookup
    ? {
        used: {
          type: "array",
          items: { type: "string" },
          description:
            "Ids from knowledge_lookup whose text actually changed what you wrote above. " +
            "Not everything you fetched. Empty is a real answer.",
        },
      }
    : null;
  return {
    type: "object",
    additionalProperties: false,
    required: used ? ["terms", "register", "hints", "used"] : ["terms", "register", "hints"],
    properties: {
      ...(used || {}),
      terms: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["token", "reading", "status", "why"],
          properties: {
            token: { type: "string", description: "The abbreviation as it appears in the intake." },
            reading: { type: "string", description: "The expansion you are using. Empty when the status is unknown." },
            status: { type: "string", enum: ["resolved", "ambiguous", "unknown"] },
            why: { type: "string" },
          },
        },
      },
      register: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["quote", "action", "why", "move"],
          properties: {
            quote: { type: "string", description: "The clinician's own words, verbatim from the intake." },
            action: { type: "string", enum: ["reframe", "ask", "remove", "keep"] },
            why: { type: "string" },
            move: { type: "string", description: "The replacement sentence, or the exact question to ask." },
          },
        },
      },
      hints: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["section", "rank", "kind", "ask", "why"],
          properties: {
            section: { type: "string", enum: list.concat([EXPERT_WHOLE_NOTE]) },
            rank: { type: "integer" },
            kind: { type: "string", enum: ["blocks-claim", "thin", "register"] },
            ask: { type: "string" },
            why: { type: "string" },
          },
        },
      },
    },
  };
}

/* Order the hints, then cap. The order is the model's own and the cap is a
   backstop, which is the lesson from the catalog channel: a bare slice on an
   unordered list throws away whatever happened to arrive last, and calls it a
   priority. Ties break on emission order so the result is stable whatever the
   engine's sort does with equal keys. */
export function orderExpertHints(raw) {
  if (!Array.isArray(raw)) return { hints: [], dropped: 0 };
  const ranked = raw
    .map((h, i) => ({ h, i, rank: typeof h.rank === "number" && isFinite(h.rank) ? h.rank : Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.h);
  return {
    hints: ranked.slice(0, EXPERT_HINT_CEILING),
    // Reported rather than swallowed. A silent truncation reads as "that is
    // everything it found", which is the one thing it is not.
    dropped: Math.max(0, ranked.length - EXPERT_HINT_CEILING),
  };
}

/* Pull the object out of the API response. Structured output still arrives as
   a text block, so this is a parse rather than a field read.

   FAILS CLOSED. A truncated or unparseable answer returns null and the caller
   sends an error, because half an expert pass is indistinguishable from a
   complete one that found less. */
export function expertFindings(apiResponse) {
  const blocks = apiResponse && Array.isArray(apiResponse.content) ? apiResponse.content : [];
  const text = blocks.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("");
  if (!text.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const terms = Array.isArray(parsed.terms) ? parsed.terms : [];
  const register = Array.isArray(parsed.register) ? parsed.register : [];
  const ordered = orderExpertHints(parsed.hints);
  // `used` only exists when the lookup tool was on the call. Absent stays
  // absent rather than becoming [], because "did not measure" and "measured,
  // nothing moved" are different answers to the elevation question.
  const used = Array.isArray(parsed.used) ? parsed.used.filter((u) => typeof u === "string") : undefined;
  return { terms, register, hints: ordered.hints, hintsDropped: ordered.dropped, ...(used ? { used } : {}) };
}

async function handleExpertPass(request, env, ctx) {
  try {
    const secret = (env.ADMIN_SECRET ?? "").trim();
    const auth = request.headers.get("Authorization") || "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const payload = secret ? await readToken(token, secret) : null;
    if (!payload) return jsonRes(401, { error: "Not logged in." });

    const body = await request.json();
    const parsed = expertPassRequest(body);
    if (parsed.error) return jsonRes(400, { error: parsed.error });

    // Same scope check the drafting call makes, on the same reasoning: a login
    // scoped to one tool does not get to spend the account's key on another.
    if (payload.role !== "admin") {
      const rec = env.API_PASSWORDS ? await getPasswordRecord(env.API_PASSWORDS, payload.kid) : null;
      if (!rec || !rec.active) return jsonRes(401, { error: "Access revoked. Please log in again." });
      if (!rec.tools.includes(parsed.tool)) {
        return jsonRes(403, { error: "This login has no access to this tool." });
      }
    }

    /* Fetched, never accepted. Fails closed for the same reason the drafting
       prompt does: a pass run against an unknown prompt returns findings that
       look exactly like real ones.

       BEFORE the API key check, and in the same order handleLlmCall uses. Both
       are 503s and either one stops the call, but "the expert is unavailable"
       names the cause and "the key is not configured" would name a symptom the
       clinician can do nothing with. */
    const composed = await promptForExpert(env, parsed.tool);
    if (!composed) {
      await notifyError(env, "prompt-api", "no prompt available for key expert", null, null,
        { request, status: 503, code: "prompt_unavailable", noteTool: parsed.tool });
      return jsonRes(503, {
        error: "Expert unavailable.\nNothing reviewed or sent.",
      });
    }
    const system = composed.system;

    const apiKey = (env.ANTHROPIC_API_KEY ?? "").trim();
    if (!apiKey) return jsonRes(503, { error: "Service not configured." });

    /* The conversation path rather than the single-shot one, for the cache
       breakpoint on the system block. This prompt is thirteen or fourteen
       thousand characters of glossary and lexicon, it is identical on every
       call, and recomputing it per note would be the largest avoidable cost in
       the feature. It was about seventeen thousand until the glossary split on
       2026-08-30; the number is approximate here on purpose, because the store
       composes rules into it and the exact figure moves with what he writes. */
    /* Always true today, and passed the composition anyway so that what it
       ignores is visible here. Why it ignores it is at expertLookupEnabled. */
    const withLookup = expertLookupEnabled(composed.composed);
    const turn = await runExpertTurn({
      apiKey,
      system,
      messages: [{ role: "user", content: parsed.intake }],
      model: EXPERT_MODEL,
      maxTokens: EXPERT_MAX_TOKENS,
      outputConfig: { format: { type: "json_schema", schema: expertSchema(parsed.sections, withLookup) } },
      lookup: withLookup ? { env } : null,
    });
    const api = turn.api;

    const findings = expertFindings(api);
    if (!findings) {
      return jsonRes(502, { error: "Expert reply unreadable.\nNothing applied." });
    }

    /* The evidence for a promotion he will rule on later, written server-side
       because the browser deliberately cannot reach this log at all. The
       subject is keyed rather than digested, and the intake itself never
       leaves this Worker. */
    if (turn.calls.length) {
      logKnowledgeFetches(
        env,
        ctx,
        fetchLogEntries({
          calls: turn.calls,
          records: turn.records,
          used: findings.used,
          tool: parsed.tool,
          subjectHash: await subjectHashFor(secret, parsed.intake),
        })
      );
    }

    // usage rides along because "does the expert beat the catalog" is partly a
    // question about what it costs. It carries no clinical text. `knowledge`
    // names the exact composition and the exact records that wrote this answer,
    // which is the rollback story for committing straight to production.
    // `used` is elevation bookkeeping, not a finding, so it rides under
    // `knowledge` rather than beside the three lists the note tools render.
    const { used: usedIds, ...forTheNote } = findings;
    return jsonRes(200, {
      ...forTheNote,
      usage: api.usage || null,
      model: EXPERT_MODEL,
      knowledge: {
        sha256: composed.sha256,
        composed: composed.composed,
        fetched: turn.records.map((r) => ({ id: r.id, version: r.version, title: r.title })),
        used: Array.isArray(usedIds) ? usedIds : null,
      },
    });
  } catch (error) {
    // PRIVACY: the intake never reaches a log line here, exactly as on
    // /api/llm-call. Only the error message.
    const m = error && error.message ? error.message : "unknown";
    console.error("Expert pass error:", m);
    await notifyError(env, "expert-pass", m, null, null, { request, status: 500, error, code: "unhandled" });
    return jsonRes(500, { error: error.message || "Internal server error" });
  }
}

/* ── The oracle: a conversation with the expert about a pass it just ran ──
 *
 * WHAT IT IS FOR. The pass answers once and stops, which is the right shape for
 * a note tool and the wrong shape for the person who owns the expert. He asked
 * for an exchange: why did you rank that first, that hint was wrong and here is
 * why, what would you have said if the father had given a time. None of that is
 * a second pass. It is the same reading, questioned.
 *
 * WHY THAT IS WORTH A ROUTE. Two of the five bodies of clinical knowledge this
 * expert is supposed to carry - what a funder rejects a claim over, and what
 * 85% of complete looks like - were deliberately left unwritten, because they
 * are his judgment and inventing them would produce confident wrong advice.
 * They are not written from a blank page either. They are written by arguing
 * with the expert over real cases until the rule that was missing can be said
 * out loud. This route is that argument.
 *
 * IT IS NOT A SECOND EXPERT. Same stored prompt, same knowledge blocks, same
 * model. The addendum below tells it that the findings it is being asked about
 * are its own and that it is now talking to the clinician who wrote the intake.
 * It returns prose, because the three lists already exist and re-emitting them
 * would be answering a question nobody asked.
 *
 * THE MODEL IS PINNED TO THE PASS'S MODEL, and that is the whole point rather
 * than an economy. Tuning the expert on a larger model would tune something
 * that does not run: he would settle a rule that reads beautifully on a model
 * the note tools never call, and the tools would go on behaving as before.
 *
 * ADMIN ONLY, which is stricter than the pass. Two reasons, and the second is
 * the real one. This route carries free prose rather than a fixed schema, and
 * it accepts a RULE UNDER TEST from the caller, which is the one place in this
 * Worker where a browser contributes to a system prompt. See below.
 *
 * PRIVACY is unchanged and is the caller's job exactly as on the pass: the
 * intake arrives de-identified, the bench scrubs every message it sends, and
 * nothing here logs any of it.
 */

/* THE RULE UNDER TEST, and why this Worker bends its own rule for it.
 *
 * Everywhere else, a prompt is FETCHED and never accepted, because a browser
 * with a login could otherwise spend the account's key on a prompt nobody
 * reviewed, and a note drafted against an unknown prompt reads exactly like a
 * real one. That threat is a role "user" login: a managed access password
 * scoped to one tool.
 *
 * An admin is not that. An admin holds the password that mints admin tokens,
 * can already read every stored prompt through the store, and owns the account
 * the key belongs to. Refusing them a draft rule does not close a hole; it just
 * means the only way to try a rule is to open a pull request in another repo
 * and wait for it to deploy, which is not a tuning loop, it is a mailing list.
 *
 * So the hole is opened exactly this wide and no wider:
 *   - admin role only, checked before anything else,
 *   - bounded, and refused rather than truncated,
 *   - appended AFTER the stored prompt, so it can add and never overwrite,
 *   - never persisted anywhere, by this route or any other,
 *   - echoed back in the response, so a rule can never be quietly in force,
 *   - and it reaches this route only. No drafting call takes one.
 * A rule that proves out is promoted by writing it into the knowledge blocks in
 * the prompt store, where it gets a hash and a pull request like everything
 * else. This is a bench, not a back door.
 */
const MAX_ORACLE_TURNS = 40;
const MAX_ORACLE_KNOWLEDGE_CHARS = 20000;
const ORACLE_MAX_TOKENS = 2000;

const ORACLE_ADDENDUM = [
  "You have just read the intake above and returned the findings above. They are yours.",
  "",
  "You are now talking to the board-certified behavior analyst who wrote that intake, and who maintains you. Answer them in prose. Do not return JSON, and do not repeat the three lists unless they ask for them.",
  "",
  "WHEN THEY TELL YOU A FINDING WAS WRONG, DO NOT SIMPLY AGREE. Agreement teaches nobody anything. Say what in the intake led you to it, in their words, and then say what rule would have stopped you. Write that rule the way an instruction is written - something you could be told to follow - and not as a description of the problem. \"When the intake reports what a caregiver said, read the vagueness as data\" is a rule. \"I should have been more careful about caregiver reports\" is not.",
  "",
  "WHEN THEY ARE WRONG, SAY SO. They are calibrating you, and an expert that folds to whoever is talking is worth nothing to them. Say what you read and why, and let them overrule you.",
  "",
  "Every rule in your instructions still holds here, including the ones about not explaining their own field back to them and not writing about what a record does not contain.",
].join("\n");

/* THE SAME EXPERT, WITH NO INTAKE IN FRONT OF IT.
   His ask: the bench should engage on a standing question - "Let's fine-tune BT
   session note completion criteria" - answer questions, report current metrics,
   and write example notes for him to grade. None of that starts from a pasted
   session note, and the addendum above opens by telling the model it has just
   read one. Handing it that sentence with no intake would be the first thing it
   read being false.

   IT STILL WRITES NOTHING ANYWHERE. Topic mode changes what the conversation is
   about, not what the route is allowed to do: no note tool sees any of it, and
   a rule reaches the expert only through the knowledge store, with a version
   and a pull request, exactly as before. */
const ORACLE_TOPIC_ADDENDUM = [
  "You are talking to the board-certified behavior analyst who maintains you. There is no intake in this conversation - they have come to you with a standing question about how the notes should be judged, not with a session to read.",
  "",
  "Answer them in prose. Do not return JSON.",
  "",
  "WHEN THEY ASK HOW THEIR TECHNICIANS ARE DOING, use the figures given to you below and say which number you are reading. If a figure they ask for is not there, say it is not measured rather than estimating it. An invented rate is worse than an absent one, because they will act on it.",
  "",
  "WHEN THEY ASK FOR AN EXAMPLE NOTE, write one and label plainly what you were aiming at - which bar it is meant to clear, and where you deliberately left it short. They are going to grade it, and a example whose intent is hidden teaches nothing when they disagree with the grade.",
  "",
  "WHEN THEY GRADE AN EXAMPLE YOU WROTE, do not simply take the number. Say what you were aiming at, then say what the distance between your aim and their grade tells you about where the line actually falls. Put that as a rule, written the way an instruction is written - something you could be told to follow - and not as a description of the problem. \"Name what the antecedent did to the behaviour, not only what came before it\" is a rule. \"The antecedent section needed more detail\" is not. Then say what this same note would have to change to reach the band above it.",
  "",
  "WHEN THEY ARE WRONG, SAY SO. They are calibrating you, and an expert that folds to whoever is talking is worth nothing to them. Say what you read and why, and let them overrule you.",
  "",
  "Every rule in your instructions still holds here, including the ones about not explaining their own field back to them and not writing about what a record does not contain.",
].join("\n");

/* THE SCALE A NOTE ENDS UP ON. Five bands, settled by him, and the technician
   sees the label rather than the number.

   WHAT IS SETTLED HERE AND WHAT IS NOT. The bands and their edges are his and
   are not the question. How a note earns a number ON that scale is the
   question, and his ruling on where it gets answered is explicit: "it stays
   undefined until the admin expert tool learns the bar from your grading."
   So the model is handed the labels it will one day have to speak in, and told
   plainly that the scoring is what this conversation is for. Handing it invented
   cut points for the score itself would answer the question it is being asked.

   `from` is inclusive and `to` is exclusive, top band apart, so a 94 is
   Top-Tier and an 85 is Great Work. */
const QUALITY_BANDS = [
  { from: 94, to: 100, label: "Top-Tier Documentation" },
  { from: 85, to: 94, label: "Great Work!" },
  { from: 76, to: 85, label: "Close to Great!" },
  { from: 70, to: 76, label: "Closing the Gap!" },
  { from: 0, to: 70, label: "Keep going." },
];

/* Exported so the bench's copy of the table can be pinned against this one.
   Two tables that disagree would show him one band and grade against another. */
export function bandFor(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return null;
  for (const b of QUALITY_BANDS) {
    if (n >= b.from && (n < b.to || b.to === 100)) return b.label;
  }
  return QUALITY_BANDS[QUALITY_BANDS.length - 1].label;
}

const ORACLE_BANDS_HEADER = [
  "",
  "",
  "THE SCALE THEY GRADE ON.",
  "Every note lands in one of these five bands, and the technician is shown the label rather than the number:",
  "",
  ...QUALITY_BANDS.map((b) => "  " + b.from + " to " + b.to + " - " + b.label),
  "",
  "The bands and their edges are settled. What a note has to DO to earn a given number is not settled, and that is the open question - their grading of your examples is how it gets closed. Do not present a scoring rule as though it were already fixed.",
  "",
].join("\n");

const ORACLE_METRICS_HEADER = [
  "",
  "",
  "WHAT THE TOOL HAS ACTUALLY BEEN DOING.",
  "These are real figures from the store, as JSON, covering the window named inside. They are counts and rates over content-free columns - there is no note text here and never has been. Quote them as measurements, not as impressions, and name the window when you use one.",
  "",
].join("\n");

const ORACLE_METRICS_UNAVAILABLE = [
  "",
  "",
  "WHAT THE TOOL HAS ACTUALLY BEEN DOING.",
  "The metrics store could not be reached for this turn, so you have NO figures. Say that plainly if they ask for one. Do not estimate, do not reason from what is usual, and do not carry a number forward from earlier in this conversation as though it were fresh.",
  "",
].join("\n");

const MAX_ORACLE_TOPIC_CHARS = 2000;

const MAX_GRADE_COMMENT_CHARS = 4000;

/* THE GRADE IS A TURN THIS ROUTE WRITES, NOT ONE THE BENCH SENDS.
   The bench sends a number and what he saw; the frame around them is composed
   here, for the same reason the pass's first exchange is rebuilt here rather
   than accepted. A frame written in the page is a frame that can drift from the
   band table above it, and a grade whose meaning drifts is worse than no grade:
   he would read the model's answer as calibration when it was answering a
   different question.

   Pure and exported, so the wording is pinned by a test rather than read out of
   a network trace. */
export function gradeTurn(grade) {
  if (!grade) return null;
  const lines = [
    /* "what you just wrote" rather than "the example you just wrote", because
       after one grade the newest thing the expert wrote is its answer about the
       rule rather than a note, and he may well want to grade the rewrite it
       offers. A frame that calls that an example would be the same fault as an
       addendum opening "you have just read the intake above" when there is no
       intake: the first line the model reads, and false. */
    "I am grading what you just wrote.",
    "",
    "SCORE: " + grade.score + " out of 100, which puts it in \"" + bandFor(grade.score) + "\".",
  ];
  if (grade.comment) lines.push("", "WHAT I SAW IN IT:", grade.comment);
  lines.push(
    "",
    "Say what you were aiming at, what my number tells you about where the line actually falls, and the rule that follows from it. Then say what this same note would have to change to reach the band above."
  );
  return lines.join("\n");
}

const ORACLE_DRAFT_HEADER = [
  "",
  "",
  "A RULE UNDER TEST.",
  "The maintainer is trying the following on you. It is NOT part of your stored instructions and nothing else you do carries it. Follow it for this conversation as though it were, and say plainly wherever it contradicts anything above rather than quietly picking one.",
  "",
].join("\n");

/* Validate and normalize an oracle request. Pure and exported, like the pass's
   validator, so the shape rules are tested directly rather than inferred from a
   400. MAX_MESSAGE_CHARS is read inside rather than aliased above, for the same
   reason the pass reads it inside: this block sits above that declaration. */
export function expertChatRequest(body) {
  const b = body || {};

  /* TOPIC MODE. A conversation with no intake, which the pass's validator would
     refuse at "Missing intake." - correctly, for the pass. The tool is still
     required, because the stored prompt is fetched per tool and a conversation
     about how bt notes should be judged has to run against bt's expert. */
  const topic = typeof b.topic === "string" ? b.topic.trim() : "";
  if (topic && topic.length > MAX_ORACLE_TOPIC_CHARS) {
    return { error: "That topic is longer than this route accepts." };
  }

  // The pass's own rules govern the tool, the intake and the sections, so they
  // are not restated here. A drift between the two would be a bench that can be
  // talked to about an intake the pass would have refused.
  const base = topic
    ? (typeof b.tool === "string" && b.tool ? { tool: b.tool, intake: "", sections: [] } : { error: "Missing tool." })
    : expertPassRequest(b);
  if (base.error) return base;

  const raw = b.messages;
  if (!Array.isArray(raw) || raw.length === 0) return { error: "Missing messages." };
  if (raw.length > MAX_ORACLE_TURNS) return { error: "This conversation is too long to continue." };
  const messages = [];
  for (const m of raw) {
    if (!m || typeof m !== "object") return { error: "Message unreadable." };
    if (m.role !== "user" && m.role !== "assistant") return { error: "Each message must be from user or assistant." };
    if (typeof m.content !== "string" || !m.content.trim()) return { error: "Each message must carry text." };
    if (m.content.length > MAX_MESSAGE_CHARS) return { error: "A message is longer than this route accepts." };
    messages.push({ role: m.role, content: m.content });
  }
  // The exchange is what the human started, so it starts with them. A leading
  // assistant turn would mean the browser had written the expert's first word.
  if (messages[0].role !== "user") return { error: "The conversation has to start with a question." };

  /* A GRADE ENDS THE CONVERSATION ON AN ASSISTANT TURN, on purpose. He is
     grading the example the expert has just written, so there is no question of
     his after it - the grade IS the question, and this route composes it. That
     is the one case where the last message is allowed not to be a user turn. */
  let grade = null;
  if (b.grade !== undefined && b.grade !== null) {
    if (typeof b.grade !== "object") return { error: "A grade has to be an object." };
    if (!topic) return { error: "A grade needs a standing question." };
    const score = Number(b.grade.score);
    if (!Number.isInteger(score) || score < 0 || score > 100) {
      return { error: "A grade is a whole number from 0 to 100." };
    }
    const comment = typeof b.grade.comment === "string" ? b.grade.comment.trim() : "";
    if (comment.length > MAX_GRADE_COMMENT_CHARS) return { error: "Grade note too long." };
    if (messages[messages.length - 1].role !== "assistant") {
      return { error: "A grade must follow an example note." };
    }
    grade = { score, comment };
  }
  if (!grade && messages[messages.length - 1].role !== "user") return { error: "The last message has to be a question." };

  // Refused rather than truncated: half a rule is a different rule.
  const knowledge = typeof b.knowledge === "string" ? b.knowledge.trim() : "";
  if (knowledge.length > MAX_ORACLE_KNOWLEDGE_CHARS) return { error: "Rule under test too long." };

  // The findings are replayed to the model as its own turn, so they are carried
  // as the text the pass produced rather than re-validated field by field. A
  // malformed one costs a confused answer in a bench, and validating it here
  // would be a second copy of the pass's schema to keep in step.
  const findings = typeof b.findings === "string" ? b.findings : JSON.stringify(b.findings || {});
  if (findings.length > MAX_MESSAGE_CHARS) return { error: "Findings too large to continue." };

  return { tool: base.tool, intake: base.intake, sections: base.sections, messages, knowledge, findings, topic, grade };
}

export function oracleLimits() {
  return {
    turns: MAX_ORACLE_TURNS,
    knowledgeChars: MAX_ORACLE_KNOWLEDGE_CHARS,
    maxTokens: ORACLE_MAX_TOKENS,
    model: EXPERT_MODEL,
  };
}

/* Compose the system prompt for one oracle turn. Exported so the composition
   order is pinned by a test: the stored prompt first, the addendum second, and
   the rule under test last, which is what makes a draft rule additive. */
export function oracleSystem(storedPrompt, knowledge, opts) {
  /* `opts` is optional so every existing caller and test keeps its exact
     composition. In topic mode the intake addendum is replaced rather than
     added to: its first sentence is "You have just read the intake above", and
     there is no intake. */
  const o = opts || {};
  const addendum = o.topic ? ORACLE_TOPIC_ADDENDUM : ORACLE_ADDENDUM;
  let base = String(storedPrompt || "") + "\n\n" + addendum;

  if (o.topic) {
    base += "\n\nTHE STANDING QUESTION THEY HAVE COME WITH.\n" + String(o.topic).trim();
    /* Distinguished on purpose: metrics absent is not the same as metrics
       empty. A store that could not be reached must make the model say so,
       because the alternative is a confident rate it made up. */
    if (o.metrics) base += ORACLE_METRICS_HEADER + JSON.stringify(o.metrics);
    else base += ORACLE_METRICS_UNAVAILABLE;
    /* Unconditional in topic mode, and not only when a grade is attached. He
       asks it for an example before he grades one, and an example written
       without the scale in view is an example aimed at nothing. */
    base += ORACLE_BANDS_HEADER;
  }

  const rule = String(knowledge || "").trim();
  return rule ? base + ORACLE_DRAFT_HEADER + rule : base;
}

/* The turns the model sees. The intake and the findings are rebuilt HERE from
   the request's own fields rather than taken as messages, so the browser cannot
   hand the model a first exchange that never happened. Everything after those
   two is the real conversation.

   CONSECUTIVE TURNS FROM THE SAME SPEAKER ARE MERGED, and the reason is a real
   sequence rather than a defensive habit. When a turn fails upstream, the bench
   deliberately KEEPS his question in the transcript rather than making him
   retype it, and no answer ever arrives for it. His next question therefore
   follows his last one directly. Merging them here is what guarantees this
   route hands the API strictly alternating turns whatever the caller sends,
   and it loses nothing: the two questions arrive as one message, in order,
   which is what they were.

   It lives in the Worker rather than in the bench because this is the shape of
   what reaches the model, and that is the Worker's to guarantee. */
export function oracleTurns(parsed) {
  /* In topic mode there is no intake and no findings, so there is no first
     exchange to rebuild - the conversation is simply what they said. Prepending
     an empty user turn would hand the API a blank message and a claim, in the
     addendum, that the model had read something. */
  const turns = parsed.topic
    ? [...parsed.messages]
    : [
        { role: "user", content: parsed.intake },
        { role: "assistant", content: parsed.findings },
        ...parsed.messages,
      ];
  // Composed here rather than in the bench, so the frame around his number is
  // this file's to guarantee. See gradeTurn.
  if (parsed.grade) turns.push({ role: "user", content: gradeTurn(parsed.grade) });
  const out = [];
  for (const t of turns) {
    const last = out[out.length - 1];
    if (last && last.role === t.role) out[out.length - 1] = { role: t.role, content: last.content + "\n\n" + t.content };
    else out.push({ role: t.role, content: t.content });
  }
  return out;
}

async function handleExpertChat(request, env) {
  try {
    const secret = (env.ADMIN_SECRET ?? "").trim();
    const auth = request.headers.get("Authorization") || "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const payload = secret ? await readToken(token, secret) : null;
    if (!payload) return jsonRes(401, { error: "Not logged in." });
    // Before the body is even read. A non-admin has no business posting a rule
    // under test, so they do not get as far as sending one.
    if (payload.role !== "admin") return jsonRes(403, { error: "Admin only." });

    const body = await request.json();
    const parsed = expertChatRequest(body);
    if (parsed.error) return jsonRes(400, { error: parsed.error });

    /* Fetched, never accepted, exactly as on the pass. The rule under test is
       appended to this and cannot replace it: a conversation run against an
       unknown expert would calibrate nothing, and would look like calibration. */
    const composedChat = await promptForExpert(env, parsed.tool);
    if (!composedChat) {
      await notifyError(env, "prompt-api", "no prompt available for key expert", null, null,
        { request, status: 503, code: "prompt_unavailable", noteTool: parsed.tool });
      return jsonRes(503, { error: "The expert is unavailable. Nothing was sent to the model." });
    }
    const stored = composedChat.system;

    const apiKey = (env.ANTHROPIC_API_KEY ?? "").trim();
    if (!apiKey) return jsonRes(503, { error: "Server API key is not configured." });

    /* No output_config, which is the difference from the pass. The pass has one
       shape and no caller gets another; this one has no shape at all, because
       the answer is an argument. */
    /* The oracle gets the lookup too, and here it matters more than on the
       pass: this is where he argues with the expert about a topic, so "go and
       read the record you were given" is half the conversation. No `used` list
       and no log, because there is no structured answer to read one out of and
       a bench conversation is not evidence about what a real note needed. */
    /* THE FIGURES ARE FETCHED HERE, NOT ACCEPTED FROM THE BROWSER, and that is
       the whole reason this is a server-side read. A bench that took its own
       numbers as input would let a page hand the model any rate it liked, and
       the answer would come back in the expert's voice carrying it. The store
       being down is reported to the model as "you have no figures" rather than
       as an empty object, because an empty object reads as "measured, and it
       was zero". */
    let metrics = null;
    if (parsed.topic) {
      const diag = { reason: "unknown" };
      metrics = await profileFetch(env, "/metrics-summary?days=30", null, "GET", diag);
    }

    const withLookupChat = expertLookupEnabled(composedChat.composed);
    const turn = await runExpertTurn({
      apiKey,
      system: oracleSystem(stored, parsed.knowledge, { topic: parsed.topic, metrics }),
      messages: oracleTurns(parsed),
      model: EXPERT_MODEL,
      maxTokens: ORACLE_MAX_TOKENS,
      outputConfig: null,
      lookup: withLookupChat ? { env } : null,
    });
    const api = turn.api;

    const reply = ((api && api.content) || [])
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("")
      .trim();
    if (!reply) return jsonRes(502, { error: "Expert reply unreadable." });

    /* knowledgeInForce is echoed rather than assumed. A rule that is silently
       in force is the failure mode of the whole draft-rule idea: he would read
       an answer as the expert's own judgment when it was his own rule handed
       back to him. The bench shows this beside every reply. */
    /* Echoed for the same reason knowledgeInForce is: the bench shows beside
       every reply whether the expert was answering with figures or without
       them. An answer that quotes a rate is a different kind of answer from one
       that reasons in the abstract, and he must not have to guess which he got. */
    /* The composed grade turn is handed back verbatim, not summarised. The
       bench shows him what the model was actually asked, which is the only way
       he can tell a disagreement about the note from a disagreement about the
       question. It also saves the page reconstructing a frame it does not own. */
    return jsonRes(200, {
      reply,
      knowledgeInForce: parsed.knowledge || "",
      topicInForce: parsed.topic || "",
      metricsInForce: !!metrics,
      gradeTurn: parsed.grade ? gradeTurn(parsed.grade) : "",
      band: parsed.grade ? bandFor(parsed.grade.score) : "",
      usage: (api && api.usage) || null,
      model: EXPERT_MODEL,
      knowledge: {
        sha256: composedChat.sha256,
        composed: composedChat.composed,
        fetched: turn.records.map((r) => ({ id: r.id, version: r.version, title: r.title })),
      },
    });
  } catch (error) {
    // PRIVACY: no message text reaches a log line, exactly as on the pass.
    const m = error && error.message ? error.message : "unknown";
    console.error("Expert chat error:", m);
    await notifyError(env, "expert-chat", m, null, null, { request, status: 500, error, code: "unhandled" });
    return jsonRes(500, { error: error.message || "Internal server error" });
  }
}

/* ── The corrections pass ─────────────────────────────────────────────────
 *
 * WHAT IT IS FOR. The expert pass reads the intake and says what is missing;
 * everything it finds arrives as a hint the technician has to act on. That puts
 * the work back on the person the tool exists to spare, and the audit trail
 * already showed what happens: two technicians, 22 sessions, ten rounds of
 * questions, zero revisions ever made. They generate and copy.
 *
 * So this pass acts. It reads the DRAFT rather than the intake and returns the
 * note as the handout says it should read, and the browser shows every
 * difference as a mark the technician can undo or edit. Nothing is silent, and
 * nothing needs a click to happen.
 *
 * WHY IT RETURNS WHOLE SECTIONS. A patch format would be a second aligner to
 * keep in step with NoteDiff, and the model cannot count characters. It returns
 * the corrected section, the browser diffs it against the draft, and the diff
 * module decides what is an insertion, a deletion or a move.
 *
 * WHY IT RIDES ON THE EXPERT'S PROMPT. The rules it applies are the ones
 * already written down: necessity, completeness, and the misfiling rule that
 * says a response strategy narrated under antecedent is in the wrong section
 * rather than merely out of order. Those live in the store, composed into the
 * expert prompt. A second copy here would be a second thing to keep true, and
 * the store is where they get a hash and a pull request. Same composition order
 * the oracle uses: stored prompt first, addendum second.
 */
const CORRECTIONS_MAX_TOKENS = 4000;

const CORRECTIONS_ADDENDUM = [
  "You are no longer reviewing an intake. You are correcting a draft that was written from one.",
  "",
  "The technician's own notes are the first message. The draft that was written from them follows, section by section. Return each section as it should read, and return nothing else.",
  "",
  "YOU MAY ONLY DO THREE THINGS, AND YOU MUST BE ABLE TO POINT AT THE NOTES FOR EACH ONE.",
  "",
  "1. MOVE a sentence that is in the wrong section to the section it belongs in. Delete it where it is and write it where it goes, in the same reply, word for word. A sentence that arrives nowhere has been thrown away, and the technician wrote it.",
  "2. ADD a clause the technician's notes support and the draft left out. Draw every word of it from what they wrote. If the notes do not say what happened, do not say what happened.",
  "3. REMOVE a sentence that recites data the record already carries, or that says nothing the trial table does not.",
  "",
  "INVENT NOTHING. Not a count, not an outcome, not a prompt level, not a clinical judgement. If a section is thin because the technician did not write enough, leave it thin. A note that reads well and reports something nobody observed is worse than a note that reads poorly.",
  "",
  "CHANGE NOTHING ELSE. Not the tense, not the vocabulary, not the sentence rhythm, not a word you would have written differently. Every difference you return is shown to the technician as a mark against their own draft, so a change you cannot justify is one they have to read and undo.",
  "",
  "RETURN A SECTION ONLY IF YOU ARE CHANGING IT. A section you return unchanged is noise in that list. Returning nothing at all is a real answer and often the right one.",
  "",
  /* THE ROLE-TOKEN RULE FOR A PASS THAT WRITES INTO THE NOTE, and it is here
     rather than only in the stored prompt because the stored prompt still
     named the old shape on 2026-09-28. His SAP input named nobody, and this
     pass handed back "Client--1" anyway: told a client reads that way, it
     turned the bare word "Client" into a token. The addendum comes second, so
     it is the last word on the shape until the store is re-deployed. */
  "PEOPLE ARE ROLE TOKENS IN SQUARE BRACKETS: [CLIENT], [CAREGIVER], [BT], [BCBA], [TEACHER], [STAFF], and [CLIENT-2] for a second person of one role. Where the notes or the draft carry one, copy it exactly, brackets and number included. Never write one they do not already carry, and never turn a plain word such as Client or the client into one. Any other token shape for a person, including a role word joined to a number by two hyphens, is retired: never write it.",
].join("\n");

/* A PARENT NOTE'S DATA IS ITS CONTENT. Rule 3 above was written for the BT
   note, whose data ReThink already pulls in, so a sentence reciting it adds
   nothing. The parent note is the other way round, by his rulings in its own
   prompt: "NAME EVERY GOAL. Name each goal as the notes write it, with its data
   line, in the summary", and "DATA IS QUOTED, NEVER PARAPHRASED". Left alone,
   rule 3 tells this pass to take out exactly what that prompt was told to put
   in, so for parent it is narrowed. Every other tool reads as before. */
const CORRECTIONS_ADDENDUM_FOR = {
  parent: [
    "",
    "THIS IS A PARENT TRAINING NOTE, AND RULE 3 IS NARROWER HERE. Each goal the notes list is named in the summary as the notes write it, with its data line, because no other part of the record carries it. Never remove or reword a goal's name, its count, its percentage or its prompt level.",
  ].join("\n"),
};

/* Exported so the composition order is pinned by a test rather than inferred.
   The stored prompt carries the rules; this only says what to do with them. */
export function correctionsSystem(storedPrompt, tool) {
  const own = Object.prototype.hasOwnProperty.call(CORRECTIONS_ADDENDUM_FOR, tool) ? "\n" + CORRECTIONS_ADDENDUM_FOR[tool] : "";
  return String(storedPrompt || "") + "\n\n" + CORRECTIONS_ADDENDUM + own;
}

/* Validate and normalize. Pure and exported, like the pass's validator and the
   oracle's, so the shape rules are tested directly rather than inferred from a
   400. The tool and the intake are checked by the PASS's validator rather than
   again here: a drift between the two would be a corrections call accepted on
   an intake the pass would have refused. */
export function correctionsRequest(body) {
  const b = body || {};
  const base = expertPassRequest({ tool: b.tool, intake: b.intake });
  if (base.error) return base;

  const raw = b.draft;
  if (!Array.isArray(raw) || raw.length === 0) return { error: "Missing draft." };
  if (raw.length > MAX_EXPERT_SECTIONS) return { error: "Too many sections." };

  let total = 0;
  const draft = [];
  for (const sec of raw) {
    if (!sec || typeof sec !== "object") return { error: "Each draft section must be an object." };
    const id = typeof sec.id === "string" ? sec.id : "";
    if (!id || id.length > MAX_SECTION_ID_CHARS) return { error: "Each draft section needs a short string id." };
    // This value goes into a schema enum that reaches the upstream API, so it
    // is checked rather than trusted. Same rule as the pass.
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return { error: "A section id has characters that are not allowed." };
    if (draft.some((d) => d.id === id)) return { error: "A section id appears twice." };
    const text = typeof sec.text === "string" ? sec.text : "";
    const heading = typeof sec.heading === "string" ? sec.heading : "";
    if (heading.length > MAX_SECTION_ID_CHARS * 4) return { error: "A section heading is longer than this route accepts." };
    total += text.length;
    draft.push({ id, heading, text });
  }
  // The draft is bounded on the SUM rather than per section, because one long
  // narrative and forty short ones cost the same to send.
  if (total > MAX_MESSAGE_CHARS) return { error: "The draft is longer than this pass accepts." };
  // Nothing written yet is not an error, it is a pass with no work to do, and
  // the caller should not have to know that. It is refused here so the account
  // is not billed for a turn that can only answer with an empty list.
  if (!draft.some((d) => d.text.trim())) return { error: "The draft has no narrative to correct." };

  /* WHAT THE TECHNICIAN ASKED FOR, AND WHAT THEY ALREADY OVERRULED.
     Both are new on 2026-09-20 and both are optional, so a first pass sends
     neither and reads exactly as it did.

     `asks` is his queue: several changes written in line against the wording
     they are about, spent in ONE turn for the whole note rather than a turn
     each. `heldOut` is his third ruling and the one that is easy to skip: a
     removal the technician has taken out stays out, and the pass is told so.
     Without it the pass re-proposes what they already overruled, they overrule
     it again, and the ledger records a disagreement that the tool manufactured.

     An entry naming a section that was never sent is DROPPED rather than
     trusted, on the same reasoning as a correction naming one. */
  const ids = new Set(draft.map((d) => d.id));
  const shortList = (raw, cap) => {
    const out = [];
    let spent = 0;
    for (const x of Array.isArray(raw) ? raw : []) {
      if (!x || typeof x !== "object") continue;
      if (out.length >= cap) break;
      const id = typeof x.id === "string" ? x.id : "";
      if (!ids.has(id)) continue;
      const text = typeof x.text === "string" ? x.text.trim() : "";
      if (!text) continue;
      const about = typeof x.about === "string" ? x.about.trim().slice(0, 400) : "";
      spent += text.length + about.length;
      if (spent > MAX_MESSAGE_CHARS) break;
      out.push({ id, about, text: text.slice(0, 1000) });
    }
    return out;
  };
  const asks = shortList(b.asks, 20);
  const heldOut = shortList(b.heldOut, 40);

  return { tool: base.tool, intake: base.intake, draft, asks, heldOut };
}

export function correctionsLimits() {
  return {
    intakeChars: MAX_MESSAGE_CHARS,
    draftChars: MAX_MESSAGE_CHARS,
    sections: MAX_EXPERT_SECTIONS,
    sectionIdChars: MAX_SECTION_ID_CHARS,
    maxTokens: CORRECTIONS_MAX_TOKENS,
    model: EXPERT_MODEL,
  };
}

/* The turns the model sees. Built HERE from the request's own fields, for the
   same reason the oracle builds its own: the browser does not get to hand the
   model a first exchange that never happened. */
export function correctionsTurns(parsed) {
  const draft = parsed.draft
    .map((d) => "[" + d.id + "] " + (d.heading || d.id) + "\n" + (d.text || "").trim())
    .join("\n\n");
  const turns = [
    { role: "user", content: parsed.intake },
    { role: "user", content: "THE DRAFT WRITTEN FROM THOSE NOTES:\n\n" + draft },
  ];

  /* The technician's own asks, all of them in this one turn. Each names the
     section and quotes the wording it is about, because the model has never
     seen a mark and cannot be handed an index into one. */
  if ((parsed.asks || []).length) {
    turns.push({
      role: "user",
      content:
        "THE TECHNICIAN HAS ASKED YOU FOR THESE CHANGES. Make each one, in the section named, " +
        "and return that whole section as usual. If an ask cannot be made from what they wrote in their notes, " +
        "leave that section alone rather than inventing the material.\n\n" +
        parsed.asks
          .map((a) => "[" + a.id + "]" + (a.about ? "\nabout: " + a.about : "") + "\nasked: " + a.text)
          .join("\n\n"),
    });
  }

  /* HIS THIRD RULING, 2026-09-20. A removal they took out stays out. This is
     the whole of the mechanism: the wording is named, and the pass is told not
     to bring it back. */
  if ((parsed.heldOut || []).length) {
    turns.push({
      role: "user",
      content:
        "THE TECHNICIAN HAS ALREADY TAKEN THIS WORDING OUT. Do not put any of it back, do not offer it again, " +
        "and do not argue for it. They have read it and decided.\n\n" +
        parsed.heldOut.map((h) => "[" + h.id + "] " + h.text).join("\n\n"),
    });
  }

  return turns;
}

/* The response schema, built here rather than accepted from the browser. Same
   rule as the pass: this route has one shape and no caller gets another.

   The descriptions carry weight here, unlike on the pass. The pass's meaning
   lives in the stored prompt; this route's task is in the addendum above, and
   the two fields the model most often gets wrong are the two it can only read
   about in a description. */
export function correctionsSchema(sectionIds) {
  const ids = Array.isArray(sectionIds) ? sectionIds : [];
  return {
    type: "object",
    additionalProperties: false,
    required: ["corrections"],
    properties: {
      corrections: {
        type: "array",
        description: "Only the sections you changed. Empty is a real answer.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["section", "text", "why", "reasons"],
          properties: {
            section: { type: "string", enum: ids },
            text: {
              type: "string",
              description:
                "The COMPLETE section as it should now read, not a fragment and not a description of the change. " +
                "Every sentence you are keeping must appear here, word for word.",
            },
            why: {
              type: "string",
              description:
                "One short line the technician will read, naming what you changed and which of their own notes it came from. " +
                "Not a rule number and not a lecture on their field.",
            },
            /* HIS RULING, 2026-09-20: every change carries its own reason, so a
               removal in the rail under the note can answer for itself instead
               of sharing one line with the rest of the section.

               It has to be met by QUOTING rather than by keying, and that is a
               real limitation worth stating here. This route asks for the
               COMPLETE rewritten section, so the model never emits a "change"
               at all: the browser word-diffs old against new in diff.js, and a
               mark is a client-side artifact with no id the model has seen. The
               quote is how corrections.js finds the run again, and a quote that
               matches nothing leaves its mark on the section line above. */
            reasons: {
              type: "array",
              description:
                "One entry for each separate thing you changed in this section. Empty is a real answer only if you changed nothing.",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["quote", "why"],
                properties: {
                  quote: {
                    type: "string",
                    description:
                      "VERBATIM from the wording you REMOVED, or verbatim from the wording you ADDED. Copy it exactly, character for character. " +
                      "Keep it short - four to twelve words is enough to find it again - and do not paraphrase it, because it is matched against the text.",
                  },
                  why: {
                    type: "string",
                    description:
                      "One short line naming why that particular wording changed. The technician reads this beside the words themselves, " +
                      "so it does not need to repeat them.",
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

/* Read the answer. Anything naming a section that was not sent is dropped
   rather than trusted: the enum makes that unlikely and does not make it
   impossible, and a correction addressed to a section the browser has no text
   for would render as the whole section being replaced. */
export function correctionsFound(api, draft) {
  const text = ((api && api.content) || [])
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
  if (!text.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const known = new Map((draft || []).map((d) => [d.id, d.text || ""]));
  const list = Array.isArray(parsed.corrections) ? parsed.corrections : [];
  const corrections = [];
  let dropped = 0;
  for (const c of list) {
    if (!c || typeof c !== "object") { dropped++; continue; }
    const section = typeof c.section === "string" ? c.section : "";
    const next = typeof c.text === "string" ? c.text : "";
    if (!known.has(section) || !next.trim()) { dropped++; continue; }
    if (corrections.some((x) => x.section === section)) { dropped++; continue; }
    // A section returned unchanged is not a correction. Dropping it here rather
    // than in the browser keeps "how many did it change" one number rather than
    // two that disagree.
    if (next.trim() === String(known.get(section)).trim()) { dropped++; continue; }
    const reasons = (Array.isArray(c.reasons) ? c.reasons : [])
      .filter((r) => r && typeof r.quote === "string" && typeof r.why === "string" && r.quote.trim() && r.why.trim())
      .map((r) => ({ quote: r.quote, why: r.why }));
    /* A change note never claims an edit that did not land (2026-10-09: a
       note said it removed "preliminary assessment suggests" and the text
       still had it). Each claim is held against the section before and after,
       and one the text contradicts is dropped. See worker/change-claims.js. */
    const before = String(known.get(section));
    corrections.push({
      section,
      text: next,
      why: checkedWhy(typeof c.why === "string" ? c.why : "", before, next),
      reasons: checkedReasons(reasons, before, next),
    });
  }
  return { corrections, dropped };
}

async function handleCorrections(request, env) {
  try {
    const secret = (env.ADMIN_SECRET ?? "").trim();
    const auth = request.headers.get("Authorization") || "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const payload = secret ? await readToken(token, secret) : null;
    if (!payload) return jsonRes(401, { error: "Not logged in." });

    const body = await request.json();
    const parsed = correctionsRequest(body);
    if (parsed.error) return jsonRes(400, { error: parsed.error });

    // Same scope check the drafting call and the expert pass make, on the same
    // reasoning: a login scoped to one tool does not spend the account's key on
    // another.
    if (payload.role !== "admin") {
      const rec = env.API_PASSWORDS ? await getPasswordRecord(env.API_PASSWORDS, payload.kid) : null;
      if (!rec || !rec.active) return jsonRes(401, { error: "Access revoked. Please log in again." });
      if (!rec.tools.includes(parsed.tool)) {
        return jsonRes(403, { error: "Your access doesn't include this tool." });
      }
    }

    /* Fetched, never accepted, and it fails closed. A pass run against an
       unknown prompt would return corrections that look exactly like real ones,
       and this one WRITES INTO THE NOTE, so guessing here is worse than
       guessing anywhere else in this file. */
    const composed = await promptForExpert(env, parsed.tool);
    if (!composed) {
      await notifyError(env, "prompt-api", "no prompt available for key expert", null, null,
        { request, status: 503, code: "prompt_unavailable", noteTool: parsed.tool });
      return jsonRes(503, {
        error: "Corrections unavailable. Note unchanged.",
      });
    }

    const apiKey = (env.ANTHROPIC_API_KEY ?? "").trim();
    if (!apiKey) return jsonRes(503, { error: "Server API key is not configured." });

    /* No knowledge lookup on this call, and that is a decision rather than an
       omission. The lookup exists so the expert can read a term before it
       judges one; this pass is not judging, it is applying rules it already
       carries, and a tool round trip here would double the latency of the one
       call that stands between a finished draft and the technician reading it. */
    const turn = await runExpertTurn({
      apiKey,
      system: correctionsSystem(composed.system, parsed.tool),
      messages: correctionsTurns(parsed),
      model: EXPERT_MODEL,
      maxTokens: CORRECTIONS_MAX_TOKENS,
      outputConfig: { format: { type: "json_schema", schema: correctionsSchema(parsed.draft.map((d) => d.id)) } },
      lookup: null,
    });
    const api = turn.api;

    const found = correctionsFound(api, parsed.draft);
    if (!found) {
      return jsonRes(502, { error: "Corrections response unreadable. Note unchanged." });
    }

    return jsonRes(200, {
      corrections: found.corrections,
      dropped: found.dropped,
      usage: api.usage || null,
      model: EXPERT_MODEL,
      knowledge: { sha256: composed.sha256, composed: composed.composed },
    });
  } catch (error) {
    // PRIVACY: neither the intake nor the draft reaches a log line. Only the
    // error message, exactly as on the pass.
    const m = error && error.message ? error.message : "unknown";
    console.error("Corrections pass error:", m);
    await notifyError(env, "corrections-pass", m, null, null, { request, status: 500, error, code: "unhandled" });
    return jsonRes(500, { error: error.message || "Internal server error" });
  }
}

/* ── Session tokens: base64url(JSON payload) "." base64url(HMAC-SHA256) ── */

function b64urlEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlToBytes(str) {
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function hmac(payloadStr, secret) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadStr));
  return new Uint8Array(sig);
}
async function signToken(payload, secret) {
  const payloadStr = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = b64urlEncode(await hmac(payloadStr, secret));
  return `${payloadStr}.${sig}`;
}
// Verify signature + expiry; return the decoded payload, or null if invalid.
async function readToken(token, secret) {
  if (!token || token.indexOf(".") === -1) return null;
  const [payloadStr, sig] = token.split(".");
  const expected = b64urlEncode(await hmac(payloadStr, secret));
  // constant-time-ish compare
  if (sig.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(payloadStr)));
    if (payload.exp && payload.exp * 1000 <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

async function verifyToken(token, secret) {
  return (await readToken(token, secret)) !== null;
}

/* ── API_PASSWORDS KV ──────────────────────────────────────────────
   Each managed password is a key `pw:<id>` whose value is unused ("1")
   and whose metadata holds { label, hash, active, createdAt }, where
   hash = sha256(password). list() returns metadata, so login and the
   admin list are both a single list() call - no per-key reads. ── */

/* WHO COACHES THE PERSON BEHIND THIS LOGIN CODE.
   His ask on 2026-09-03: "The passwords/profiles will need a supervisor email
   so that if in the future a BT for another client uses this I can have their
   reviews wired to the correct supervisor."

   IT LIVES HERE AND NOT IN bt-profiles D1, which is where the status line said
   it would go and where it must not. That schema opens by forbidding
   identifiers, and says of its own primary key that a kid "is not a name and
   does not resolve to one without the separate API_PASSWORDS KV record". An
   email is exactly the identifier that separation exists to keep out. This IS
   the record it names, so putting the address here keeps the analytics store
   content-free and still answers the question he asked.

   THREE-VALUED ON PURPOSE. undefined means the caller did not mention the
   field, so a PATCH that only flips `active` must not erase an address. An
   empty string is a deliberate clear. A string is a set. null is a rejection,
   and the caller turns that into a 400 rather than storing something a digest
   would later fail to send to.

   Bounded because a KV metadata object caps at 1024 bytes and this shares it
   with the label, the hash, the tool list and the timestamp. */
const MAX_SUPERVISOR_EMAIL = 160;

function cleanSupervisorEmail(v) {
  if (typeof v !== "string") return undefined;
  const e = v.trim().toLowerCase();
  if (!e) return "";
  if (e.length > MAX_SUPERVISOR_EMAIL) return null;
  // Deliberately loose. This decides whether an address is worth storing, not
  // whether it can receive mail, and a regex that argues with RFC 5322 rejects
  // real addresses to catch typos it cannot catch anyway.
  return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(e) ? e : null;
}

async function findPassword(kv, password) {
  const h = await sha256Hex(password);
  // Point lookup via the hash→id index: a get() reflects a just-written key in
  // its origin colo immediately, unlike list() which lags ~60s. This is what
  // lets a freshly-created password log in right away.
  const indexedId = await kv.get("h:" + h);
  if (indexedId) {
    const { metadata } = await kv.getWithMetadata("pw:" + indexedId);
    if (metadata && metadata.hash === h) {
      return { id: indexedId, label: metadata.label || "", active: !!metadata.active, tools: Array.isArray(metadata.tools) ? metadata.tools : [], createdAt: metadata.createdAt || null, supervisorEmail: metadata.supervisorEmail || "" };
    }
  }
  // Fallback for legacy records created before the index existed.
  const list = await kv.list({ prefix: "pw:" });
  for (const k of list.keys) {
    const md = k.metadata || {};
    if (md.hash === h) {
      return { id: k.name.slice(3), label: md.label || "", active: !!md.active, tools: Array.isArray(md.tools) ? md.tools : [], createdAt: md.createdAt || null, supervisorEmail: md.supervisorEmail || "" };
    }
  }
  return null;
}

async function getPasswordRecord(kv, id) {
  if (!id) return null;
  const { metadata } = await kv.getWithMetadata("pw:" + id);
  if (!metadata) return null;
  // supervisorEmail rides along because this is the only place a kid resolves
  // to the person's record, and routing a review is what the address is for.
  // It never reaches a browser: all three callers read `active` and `tools` for
  // an access check and return their own response.
  return { active: !!metadata.active, tools: Array.isArray(metadata.tools) ? metadata.tools : [], supervisorEmail: metadata.supervisorEmail || "" };
}

// The live non-PII list and the suggestions that feed it (DEV-110 Rev 2).
// GET: any signed-in page reads the live list, nonpii:v2, which only an admin
// writes. A stored word that holds a first name comes back in `unused`, never in
// `terms`, so no page takes one (the user's ruling, 15 Dec 2026). POST: from ANY
// login, admin included, a word cleared on a note page becomes a suggestion in
// nonpii-suggest:v1 and is not live until an admin accepts it (the user's D1
// ruling, 7 Dec). DELETE: admin only, on the live list.
async function readCapped(request) {
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > NONPII_BODY_MAX) return { tooBig: true };
  const text = await request.text();
  if (new TextEncoder().encode(text).length > NONPII_BODY_MAX) return { tooBig: true };
  try { return { body: JSON.parse(text) }; } catch { return { body: null }; }
}

async function signedIn(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  return secret ? await readToken(token, secret) : null;
}

async function readList(kv, key) {
  const raw = await kv.get(key);
  const list = raw ? JSON.parse(raw) : [];
  return Array.isArray(list) ? list : [];
}

// The first names an admin has added, which /api/scrub-config sends to pages.
async function learnedFirstNames(kv) {
  const raw = await kv.get("scrub-overrides:v1");
  const ov = raw ? JSON.parse(raw) : null;
  return ov && Array.isArray(ov.firstNames) ? ov.firstNames : [];
}

async function handleNonPii(request, env) {
  const payload = await signedIn(request, env);
  if (!payload) return jsonRes(401, { error: "Login required." });
  if (!env.API_PASSWORDS) return jsonRes(503, { error: "Storage not configured." });
  const kv = env.API_PASSWORDS;

  try {
    if (request.method === "GET") {
      const learned = await learnedFirstNames(kv);
      const terms = [];
      const unused = [];
      for (const e of await readList(kv, NONPII_LIVE_KEY)) {
        (holdsFirstName(normalizeTerm(e && e.term), learned) ? unused : terms).push(e);
      }
      return jsonRes(200, { terms, unused });
    }

    if (request.method === "POST") {
      const { tooBig, body } = await readCapped(request);
      if (tooBig) return jsonRes(413, { error: "Too large." });
      const term = normalizeTerm(body && body.term);
      if (!term) return jsonRes(400, { error: "Enter a term." });
      const res = addSuggestion(await readList(kv, NONPII_SUGGEST_KEY), term, await sha256Hex(term));
      // A list at its cap drops a NEW word, and the Algorithm Lab says it is full.
      if (!res.full) await kv.put(NONPII_SUGGEST_KEY, JSON.stringify(res.list));
      return jsonRes(200, { ok: true, queued: true });
    }

    if (request.method === "DELETE") {
      if (payload.role !== "admin") return jsonRes(403, { error: "Admin only." });
      const { tooBig, body } = await readCapped(request);
      if (tooBig) return jsonRes(413, { error: "Too large." });
      // Clear all only on an explicit {}: a body that did not parse, or a term
      // that is not a word, must never empty the live list.
      const isObject = body && typeof body === "object" && !Array.isArray(body);
      const clearAll = isObject && Object.keys(body).length === 0;
      const term = isObject && typeof body.term === "string" ? body.term.toLowerCase().trim() : "";
      if (!clearAll && !term) return jsonRes(400, { error: "A term, or {} to clear all." });
      const terms = await readList(kv, NONPII_LIVE_KEY);
      await kv.put(NONPII_LIVE_KEY, JSON.stringify(term ? terms.filter((e) => e.term !== term) : []));
      return jsonRes(200, { ok: true });
    }
  } catch {
    // A fixed message: never the body, never the word.
    return jsonRes(503, { error: "Storage unavailable." });
  }

  return jsonRes(405, { error: "Method not allowed." });
}

/* LEFT MASKED (y). The body is SHA-256 hashes only, 50 at most, and is treated
   as if it held the words: no log line, no store, no error text that quotes it.
   The reply goes out before the lookup, and the lookup and any write run in
   waitUntil whether a hash matches or not, so neither the reply nor its timing
   tells a page what is on the list. A hash that matches nothing is dropped. */
async function handleNonPiiMasked(request, env, ctx) {
  const payload = await signedIn(request, env);
  if (!payload) return jsonRes(401, { error: "Login required." });
  if (!env.API_PASSWORDS) return jsonRes(503, { error: "Storage not configured." });
  const { tooBig, body } = await readCapped(request);
  if (tooBig) return jsonRes(413, { error: "Too large." });
  const hashes = maskedHashes(body);
  if (!hashes) return jsonRes(400, { error: "Invalid body." });
  const kv = env.API_PASSWORDS;
  const work = (async () => {
    try {
      const res = countMasked(await readList(kv, NONPII_SUGGEST_KEY), hashes);
      if (res.changed) await kv.put(NONPII_SUGGEST_KEY, JSON.stringify(res.list));
    } catch { /* counts are approximate by design; nothing is logged */ }
  })();
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
  return jsonRes(200, { ok: true });
}

/* A TOOL ID THE WORKER DOES NOT KNOW IS REFUSED, NOT DROPPED.
   The handlers used to filter the submitted list against NOTES_TOOLS and keep
   what was left. "bcba" is the case that made that wrong: it is the page at
   /notes/bcba/, not a tool, so ["sup", "bcba"] saved as ["sup"] without a word,
   and a record scoped to "bcba" would open nothing while looking scoped. The
   tool ids are bt, sup, parent, assess, sap and graphva. */
function unknownToolIds(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.filter((t) => !NOTES_TOOLS.includes(t)).map((t) => String(t).slice(0, 40));
}

function unknownToolsMessage(unknown) {
  return `Not a tool: ${unknown.join(", ")}.\nTools are ${NOTES_TOOLS.join(", ")}.`;
}

// Admin-only management of the managed access passwords.
async function handleAdminPasswords(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const payload = secret ? await readToken(token, secret) : null;
  if (!payload || payload.role !== "admin") return jsonRes(401, { error: "Admin access required." });
  if (!env.API_PASSWORDS) return jsonRes(503, { error: "Password storage unavailable." });
  const kv = env.API_PASSWORDS;

  if (request.method === "GET") {
    const list = await kv.list({ prefix: "pw:" });
    const passwords = list.keys
      .map((k) => ({
        id: k.name.slice(3),
        label: (k.metadata && k.metadata.label) || "",
        active: !!(k.metadata && k.metadata.active),
        tools: (k.metadata && Array.isArray(k.metadata.tools)) ? k.metadata.tools : [],
        createdAt: (k.metadata && k.metadata.createdAt) || null,
        supervisorEmail: (k.metadata && k.metadata.supervisorEmail) || "",
      }))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return jsonRes(200, { passwords, allTools: NOTES_TOOLS });
  }

  let body;
  try { body = await request.json(); }
  catch { return jsonRes(400, { error: "Invalid request." }); }

  if (request.method === "POST") {
    const label = (body.label ?? "").trim();
    const password = (body.password ?? "").trim();
    const unknownTools = unknownToolIds(body.tools);
    if (unknownTools.length) return jsonRes(400, { error: unknownToolsMessage(unknownTools) });
    const tools = Array.isArray(body.tools) ? body.tools.filter((t) => NOTES_TOOLS.includes(t)) : [];
    if (!password) return jsonRes(400, { error: "A password is required." });
    if (tools.length === 0) return jsonRes(400, { error: "Select at least one tool this password can use." });
    if (password === secret) return jsonRes(409, { error: "This is an invalid entry. Please try another entry." });
    if (await findPassword(kv, password)) return jsonRes(409, { error: "That password already exists." });
    const supervisorEmail = cleanSupervisorEmail(body.supervisorEmail);
    if (supervisorEmail === null) return jsonRes(400, { error: "Supervisor email is not a valid address." });
    const id = crypto.randomUUID();
    const metadata = { label, hash: await sha256Hex(password), active: true, tools, createdAt: new Date().toISOString(), supervisorEmail: supervisorEmail || "" };
    await kv.put("pw:" + id, "1", { metadata });
    await kv.put("h:" + metadata.hash, id); // hash→id index for instant login
    return jsonRes(200, { id, label, active: true, tools, createdAt: metadata.createdAt, supervisorEmail: metadata.supervisorEmail });
  }

  if (request.method === "PATCH") {
    const id = (body.id ?? "").trim();
    const { metadata } = await kv.getWithMetadata("pw:" + id);
    if (!metadata) return jsonRes(404, { error: "Password not found." });
    const updated = { ...metadata };
    if (typeof body.active === "boolean") updated.active = body.active;
    if (Array.isArray(body.tools)) {
      const unknownTools = unknownToolIds(body.tools);
      if (unknownTools.length) return jsonRes(400, { error: unknownToolsMessage(unknownTools) });
      const t = body.tools.filter((x) => NOTES_TOOLS.includes(x));
      if (t.length === 0) return jsonRes(400, { error: "A password must allow at least one tool." });
      updated.tools = t;
    }
    const supervisorEmail = cleanSupervisorEmail(body.supervisorEmail);
    if (supervisorEmail === null) return jsonRes(400, { error: "That supervisor email doesn't look like an email address." });
    // undefined leaves it alone, so toggling `active` cannot silently drop it.
    if (supervisorEmail !== undefined) updated.supervisorEmail = supervisorEmail;
    await kv.put("pw:" + id, "1", { metadata: updated });
    return jsonRes(200, { id, active: !!updated.active, tools: updated.tools || [], supervisorEmail: updated.supervisorEmail || "" });
  }

  if (request.method === "DELETE") {
    const id = (body.id ?? "").trim();
    const { metadata } = await kv.getWithMetadata("pw:" + id);
    await kv.delete("pw:" + id);
    if (metadata && metadata.hash) await kv.delete("h:" + metadata.hash); // drop the index too
    return jsonRes(200, { ok: true });
  }

  return jsonRes(405, { error: "Method not allowed." });
}

// Fail fast on malformed conversations before they reach the API. Limits are
// generous for the revision flow (a note session is ~10-20 turns) but block
// runaway payloads.
const MAX_CONVERSATION_MESSAGES = 60;
const MAX_MESSAGE_CHARS = 60000;

function validateConversation(system, messages) {
  if (!system.trim()) return "system must be a non-empty string";
  if (!messages.length) return "messages must be a non-empty array";
  if (messages.length > MAX_CONVERSATION_MESSAGES) return "Conversation too long - start a fresh note.";
  for (const m of messages) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) return "Each message needs role user|assistant";
    if (typeof m.content !== "string" || !m.content.trim()) return "Each message needs non-empty string content";
    if (m.content.length > MAX_MESSAGE_CHARS) return "A message exceeds the size limit.";
  }
  if (messages[0].role !== "user") return "First message must be role user";
  return null;
}

// Structured output: constrains the model's answer to a JSON Schema so the note
// is serialized by the API rather than hand-typed into a string the client then
// has to parse. Rebuilt from known keys instead of passed through, so a browser
// cannot smuggle arbitrary fields into the upstream request. Returns null when
// absent or malformed; the caller treats malformed-but-present as a 400 rather
// than silently generating an unconstrained note.
const MAX_SCHEMA_CHARS = 20000;

/* Keywords the Messages API refuses in a structured-output schema. A page
   running an old cached copy of a tool sent readiness as an integer with
   minimum and maximum, and every call from it failed with a 400
   ("For 'integer' type, properties maximum, minimum are not supported").
   The bound is advice to the model, and the page checks the value it gets
   back, so the Worker drops these keywords on the way through rather than
   failing the call. Walks the whole schema; returns a new object. */
const UNSUPPORTED_SCHEMA_KEYS = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]);
export function stripUnsupportedSchemaKeys(node) {
  if (Array.isArray(node)) return node.map(stripUnsupportedSchemaKeys);
  if (!node || typeof node !== "object") return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    // Only as schema keywords: a property named "minimum" under properties stays.
    if (UNSUPPORTED_SCHEMA_KEYS.has(k) && typeof v === "number") continue;
    out[k] = stripUnsupportedSchemaKeys(v);
  }
  return out;
}

export function sanitizeOutputConfig(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return null;
  const format = cfg.format;
  if (!format || typeof format !== "object" || Array.isArray(format)) return null;
  if (format.type !== "json_schema") return null;
  const schema = format.schema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return null;
  // Bounded so an oversized schema fails here rather than at the upstream API.
  if (JSON.stringify(schema).length > MAX_SCHEMA_CHARS) return null;
  return { format: { type: "json_schema", schema: stripUnsupportedSchemaKeys(schema) } };
}

// Multi-turn call with prompt caching. Two cache_control breakpoints: the system
// block and the last message's content block. Anthropic's servers keep the
// computed prefix for 5 minutes (refreshed on each use) and bill cache reads at
// ~0.1x input price, so replayed conversation history is not recomputed.
async function callAnthropicConversation(apiKey, system, messages, model, maxTokens, outputConfig, tools) {
  /* The cache breakpoint goes on the LAST message, wherever the turn has got
     to. A lookup round appends two more messages, so the breakpoint moves and
     the round before it becomes part of the cached prefix - which is the whole
     reason a fetch costs one round trip rather than a re-read of the intake.

     Content that is already an array (tool_use, tool_result) is passed through
     rather than rebuilt. The five note tools only ever send strings, so their
     path through here is unchanged. */
  const msgs = messages.map((m, i) => {
    /* The breakpoint goes on the last USER message only. A trailing assistant
       message means one thing here: a paused server-tool turn being handed back
       for the API to continue, and that has to go back exactly as it arrived -
       its search results carry encrypted content the API decrypts, and a block
       we decorated is a block we changed. Earlier turns are sent exactly as
       they were before this parameter existed, string content and all, so the
       five note tools' cached prefix is byte-identical to the one they have
       been hitting. */
    const last = i === messages.length - 1 && m.role === "user";
    if (!last) return { role: m.role, content: m.content };
    const blocks = Array.isArray(m.content) ? m.content.slice() : [{ type: "text", text: m.content }];
    if (blocks.length) {
      blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: "ephemeral" } };
    }
    return { role: m.role, content: blocks };
  });
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages: msgs,
      ...(outputConfig ? { output_config: outputConfig } : {}),
      ...(tools && tools.length ? { tools } : {}),
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(`Anthropic API error ${response.status}: ${error?.error?.message || response.statusText}`);
  }

  return await response.json();
}

// Image blocks for the single-shot path only. Rebuilt from known keys rather
// than passed through, so a browser cannot smuggle arbitrary fields upstream.
// `validateConversation` is deliberately untouched: every note tool depends on
// its string-content guarantee, and widening it to carry images would widen the
// surface for all of them to serve one tool.
const MAX_IMAGES = 4;
const ALLOWED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
// Base64 characters, not decoded bytes. ~5.6 MB decoded each.
const MAX_IMAGE_CHARS = 7_500_000;
const MAX_IMAGE_CHARS_TOTAL = 15_000_000;

function sanitizeImages(raw) {
  if (raw === undefined || raw === null) return { images: [], ok: true };
  if (!Array.isArray(raw)) return { ok: false, error: "images must be an array." };
  if (raw.length > MAX_IMAGES) {
    return { ok: false, error: `At most ${MAX_IMAGES} images per request.` };
  }
  const images = [];
  let total = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "Each image must be an object." };
    }
    const mediaType = item.media_type;
    const data = item.data;
    if (!ALLOWED_IMAGE_TYPES.includes(mediaType)) {
      return { ok: false, error: "Images must be PNG, JPEG, or WebP." };
    }
    if (typeof data !== "string" || !data) {
      return { ok: false, error: "Each image needs base64 data." };
    }
    if (data.length > MAX_IMAGE_CHARS) {
      return { ok: false, error: "An image exceeds the size limit." };
    }
    if (!/^[A-Za-z0-9+/=]+$/.test(data)) {
      return { ok: false, error: "Image data must be base64." };
    }
    total += data.length;
    if (total > MAX_IMAGE_CHARS_TOTAL) {
      return { ok: false, error: "Combined image size exceeds the limit." };
    }
    images.push({ type: "image", source: { type: "base64", media_type: mediaType, data } });
  }
  return { images, ok: true };
}

async function callAnthropicApi(apiKey, systemPrompt, userPrompt, model, maxTokens, outputConfig, images) {
  const content = images && images.length
    ? [...images, { type: "text", text: userPrompt }]
    : userPrompt;
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: "user", content }],
      ...(outputConfig ? { output_config: outputConfig } : {}),
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(`Anthropic API error ${response.status}: ${error?.error?.message || response.statusText}`);
  }

  return await response.json();
}

async function callOpenAiApi(apiKey, systemPrompt, userPrompt, model, maxTokens) {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(`OpenAI API error ${response.status}: ${error?.error?.message || response.statusText}`);
  }

  return await response.json();
}

async function callGeminiApi(apiKey, systemPrompt, userPrompt, model, maxTokens) {
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      }),
    }
  );

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(`Gemini API error ${response.status}: ${error?.error?.message || response.statusText}`);
  }

  return await response.json();
}

// Returns learned stopwords/firstNames - public, no auth, generic vocabulary only.
/* ── House voice ───────────────────────────────────────────────────────
   The owning clinician's own writing style, authored locally and published to
   the API_PASSWORDS KV as markdown under voice-block:v1.

   WHY IT LIVES IN KV AND NOT IN THIS FILE
   This repo is public. The voice rules are personal and are derived from his
   own writing, so keeping them out of source is the point of the exercise.
   Composing them here rather than in the browser means they are never served
   to a client either - only the model ever sees them.

   WHAT IT MAY AND MAY NOT DO
   Style only. It never changes clinical content, never overrides a payer or
   regulatory requirement, and never licenses inventing a particular that was
   not supplied. The header below states that to the model, and the block is
   appended AFTER the tool's own system prompt so the clinical instructions are
   read first and win any conflict.

   toolRegister IS AN ALLOWLIST. A tool absent from it gets no voice block at
   all. That is how the BT note tool stays out: those notes are written for the
   technician who signs them and already carry that technician's own learned
   style card, and stacking a second voice on them would be wrong.

   FAILS OPEN. Missing key, malformed JSON, unbound KV, or enabled:false all
   yield exactly the prompt that shipped before any of this existed. */
/* WHICH TOOLS RECEIVE THE HOUSE VOICE, and why the one that does not.
 *
 * The mapping itself lives in KV, off in the block, which means a tool added to
 * NOTES_TOOLS can miss the voice entirely and nothing here would say so. That
 * already nearly happened: `bt` is excluded on purpose, but nothing in this repo
 * recorded that it was a decision rather than an oversight.
 *
 * So the decision is declared here and pinned by a test. Adding a tool without
 * an entry fails that test, which forces the question to be answered rather than
 * defaulted. "kv" means the block's own toolRegister decides the register; a
 * string means excluded, and the string is the reason. */
const VOICE_COVERAGE = {
  sap: "kv",
  sup: "kv",
  parent: "kv",
  assess: "kv",
  // Split on his ruling of 2026-08-04, rather than excluded whole. The stances
  // and the cited obligations reach BT because how a person is described and
  // what the ethics code requires belong to the practice; his voice card and his
  // discretionary calls do not, because the technician signs the note.
  bt: "kv",
  // Excluded, and not by oversight. The only model call this tool makes
  // transcribes a graph into JSON, where a style card has no prose to act on and
  // could only push the reader toward describing rather than reading. Every
  // sentence a clinician sees from this tool is composed in the browser from
  // computed values, so it is the analyst's own wording that carries the voice.
  graphva:
    "Its one model call returns JSON transcribed from a graph image, never prose. " +
    "The finding and its rationale are composed deterministically in the browser from computed " +
    "statistics, so there is no generated sentence for a style card to shape.",
};

const VOICE_KV_KEY = "voice-block:v1";

const VOICE_HEADER = [
  "HOUSE VOICE - style only.",
  "This describes how the clinician who owns this tool writes. Match the register.",
  "It does not change clinical content, does not override a payer or regulatory",
  "requirement, and never licenses inventing a detail that was not provided.",
  "Where it conflicts with anything above, what is above wins.",
].join("\n");

async function getVoiceBlock(env) {
  if (!env.API_PASSWORDS) return null;
  try {
    // cacheTtl bounds how long a republish takes to land. It also keeps the
    // composed system prompt byte-stable across the turns of one conversation,
    // which is what the Anthropic prompt cache needs to keep hitting.
    const raw = await env.API_PASSWORDS.get(VOICE_KV_KEY, { cacheTtl: 300 });
    if (!raw) return null;
    const block = JSON.parse(raw);
    return block && block.enabled === true ? block : null;
  } catch {
    return null;
  }
}

/* STANCES ride here rather than with the opinions, on his ruling of 2026-08-04:
   "always on, as framing, never as a recommendation." A stance is a commitment
   about how behaviour works and how a person is described, so gating it behind
   want_opinions would leave it silent in every document that is not asking for
   advice, which is every document. It governs description only and is told so
   explicitly, because the one way this goes wrong is a stance turning into a
   clinical recommendation nobody asked for. */
const STANCE_HEADER = [
  "HOW HE DESCRIBES PEOPLE - framing, not advice.",
  "These are standing commitments of the clinician who owns this tool. They",
  "change the words used to describe a person and why they did something. They",
  "never produce a recommendation, never add or soften a clinical fact, and never",
  "override the input or anything above.",
].join("\n");

/* An OBLIGATION is what his field requires of him, not what he prefers. He drew
   the distinction himself: "Even if it didn't [align with my personal ethics], I
   would defer to the ethics code because to not do so risks my credential and
   license." Attributing an ethics-code requirement to him personally would
   understate it, inviting a reader to weigh it against his judgement when it is
   not negotiable, so these cite the standard and never the clinician. They are
   also the one category the input does not overrule. */
const OBLIGATION_HEADER = [
  "PROFESSIONAL REQUIREMENTS - not preferences, and not negotiable.",
  "These come from the ethics code that governs this clinician's licence. Cite",
  "the standard, never the clinician, and never present one as a personal view.",
  "Unlike everything above, the input does not overrule these: where the input",
  "falls short of one, say so as a gap in the record rather than writing around",
  "it. Do not extend one beyond its stated scope.",
].join("\n");

export { VOICE_COVERAGE };

/* ── Prompts that live server-side ────────────────────────────────────────────

   Until 2026-08-16 the browser built the whole system prompt and posted it, so
   every prompt had to be downloadable for the tool to work, and this endpoint
   took `systemPrompt` straight from the request body. The scope check limited
   which TOOL a login could claim; nothing checked the prompt, so anyone holding
   a password could run any prompt they liked on the account's Anthropic key.

   For a tool in this set the system prompt is no longer the browser's to send.
   It comes from the prompt Worker, which has no public URL at all.

   A request that still carries one is REFUSED rather than quietly ignored.
   Ignoring it would leave a caller believing their prompt was used, and would
   leave this hole looking shut while it stayed open for anyone who kept sending
   the old shape.

   The browser still owns the per-note SUFFIX: the technician's learned style
   card and the sentence shape measured from what they typed today. Those are
   measured in the page and differ for every note, so they cannot live here. The
   suffix is appended exactly where the browser used to append it, which keeps
   the composed string byte-identical and keeps Anthropic's prefix cache hitting
   across a revision.

   ROLLOUT IS ONE TOOL AT A TIME, and the browser carries a matching flag. If the
   two ever disagree the caller gets a loud 400 rather than a silent fallback to
   a client prompt, which is the correct direction for the disagreement to fail
   in. */
/* EXPORTED AS FUNCTIONS, and not because anyone preferred it that way.

   workerd treats every named export of the entry module as a candidate
   entrypoint and refuses to start on one that is not a function or an
   ExportedHandler: "Incorrect type for map entry 'MAX_SYSTEM_SUFFIX'". The
   Worker then fails at BOOT, so every route 500s, not just the new one. Nothing
   catches it early either - the file parses, lints and type-checks fine, and it
   was the integration run under `wrangler pages dev` that caught it. So the
   constants stay module-private and the tests reach them through accessors. */
/* All five note tools, as of 2026-08-20. Nothing that posts to /api/llm-call is
   left off this list except graphva, which sends a short prompt inline from
   graphVA/app.js and has not migrated. */
const SERVER_PROMPT_TOOLS = new Set(["assess", "bt", "parent", "sap", "sup"]);

/* Prompts the store holds that are not a tool's own note prompt.

   Triage runs before the draft - "is anything here too thin to write from" -
   and it is a call to the model like any other, so a migrated tool must not
   send its text either. The browser names the kind and the Worker fetches it.
   Bounded rather than free-form: this value selects a key in a private store,
   so an unrecognised one is refused rather than passed through.

   "sap_triage" is the second kind and the reason kinds are a set rather than a
   boolean. sap triages with a prompt of its own - prompt hierarchies, mastery
   criteria, maintenance probes - and the generic one asks none of that. A
   migrated sap that fell back to "triage" would have been served a prompt that
   works, answers, and asks a clinician the wrong questions.

   "bt_triage" is the third, for the same reason and a sharper one. The generic
   prompt asks for counts and rates; the BT session note has those already, off
   the data collection, and asking again spends the technician's attention on
   what the EHR filled in for them. */
const PROMPT_KINDS = new Set([
  "bt_triage",
  "sap_triage",
  "triage",
  /* THE SAP DESIGN PAIR, added 2026-09-07 alongside the four-key pair above
     rather than replacing it. One prompt store serves both the production and
     the dev Pages projects, so replacing "sap" would hand the thirteen-section
     prompt to whichever client had not deployed yet. The old pair keeps serving
     production until production carries the new client, and then it can go. */
  "sap_design",
  "sap_design_triage",
]);

/* WHICH KINDS TAKE THE PER-NOTE STYLE BLOCK.
   A caller that believes it sent a style card must never be told nothing while
   the model never sees one, so a suffix sent to a kind that cannot use it is
   refused rather than dropped. What decides is what the call DOES: a triage
   call writes no prose, so nothing measured in the page belongs in it. A
   drafting call writes the note and takes the block, whether or not it happens
   to address its prompt by name. */
const SUFFIX_KINDS = new Set(["sap_design"]);

// The style card, the shape line and the intake-voice sentence together run to a
// few hundred words. This is a sanity bound on a field that reaches the model,
// not a business rule.
const MAX_SYSTEM_SUFFIX = 8000;

export function isServerPromptTool(tool) {
  return typeof tool === "string" && SERVER_PROMPT_TOOLS.has(tool);
}
// Sorted so a test can compare it without caring about insertion order.
export function serverPromptTools() {
  return [...SERVER_PROMPT_TOOLS].sort();
}
// Same reasoning, and an accessor for the same reason: a named export that is
// not a function takes the whole Worker down at boot. See the note above.
export function promptKinds() {
  return [...PROMPT_KINDS].sort();
}
export function maxSystemSuffix() {
  return MAX_SYSTEM_SUFFIX;
}
// Same accessor reasoning as promptKinds(). Exported so the browser-side list of
// drafting kinds can be pinned against this one rather than against a second
// hand-typed copy of it - see prompt-kind-suffix.spec.js.
export function suffixKinds() {
  return [...SUFFIX_KINDS].sort();
}

export function serverPromptRequest(body, tool) {
  if (!isServerPromptTool(tool)) return { serverSide: false };
  const b = body || {};
  if (typeof b.system === "string" || typeof b.systemPrompt === "string") {
    return {
      serverSide: true,
      error:
        "This tool composes its system prompt on the server. Send system_suffix " +
        "rather than system or systemPrompt.",
    };
  }
  const kind = typeof b.prompt_kind === "string" ? b.prompt_kind : "";
  if (kind) {
    if (!PROMPT_KINDS.has(kind)) {
      return { serverSide: true, error: "Unknown prompt_kind." };
    }
    // Refused rather than ignored, on the same reasoning as the system field
    // above: a caller that believes it sent a style card must not be told
    // nothing while the model never sees one. See SUFFIX_KINDS for which kinds
    // can use one at all.
    const kindSuffix = typeof b.system_suffix === "string" ? b.system_suffix : "";
    if (kindSuffix && !SUFFIX_KINDS.has(kind)) {
      return { serverSide: true, error: "This prompt takes no system_suffix." };
    }
    if (kindSuffix.length > MAX_SYSTEM_SUFFIX) {
      return { serverSide: true, error: "system_suffix is longer than this tool accepts." };
    }
    return { serverSide: true, kind, suffix: kindSuffix };
  }
  const suffix = typeof b.system_suffix === "string" ? b.system_suffix : "";
  if (suffix.length > MAX_SYSTEM_SUFFIX) {
    return { serverSide: true, error: "system_suffix is longer than this tool accepts." };
  }
  return { serverSide: true, suffix };
}

// Which key the store is asked for. A kind names a shared prompt; its absence
// means the tool's own. Exported so a test can state the mapping rather than
// infer it from a 503.
export function promptKeyFor(tool, kind) {
  return kind ? kind : tool;
}

/* Reproduces exactly what the browser used to build: the tool's prompt, then a
   blank line, then the per-note block. An empty or whitespace-only suffix adds
   nothing at all, because a trailing blank line would change the cached prefix
   for every note that has no style card yet. */
export function composeServerSystem(base, suffix) {
  if (typeof base !== "string" || !base) return null;
  return suffix && suffix.trim() ? base + "\n\n" + suffix : base;
}

/* FAILS CLOSED, and that is the whole difference between this and profileFetch.
   A missing style card costs a note some polish, so that one fails open. A
   missing prompt would mean falling back to whatever the client sent, which is
   the hole this exists to close, so this one refuses. */
const PROMPT_TIMEOUT_MS = 1500;
async function promptForTool(env, key) {
  if (!env.PROMPTS) return null;
  try {
    const res = await env.PROMPTS.fetch(
      "https://prompts.internal/system?tool=" + encodeURIComponent(key),
      { signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS) }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data.system === "string" && data.system ? data.system : null;
  } catch (err) {
    // The key is safe to log. Nothing a clinician typed reaches this call.
    console.error("prompt-api unreachable", key, err && err.name);
    return null;
  }
}

/* The composed expert prompt.
 *
 * The expert is the only key whose prompt is built at request time, because it
 * is the only one with a store behind it. `for` narrows the composition to the
 * shared records plus this tool's, so a rule the maintainer wrote for
 * supervision notes cannot reach a technician note.
 *
 * FAILS CLOSED like promptForTool, and for the same reason: a pass run against
 * an unknown prompt returns findings that look exactly like real ones. It
 * returns the composition detail as well as the text, so a draft can be traced
 * back to the exact set of records that wrote it - which is the rollback story
 * for committing straight to production.
 */
async function promptForExpert(env, forTool) {
  if (!env.PROMPTS) return null;
  try {
    const res = await env.PROMPTS.fetch(
      "https://prompts.internal/system?tool=expert&for=" + encodeURIComponent(forTool || ""),
      { signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS) }
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (typeof data.system !== "string" || !data.system) return null;
    return { system: data.system, sha256: data.sha256 || null, composed: data.composed || null };
  } catch (err) {
    // The tool id is safe to log. Nothing a clinician typed reaches this call.
    console.error("prompt-api unreachable", "expert", forTool, err && err.name);
    return null;
  }
}

/* ── Research: the expert goes and reads before it says anything ────────────
 *
 * THE GAP THIS CLOSES. The oracle argues from what the expert already knows,
 * which is the right shape for calibrating a reading and the wrong shape for a
 * question about what a payer's policy actually says today. Two of the five
 * bodies this expert is meant to carry are exactly that sort of question.
 *
 * A DIFFERENT MODEL, ON PURPOSE. Everything else here is pinned to Haiku 4.5,
 * because the question that phase asks is whether the KNOWLEDGE beats the hint
 * catalog and a larger model would answer a flattering different one. This
 * route is not that experiment. It reads sources and writes a report the
 * maintainer will argue with, nothing it returns reaches a note, and Haiku 4.5
 * cannot run the search tool at all. His ruling of 2026-08-30: Opus 5.
 *
 * IT SEARCHES A LIST HE APPROVED AND NOTHING ELSE. allowed_domains is the whole
 * control. A research tool that can read anything is a research tool that
 * launders a forum post into a rule that reaches every note, and the store has
 * no way to tell one source from another once the rule is written.
 *
 * IT TAKES NO CLINICAL TEXT, and that is a harder line here than anywhere else
 * on this Worker, because this is the one route whose input leaves the account:
 * a search query is sent to a search engine. The question is authored by the
 * maintainer about the field, never about a client.
 */
const RESEARCH_MODEL = "claude-opus-5";
const RESEARCH_MAX_TOKENS = 8000;
const MAX_RESEARCH_SEARCHES = 8;
const MAX_RESEARCH_CHARS = 4000;
const MAX_RESEARCH_TURNS = 8;
/* A paused turn is the API saying the search is still running, not an error.
   Continuing costs a round trip and nothing else, but an unbounded loop on it
   would spend the account's money with nobody watching. */
const MAX_RESEARCH_PAUSES = 4;

/* HIS LIST, of 2026-08-30, and the grouping is his too.
 *
 * The AMA was offered and left unticked. JABA and Behavior Analysis in Practice
 * are here already, through their publishers: JABA on Wiley, BAP on Springer.
 * Bare domains with no scheme, which is what the tool takes. */
export const RESEARCH_DOMAINS = Object.freeze([
  // Payer medical policy
  "aetna.com",
  "uhcprovider.com",
  "anthem.com",
  "cigna.com",
  "bcbs.com",
  // Federal and state payer rules
  "cms.gov",
  "medicaid.gov",
  "ecfr.gov",
  // Professional bodies
  "bacb.com",
  "abainternational.org",
  "apbahome.net",
  // Peer-reviewed literature
  "pubmed.ncbi.nlm.nih.gov",
  "ncbi.nlm.nih.gov",
  "pmc.ncbi.nlm.nih.gov",
  "onlinelibrary.wiley.com",
  "link.springer.com",
]);

const RESEARCH_SYSTEM = [
  "You are researching for a board-certified behavior analyst who maintains the knowledge an expert reviewer runs on.",
  "",
  "What you write here does not reach a note. It reaches one person, who will argue with it and then decide whether any of it becomes a rule. So your job is to be checkable, not to be persuasive.",
  "",
  "YOU CAN ONLY READ A FIXED LIST OF SOURCES. Payer medical policy, federal and state payer rules, the professional bodies, and the peer-reviewed literature. You cannot reach anything else and you should not try. If the answer is not in those sources, say so plainly and say where it would live.",
  "",
  "SEARCH BEFORE YOU ANSWER. This is asked of you because the answer changes, or because it is written down somewhere specific. An answer from memory is the one thing this route exists to avoid.",
  "",
  "REPORT WHAT THE SOURCE SAYS, NOT WHAT YOU CONCLUDE FROM IT. Quote or paraphrase closely, name which payer or which body said it, and say when. Where two sources disagree, say that they disagree rather than picking one.",
  "",
  "SAY WHAT YOU COULD NOT ESTABLISH. A gap named is worth more here than a gap filled in, because the person reading this is deciding what to put in front of every note.",
  "",
  "DO NOT WRITE THE RULE. He writes the rule. Ending with your own recommendation buries the evidence under an opinion he did not ask for, and the whole point of this is that he can see what is underneath.",
  "",
  "Do not explain the field to him. He works in it. Tell him what the source says.",
].join("\n");

/* Pure. Validate the question. It leaves the account in a search query, so it
   is checked here rather than trusted, and the check is exported so the shape
   rules are read directly rather than inferred from a 400. */
export function expertResearchRequest(body) {
  const b = body || {};
  const question = typeof b.question === "string" ? b.question.trim() : "";
  if (!question) return { error: "Enter a question." };
  if (question.length > MAX_RESEARCH_CHARS) return { error: "Question too long." };

  const raw = b.messages;
  if (raw !== undefined && !Array.isArray(raw)) return { error: "messages must be an array." };
  const list = Array.isArray(raw) ? raw : [];
  if (list.length > MAX_RESEARCH_TURNS) return { error: "This conversation is longer than this route carries." };
  const messages = [];
  for (const m of list) {
    if (!m || typeof m !== "object" || Array.isArray(m)) return { error: "Each turn must be an object." };
    if (m.role !== "user" && m.role !== "assistant") return { error: "Each turn must be from the user or the assistant." };
    /* PLAIN TEXT, DELIBERATELY, and it is worth saying why rather than leaving
       it to look like a shortcut. Carrying a previous turn's search results
       would mean round-tripping their encrypted_content through the browser
       untouched, which is both a bigger payload and a thing a page could
       corrupt into a 400. Sending the report instead means the model argues
       from what it wrote down - which is all the maintainer has too, and is
       the right constraint: if the report did not capture it, it is not
       established. */
    const content = typeof m.content === "string" ? m.content : "";
    if (!content.trim()) return { error: "Conversation has an empty turn." };
    if (content.length > MAX_MESSAGE_CHARS) return { error: "A turn is too long." };
    messages.push({ role: m.role, content: content });
  }
  return { question, messages };
}

/* Pure. Every source the answer actually cited, deduped, in the order they were
   first leaned on. NOT every page the search returned: a result the model read
   and did not use is not a source, and listing it would make the report look
   better evidenced than it is. */
/* Pure. The answer, across the whole turn.
 *
 * A continuation carries on the SAME assistant turn rather than restarting it,
 * so reading only the last response gives back a report with its opening
 * missing - and on a long search, the opening is where it says what it went
 * looking for. Joined with nothing between, because the model was mid-sentence
 * when it paused. */
export function researchReport(responses) {
  const all = Array.isArray(responses) ? responses : [responses];
  return all
    .flatMap((r) => (r && Array.isArray(r.content) ? r.content : []))
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("")
    .trim();
}

export function researchSources(responses) {
  /* Takes one response or the whole turn. A long search comes back as
     pause_turn and is continued, so the citations for a single question are
     spread across several responses and only the last one is what the caller
     ends up holding. Reading only that one drops everything the model found
     before it paused, which on a long search is most of what it found. */
  const all = Array.isArray(responses) ? responses : [responses];
  const seen = new Map();
  for (const block of all.flatMap((r) => (r && Array.isArray(r.content) ? r.content : []))) {
    if (!block || block.type !== "text" || !Array.isArray(block.citations)) continue;
    for (const c of block.citations) {
      if (!c || c.type !== "web_search_result_location" || typeof c.url !== "string") continue;
      if (seen.has(c.url)) continue;
      seen.set(c.url, { url: c.url, title: typeof c.title === "string" ? c.title : c.url });
    }
  }
  return Array.from(seen.values());
}

async function handleExpertResearch(request, env) {
  try {
    const secret = (env.ADMIN_SECRET ?? "").trim();
    const auth = request.headers.get("Authorization") || "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const payload = secret ? await readToken(token, secret) : null;
    if (!payload) return jsonRes(401, { error: "Not logged in." });
    // Before the body is read. This route spends real money per search and
    // sends its question to a search engine, so it is the maintainer's alone.
    if (payload.role !== "admin") return jsonRes(403, { error: "Research is admin only." });

    const body = await request.json();
    const parsed = expertResearchRequest(body);
    if (parsed.error) return jsonRes(400, { error: parsed.error });

    const apiKey = (env.ANTHROPIC_API_KEY ?? "").trim();
    if (!apiKey) return jsonRes(503, { error: "Server API key is not configured." });

    const tools = [
      {
        type: "web_search_20260209",
        name: "web_search",
        max_uses: MAX_RESEARCH_SEARCHES,
        allowed_domains: RESEARCH_DOMAINS.slice(),
      },
    ];

    /* The server-side loop. A long search turn comes back as pause_turn rather
       than as an answer, and the way to continue it is to hand the paused
       assistant message straight back untouched. Bounded, because this spends
       money on every iteration and nobody is watching it do so.

       WHAT IT CAN COST. max_uses is documented as a per-REQUEST cap, and a
       continuation is a new request, so I do not know that the counter carries
       across a pause. Read the ceiling as MAX_RESEARCH_SEARCHES per request
       across at most MAX_RESEARCH_PAUSES + 1 requests rather than as eight
       searches full stop. The number actually spent is summed below and
       returned as `searches`, so the console reports the real figure rather
       than the one this comment guesses at.

       The system prompt keeps its cache breakpoint on every request. The
       message-level one does not survive a pause, because the last message on a
       continuation is the paused assistant turn and that has to go back exactly
       as it arrived. Re-reading the conversation is the price of not touching
       it. */
    const convo = parsed.messages.concat([{ role: "user", content: parsed.question }]);
    // Every response in this turn, because the searches and the citations are
    // spread across all of them and only the last one carries the answer.
    const responses = [];
    let api = null;
    let searches = 0;
    for (let pause = 0; ; pause++) {
      api = await callAnthropicConversation(
        apiKey,
        RESEARCH_SYSTEM,
        convo,
        RESEARCH_MODEL,
        RESEARCH_MAX_TOKENS,
        null,
        tools
      );
      responses.push(api);
      searches += ((api.usage || {}).server_tool_use || {}).web_search_requests || 0;
      if (api.stop_reason !== "pause_turn" || pause >= MAX_RESEARCH_PAUSES) break;
      // Unchanged, exactly as received. The API decrypts what it sent us.
      convo.push({ role: "assistant", content: api.content });
    }

    const report = researchReport(responses);
    if (!report) return jsonRes(502, { error: "The research turn came back with nothing this console could read." });

    return jsonRes(200, {
      report,
      sources: researchSources(responses),
      searches,
      truncated: api.stop_reason === "max_tokens" || api.stop_reason === "pause_turn",
      usage: (api && api.usage) || null,
      model: RESEARCH_MODEL,
      domains: RESEARCH_DOMAINS.length,
    });
  } catch (error) {
    const m = error && error.message ? error.message : "unknown";
    console.error("Expert research error:", m);
    await notifyError(env, "expert-research", m, null, null, { request, status: 500, error, code: "unhandled" });
    return jsonRes(500, { error: error.message || "Internal server error" });
  }
}

/* ── The lookup: how a topic record gets off the index and into the answer ──
 *
 * WHAT THE TIERING IS FOR. Core rules are always in the prompt. Topic records
 * are not: the prompt carries one INDEX LINE each, and the body is fetched only
 * when the expert decides this intake needs it. That is what keeps the prompt
 * lean as the store grows, and it is why a commit no longer re-caches every
 * record behind it.
 *
 * WITHOUT THIS, THE INDEX IS A LIST OF THINGS THE EXPERT CANNOT READ. So the
 * fetch is a tool the model calls mid-turn, with ids it read from its own
 * prompt.
 *
 * IT STILL HOLDS NO CLINICAL TEXT. The expert asks BY ID, never by subject, so
 * the matching happens inside the model - which has already read the intake -
 * and the store never learns what the note was about. The tool schema has no
 * free-text field for exactly that reason: an id is the only thing it accepts.
 *
 * IT IS OFFERED ONLY WHEN THERE IS SOMETHING TO FETCH. No store, or a store
 * with no topic records in force for this tool, means no tool on the call and
 * no tokens spent describing one. Today that is every call, which is what makes
 * this safe to ship before the database exists: the first topic record he
 * commits is what turns it on.
 */
const KNOWLEDGE_TOOL_NAME = "knowledge_lookup";
/* Two, and the reason is not arithmetic. One round covers "read the index,
   fetch what this intake needs". A second covers "that record pointed at
   another". A third is the expert browsing rather than answering, and every
   round re-sends the whole turn. */
const MAX_LOOKUP_ROUNDS = 2;
const MAX_LOOKUP_IDS = 8;

/* Pure. Whether this call carries the lookup tool, and it takes the composition
   so that the thing it deliberately IGNORES is visible at the call site.

   IT IGNORES THE RECORD COUNT, AND THAT IS THE WHOLE POINT. Until 2026-08-30
   this was `composed.topic > 0`: no topic records in force meant no tool, which
   kept the call byte-identical to the one the five note tools were already
   making and made the feature safe to ship before the database existed. The
   glossary split ended that. 46 abbreviations came out of the expert prompt and
   became records fetched by id, so there is something to look up on every call
   whether or not he has ever written a rule - and a prompt that says "fetch
   rather than infer" with no tool attached is worse than the prompt that came
   before it, because those definitions used to simply be present.

   Restoring the count check would not fail a build or an assertion anywhere
   near itself. It would produce an expert that quietly guesses abbreviations
   again, on an empty store, which is the state this store spends its first day
   in. That is why this is a named function with a test rather than a `true`. */
export function expertLookupEnabled(composed) {
  return true;
}

function knowledgeTool() {
  return {
    name: KNOWLEDGE_TOOL_NAME,
    description:
      "Read the full text of records your system prompt lists but does not spell out. Two kinds are " +
      "listed there. Topic records appear in the KNOWLEDGE INDEX: fetch one when the intake falls " +
      "under that topic and the index line alone is not enough to act on. Glossary terms appear under " +
      "MORE TERMS, ON REQUEST: fetch one whenever that abbreviation is in the intake and you are not " +
      "certain of it, using the id gl_ followed by the abbreviation in lower case with any punctuation " +
      "removed. Every abbreviation listed there really does resolve. " +
      "Fetch rather than infer - an expansion guessed from surrounding words is the failure the " +
      "glossary exists to prevent, and it is worse than an unresolved one because everything " +
      "downstream believes it. " +
      "Otherwise ask only for ids you can see, and only for the ones this intake actually needs: a " +
      "topic record you fetch and do not use costs the clinician time and teaches this store the wrong " +
      "lesson about what is worth promoting. " +
      "Pass ids only. Never put anything the clinician wrote into this call.",
    /* NOT `strict: true`, and that is deliberate rather than an omission.
       Strict tool use rejects array constraints, so turning it on would mean
       dropping maxItems - and the cap that actually matters is the one
       expertLookupCalls applies to the ids before they reach the store, which
       is enforced whatever the model sends. maxItems stays as the budget the
       model is told about. */
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["ids"],
      properties: {
        ids: {
          type: "array",
          maxItems: MAX_LOOKUP_IDS,
          items: { type: "string" },
          description:
            "Ids, copied from the KNOWLEDGE INDEX or built from an abbreviation under MORE TERMS. " +
            "Ids only, never a subject or a quote.",
        },
      },
    },
  };
}

/* Pure. What the model actually asked for, or an empty list. Exported so the
   parsing is tested directly rather than inferred from a live call, which is
   the same reason knowledgeOp is exported. */
export function expertLookupCalls(api) {
  const blocks = (api && Array.isArray(api.content) ? api.content : []).filter(
    (b) => b && b.type === "tool_use" && b.name === KNOWLEDGE_TOOL_NAME
  );
  return blocks.map((b) => {
    const raw = b.input && Array.isArray(b.input.ids) ? b.input.ids : [];
    const ids = [];
    for (const id of raw) {
      // Same shape the store validates. Checked here too, because these reach a
      // query string on a Worker that has no public URL and no auth of its own.
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
      if (ids.indexOf(id) === -1) ids.push(id);
      if (ids.length >= MAX_LOOKUP_IDS) break;
    }
    return { toolUseId: b.id, ids };
  });
}

/* Pure, and the reason it is a function rather than three lines inside the loop
   is that it is the loop's TERMINATION. Every continue here costs a full
   re-send of the conversation to a paid API with nobody watching, so what makes
   it stop has to be something a test can walk rather than something a reader
   has to trace.

   Three ways to stop and one way to go on:
     done    the turn ended, or asked for nothing, or asked again after being
             told the well was dry
     refuse  the rounds are spent: answer the call, say so, and stop after
     fetch   read the records and carry on */
export function lookupRound({ round, told, stopReason, asked }) {
  if (stopReason !== "tool_use") return "done";
  if (told) return "done";
  if (!Array.isArray(asked) || !asked.length) return "done";
  return round >= MAX_LOOKUP_ROUNDS ? "refuse" : "fetch";
}

/* Pure. The tool_result blocks that answer one round.
 *
 * A record that is not in force comes back as a NAMED absence rather than as
 * nothing, because an expert that asked for a retired rule has to be able to
 * tell that from a store that is simply empty. Silence there would read as "no
 * such rule exists", and the expert would answer from its own prior. */
export function lookupResultBlocks(calls, records, exhausted) {
  const byId = new Map((records || []).map((r) => [r.id, r]));
  return calls.map((call) => {
    if (exhausted) {
      return {
        type: "tool_result",
        tool_use_id: call.toolUseId,
        content: "No further lookups are available on this turn. Answer with what you already have.",
      };
    }
    const parts = call.ids.map((id) => {
      const r = byId.get(id);
      if (!r) return `[${id}] is not in force. Do not treat that as a rule against it; it is simply not here.`;
      const lines = [`[${r.id}] ${r.title}`, r.applies ? `Applies: ${r.applies}` : "", r.rule];
      if (r.rationale) lines.push(`Why: ${r.rationale}`);
      return lines.filter(Boolean).join("\n");
    });
    return {
      type: "tool_result",
      tool_use_id: call.toolUseId,
      content: parts.length ? parts.join("\n\n") : "No well-formed ids were asked for.",
    };
  });
}

/* Pure. One row per record actually read, once, whatever the expert asked.
 *
 * DEDUPED, because a record asked for twice in one turn is one fetch. Counting
 * it twice would let a single confused turn nominate a record for promotion
 * into every note tool's prompt.
 *
 * A MISSING RECORD GETS NO ROW. There is nothing to elevate.
 *
 * answerMoved comes from the `used` list in the expert's own final answer: it
 * fetched these, and it says which of them changed what it wrote. That is his
 * ruling of 2026-08-30 - retrieved often AND the answer moved - and it costs
 * one array rather than a second model call. Absent stays null rather than
 * false, so "not measured" never counts as "did not move". */
export function fetchLogEntries({ calls, records, used, tool, subjectHash }) {
  const inForce = new Map((records || []).map((r) => [r.id, r]));
  const moved = new Set(Array.isArray(used) ? used.filter((u) => typeof u === "string") : []);
  const measured = Array.isArray(used);
  const seen = new Set();
  const entries = [];
  for (const call of calls || []) {
    for (const id of call.ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const rec = inForce.get(id);
      if (!rec) continue;
      entries.push({
        recordId: id,
        version: rec.version,
        tool: tool || null,
        subjectHash: subjectHash || null,
        answerMoved: measured ? moved.has(id) : null,
      });
    }
  }
  return entries;
}

/* WHY THE SUBJECT IS AN HMAC AND NOT A DIGEST.
 *
 * The log needs a stable per-note identity so a future read can tell eight
 * different notes from one note run eight times. A plain sha256 of the intake
 * would do that, and would also let anyone holding both the log and a candidate
 * intake confirm the match. Keying it removes that: same note, same value,
 * and nobody without the key can test a guess.
 *
 * The cost is that rotating ADMIN_SECRET stops old and new rows matching each
 * other. Nothing queries this column yet, and the degradation is graceful, so
 * that is the cheaper side of the trade. */
async function subjectHashFor(secret, intake) {
  if (!secret || typeof intake !== "string" || !intake) return null;
  const sig = await hmac(intake, secret);
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function knowledgeRecordsFor(env, ids) {
  if (!env.PROMPTS || !ids.length) return [];
  try {
    const res = await env.PROMPTS.fetch(
      "https://prompts.internal/knowledge/records?ids=" + encodeURIComponent(ids.join(",")),
      { signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS) }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.records) ? data.records : [];
  } catch (err) {
    // Ids only. Nothing a clinician typed reaches this call or this log line.
    console.error("knowledge lookup unreachable", ids.length, err && err.name);
    return [];
  }
}

/* Fire and forget by design. The log is evidence for a promotion he will decide
   on later, so it must never be the reason a clinician's pass fails or waits. */
function logKnowledgeFetches(env, ctx, entries) {
  if (!env.PROMPTS || !entries.length) return;
  const work = env.PROMPTS.fetch("https://prompts.internal/knowledge/fetch-log", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ entries }),
    signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS),
  }).catch((err) => console.error("knowledge fetch-log failed", err && err.name));
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
}

/* The expert's turn, lookups and all.
 *
 * Returns the final API response plus what was fetched, so the caller can log
 * the evidence and, on the pass, hand the console the exact records that wrote
 * the answer. With `lookup` null this is one call and nothing else, which is
 * the path every note tool takes today. */
async function runExpertTurn({ apiKey, system, messages, model, maxTokens, outputConfig, lookup }) {
  const tools = lookup ? [knowledgeTool()] : null;
  const convo = messages.slice();
  const calls = [];
  const records = [];
  let api = null;
  // Set once the model has been told the well is dry. If it asks again after
  // that, the loop stops rather than answering "no further lookups" forever -
  // every turn of that costs a full re-send of the conversation, and nothing is
  // watching this spend.
  let told = false;

  for (let round = 0; ; round++) {
    api = await callAnthropicConversation(apiKey, system, convo, model, maxTokens, outputConfig, tools);
    if (!tools) break;

    const asked = expertLookupCalls(api);
    const next = lookupRound({ round, told, stopReason: api.stop_reason, asked });
    if (next === "done") break;

    // A refusal still ANSWERS. A tool_use left without a tool_result is a turn
    // the model cannot finish, so the well being dry is something it is told
    // rather than something it runs into.
    const exhausted = next === "refuse";
    if (exhausted) told = true;
    const wanted = exhausted ? [] : asked.flatMap((c) => c.ids).filter((id, i, all) => all.indexOf(id) === i);
    const found = await knowledgeRecordsFor(lookup.env, wanted);

    calls.push(...asked);
    for (const r of found) if (!records.some((x) => x.id === r.id)) records.push(r);

    convo.push({ role: "assistant", content: api.content });
    convo.push({ role: "user", content: lookupResultBlocks(asked, found, exhausted) });
  }

  return { api, calls, records };
}

/* THE BROWSER NEVER NAMES THE UPSTREAM PATH.
 *
 * The console is a page, and a page that could choose which internal path this
 * Worker fetches would be a hole straight into a Worker that has no public URL
 * and does no auth of its own. So the console names an OPERATION, this map turns
 * it into a path, and anything not in the map is a 400 rather than a fetch.
 *
 * /knowledge/fetch-log is deliberately absent. Elevation evidence decides which
 * rules get promoted into every note tool's prompt, so a page that could post
 * its own fetch records could manufacture a promotion. Only this Worker writes
 * that log, server-side, during a real expert call.
 */
const KNOWLEDGE_OPS = {
  list: { method: "GET", path: "/knowledge", params: [] },
  proposals: { method: "GET", path: "/knowledge/proposals", params: ["state"] },
  candidates: { method: "GET", path: "/knowledge/candidates", params: ["minFetches", "minMoved", "since"] },
  history: { method: "GET", path: "/knowledge/history", params: ["id"] },
  propose: { method: "POST", path: "/knowledge/propose" },
  commit: { method: "POST", path: "/knowledge/commit" },
  reject: { method: "POST", path: "/knowledge/reject" },
  retire: { method: "POST", path: "/knowledge/retire" },
};

/* Pure, so the allowlist can be tested without a Worker. Returns the upstream
   path to fetch, or an error naming what was wrong. */
export function knowledgeOp(op, method, params) {
  if (typeof op !== "string" || !Object.prototype.hasOwnProperty.call(KNOWLEDGE_OPS, op)) {
    return { error: "Request not allowed." };
  }
  const spec = KNOWLEDGE_OPS[op];
  if (spec.method !== method) return { error: "Request not allowed." };
  if (spec.method === "POST") return { path: spec.path };

  const search = new URLSearchParams();
  for (const key of spec.params) {
    const v = params && typeof params.get === "function" ? params.get(key) : null;
    // Bounded rather than trusted. These reach a query string on an internal
    // Worker, and none of them is ever anything a clinician typed.
    if (typeof v === "string" && v !== "" && v.length <= 64 && /^[A-Za-z0-9_-]+$/.test(v)) {
      search.set(key, v);
    }
  }
  const qs = search.toString();
  return { path: spec.path + (qs ? "?" + qs : "") };
}

/* The console's only way to the store. Admin only, checked before the body is
   read, exactly as the oracle does it. */
async function handleExpertKnowledge(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const payload = secret ? await readToken(token, secret) : null;
  if (!payload || payload.role !== "admin") {
    return jsonRes(403, { error: "The knowledge store is admin only." });
  }
  if (!env.PROMPTS) return jsonRes(503, { error: "Knowledge store not connected." });

  const url = new URL(request.url);
  const resolved = knowledgeOp(url.searchParams.get("op"), request.method, url.searchParams);
  if (resolved.error) return jsonRes(400, { error: resolved.error });

  const init = { method: request.method, signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS) };
  if (request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonRes(400, { error: "Request unreadable." });
    }
    // Stamped here rather than taken from the page, so the record says who
    // actually approved it rather than who the page claimed.
    init.body = JSON.stringify({ ...body, author: payload.kid || "admin" });
    init.headers = { "content-type": "application/json" };
  }

  try {
    const res = await env.PROMPTS.fetch("https://prompts.internal" + resolved.path, init);
    const text = await res.text();
    return new Response(text, {
      status: res.status,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  } catch (err) {
    console.error("knowledge store unreachable", resolved.path, err && err.name);
    return jsonRes(503, { error: "The knowledge store did not answer. Nothing was changed." });
  }
}

/* Which layers a tool's DOCUMENTS take. Absent means all of them, which keeps
   every existing tool behaving exactly as before. An advisory call ignores this
   and takes everything - see layersFor.

   BT is the reason this exists. His ruling of 2026-08-04 split it rather than
   including or excluding it whole: "give bt the stances and obligations but not
   the voice card or the calls." A BT note is written for and signed by the
   technician, so his sentence habits and his discretionary calls do not belong
   in it - but how a person is described, and what the ethics code requires,
   belong to the practice rather than to whoever holds the pen. BT also draws its
   obligations from the RBT code rather than the analyst code, which the block
   handles by giving it its own register. */
function layersFor(block, tool, advisory) {
  // An advisory call is HIM answering, so it takes the whole stack whatever the
  // tool's documents take. His ruling of 2026-08-05: "'What would you do here'
  // should draw on my clinical voice, registers, the system's accumulated domain
  // knowledge, and my opinions to answer so that it isn't a canned answer but as
  // close to a certified Bx analyst answering as possible." The split above
  // governs what goes into a document the technician signs. The answer is read
  // by the technician and signed by nobody.
  if (advisory) return ALL_LAYERS;
  const l = block.toolLayers && block.toolLayers[tool];
  return Array.isArray(l) ? l : ALL_LAYERS;
}
const ALL_LAYERS = ["core", "register", "stances", "obligations", "opinions"];

/* The register an advisory call answers in, where it differs from the one the
   tool writes its documents in.

   BT writes in `technician-note`, a register with no voice card and no calls of
   his in it - correct for a note the technician signs, and empty for a question
   they ask him. `toolAdvice` moves the answer onto the register he actually
   addresses staff in and the one his clinical calls are filed under. */
function advicePart(block, tool, advisory, part) {
  if (!advisory || !block.toolAdvice) return null;
  const a = block.toolAdvice[tool];
  return a && typeof a[part] === "string" ? a[part] : null;
}
const adviceRegister = (block, tool, advisory) => advicePart(block, tool, advisory, "register");

export function composeVoice(system, block, tool, opts) {
  if (typeof system !== "string" || !block || !tool) return system;
  const register = block.toolRegister && block.toolRegister[tool];
  if (!register) return system; // allowlist: unlisted tools get nothing
  const advisory = opts && opts.wantsRecommendation === true;
  const layers = layersFor(block, tool, advisory);
  const parts = [
    layers.includes("core") ? block.core : null,
    layers.includes("register") ? (block.registers || {})[adviceRegister(block, tool, advisory) || register] : null,
  ].filter((p) => typeof p === "string" && p.trim());
  // Stances and obligations take BOTH registers on an advisory call. The tool's
  // own carries what binds whoever acts on the answer - a technician asking gets
  // the RBT code, which is the code they work under - and the advice register
  // carries how he addresses a person who brought him a question.
  // Registers overlap heavily - a stance that holds when he documents usually
  // holds when he teaches - so the two lists are merged card by card rather than
  // concatenated, or the shared ones arrive twice.
  const both = (map) => {
    const own = (map || {})[register];
    const adv = (map || {})[adviceRegister(block, tool, advisory) || register];
    if (!adv || adv === own) return own;
    const seen = new Set();
    return [own, adv].filter(Boolean).join("\n\n").split(/\n{2,}/)
      .map((card) => card.trim()).filter((card) => card && !seen.has(card) && seen.add(card))
      .join("\n\n");
  };
  const stance = layers.includes("stances") ? both(block.stances) : null;
  const obligation = layers.includes("obligations") ? both(block.obligations) : null;
  const has = (v) => typeof v === "string" && v.trim();
  if (!parts.length && !has(stance) && !has(obligation)) return system;
  let out = parts.length ? `${system}\n\n${VOICE_HEADER}\n\n${parts.join("\n\n")}` : system;
  if (has(stance)) out = `${out}\n\n${STANCE_HEADER}\n\n${stance}`;
  // Obligations ride here too, and for the same reason as stances: a
  // professional requirement that only surfaced when a tool asked for advice
  // would be absent from every document that has to satisfy it. Unlike an
  // opinion it is never his preference and is never overruled by the input.
  if (has(obligation)) out = `${out}\n\n${OBLIGATION_HEADER}\n\n${obligation}`;
  return out;
}

/* ── The opinions block ───────────────────────────────────────────────────────

   The voice block governs HOW something is written. This governs WHAT he would
   decide where the data does not decide it, so it is gated far harder.

   His rulings, 2026-08-04:
     1  MARKED BY STRENGTH. `preference` is flagged in the output as his
        preference. `default` and `firm` read as ordinary clinical statements.
     2  FIRES ONLY WHEN ASKED. The caller must set want_opinions. An opinion
        never fills a silence in the input, and no tool gets it by default.
     3  THE INPUT WINS, AND HE IS TOLD. On a conflict the document follows the
        input and the model says which opinion it set aside and why.

   Ruling 2 is why this can carry ruling 3's notice at all: a call that asks for
   a recommendation is already advisory, so the notice has somewhere to go
   without touching any tool's JSON schema.

   Only `call` records reach the published block. Stances - his commitments about
   how behaviour works - are stored locally and excluded, because an always-on
   framing instruction is a far larger change than a gated recommendation and he
   has not ruled on it. */
const OPINIONS_HEADER = [
  "HIS CLINICAL JUDGEMENT - discretionary calls only.",
  "Each entry below is a choice this clinician tends to make where several options",
  "are defensible. None of it is a finding, and none of it is evidence.",
  "",
  "1. SCOPE IS BINDING. An entry applies only inside its stated scope. Do not",
  "   generalise it to a neighbouring population, setting, or behaviour.",
  "2. NEVER INVENT A REASON. Use the reason quoted in the entry, or give none.",
  "   Do not supply a clinical rationale the entry does not carry.",
  "3. THE INPUT WINS. Where the input contradicts an entry, follow the input,",
  "   leave the entry out of the document, and state plainly which entry you set",
  "   aside and what in the input overruled it.",
  "4. MARKING. An entry marked `preference` must be attributed to him in the",
  "   output as his preference. `default` and `firm` entries need no attribution.",
  "5. This never overrides the input, a payer or regulatory requirement, or",
  "   anything above. It never licenses inventing a detail that was not provided.",
].join("\n");

export function composeOpinions(system, block, tool, opts) {
  if (typeof system !== "string" || !block || !tool) return system;
  // Ruling 2: an opinion never fills silence. Absent an explicit request, this
  // is a no-op, which is also the behaviour for every tool that never adopts it.
  if (!opts || opts.wantsRecommendation !== true) return system;
  const register = block.toolRegister && block.toolRegister[tool];
  if (!register) return system; // same allowlist as the voice block
  if (!layersFor(block, tool, true).includes("opinions")) return system;
  const entries = (block.opinions || {})[advicePart(block, tool, true, "opinions") || register];
  if (typeof entries !== "string" || !entries.trim()) return system;
  return `${system}\n\n${OPINIONS_HEADER}\n\n${entries}`;
}

// Admin-only, read-only: check what is live without reaching for wrangler.
// Publishing goes through `wrangler kv key put`, so this Worker has no write
// path to its own voice.
async function handleVoiceBlockRead(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const payload = secret ? await readToken(auth.replace(/^Bearer\s+/i, ""), secret) : null;
  if (!payload || payload.role !== "admin") return jsonRes(401, { error: "Admin access required." });
  if (!env.API_PASSWORDS) return jsonRes(503, { error: "Storage not configured." });
  const raw = await env.API_PASSWORDS.get(VOICE_KV_KEY);
  if (!raw) return jsonRes(200, { present: false });
  try {
    const block = JSON.parse(raw);
    return jsonRes(200, {
      present: true,
      enabled: block.enabled === true,
      version: block.version ?? null,
      updatedAt: block.updatedAt ?? null,
      registers: Object.keys(block.registers || {}),
      toolRegister: block.toolRegister || {},
      coreWords: (block.core || "").split(/\s+/).filter(Boolean).length,
    });
  } catch {
    return jsonRes(500, { present: true, error: "Stored voice block is not valid JSON." });
  }
}

async function handleScrubConfig(request, env) {
  if (!env.API_PASSWORDS) return jsonRes(200, { stopwords: [], firstNames: [] });
  const raw = await env.API_PASSWORDS.get("scrub-overrides:v1");
  const data = raw ? JSON.parse(raw) : {};
  return jsonRes(200, { stopwords: data.stopwords || [], firstNames: data.firstNames || [] });
}

// Admin-only: manage the problem-strings queue fed to the nightly learning run.
async function handleScrubLearn(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const payload = secret ? await readToken(token, secret) : null;
  if (!payload || payload.role !== "admin") return jsonRes(401, { error: "Admin access required." });
  if (!env.API_PASSWORDS) return jsonRes(503, { error: "Storage not configured." });
  const kv = env.API_PASSWORDS;
  const KV_KEY = "scrub-learn:v1";

  if (request.method === "GET") {
    const raw = await kv.get(KV_KEY);
    return jsonRes(200, { items: raw ? JSON.parse(raw) : [] });
  }
  if (request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return jsonRes(400, { error: "Invalid body." }); }
    const text = (body.text ?? "").trim();
    if (!text) return jsonRes(400, { error: "Enter a test string." });
    const raw = await kv.get(KV_KEY);
    const items = raw ? JSON.parse(raw) : [];
    items.push({ text, submittedAt: new Date().toISOString() });
    await kv.put(KV_KEY, JSON.stringify(items));
    return jsonRes(200, { ok: true, count: items.length });
  }
  if (request.method === "DELETE") {
    await kv.put(KV_KEY, JSON.stringify([]));
    return jsonRes(200, { ok: true });
  }
  return jsonRes(405, { error: "Method not allowed." });
}

// Admin-only: view current scrub overrides state (last run, digest, word counts).
async function handleScrubOverrides(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const payload = secret ? await readToken(token, secret) : null;
  if (!payload || payload.role !== "admin") return jsonRes(401, { error: "Admin access required." });
  if (!env.API_PASSWORDS) return jsonRes(503, { error: "Storage not configured." });
  const raw = await env.API_PASSWORDS.get("scrub-overrides:v1");
  const data = raw ? JSON.parse(raw) : { stopwords: [], firstNames: [], lastRun: null, digest: null };
  const sugRaw = await env.API_PASSWORDS.get("scrub-suggestions:v1");
  const pending = sugRaw ? JSON.parse(sugRaw) : [];
  return jsonRes(200, { ...data, pending: pending.length });
}

// Admin-only review queue. The nightly run only ever PROPOSES stopwords (never removes
// names, never weakens detection); a human approves each one here before it goes live.
async function handleScrubSuggestions(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const payload = secret ? await readToken(token, secret) : null;
  if (!payload || payload.role !== "admin") return jsonRes(401, { error: "Admin access required." });
  if (!env.API_PASSWORDS) return jsonRes(503, { error: "Storage not configured." });
  const kv = env.API_PASSWORDS;
  const SUG_KEY = "scrub-suggestions:v1";

  if (request.method === "GET") {
    const raw = await kv.get(SUG_KEY);
    return jsonRes(200, { suggestions: raw ? JSON.parse(raw) : [] });
  }

  if (request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return jsonRes(400, { error: "Invalid body." }); }
    const id = body.id;
    const decision = body.decision;
    if (!id || (decision !== "approve" && decision !== "reject")) {
      return jsonRes(400, { error: "Decision missing." });
    }
    const raw = await kv.get(SUG_KEY);
    const suggestions = raw ? JSON.parse(raw) : [];
    const match = suggestions.find((s) => s.id === id);
    if (!match) return jsonRes(404, { error: "Suggestion not found." });

    if (decision === "approve") {
      // Promote the term into the live stopword list the client reads via /api/scrub-config.
      const ovRaw = await kv.get("scrub-overrides:v1");
      const ov = ovRaw ? JSON.parse(ovRaw) : { stopwords: [], firstNames: [] };
      const term = (match.term || "").toLowerCase().trim();
      const stopwords = Array.from(new Set([...(ov.stopwords || []), term].filter(Boolean)));
      await kv.put("scrub-overrides:v1", JSON.stringify({ ...ov, stopwords }));
    }
    // Both approve and reject remove the suggestion from the queue.
    await kv.put(SUG_KEY, JSON.stringify(suggestions.filter((s) => s.id !== id)));
    return jsonRes(200, { ok: true });
  }

  return jsonRes(405, { error: "Method not allowed." });
}

// Trigger the learning run. Accepts an admin login token (manual button) OR the
// CRON_SECRET shared secret (the scheduled GitHub Action, which can't log in).
async function handleScrubRun(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const cronSecret = (env.CRON_SECRET ?? "").trim();
  const adminSecret = (env.ADMIN_SECRET ?? "").trim();
  const isCron = cronSecret && timingSafeEqual(token, cronSecret);
  const payload = adminSecret ? await readToken(token, adminSecret) : null;
  const isAdmin = payload && payload.role === "admin";
  if (!isCron && !isAdmin) return jsonRes(401, { error: "Admin access required." });
  // The report goes back verbatim. A bare ok is what let this job answer "fine" on every
  // run for two months while writing nothing; now the caller sees what it considered,
  // what it queued, and how much backlog is left.
  const report = await runScrubLearning(env);
  return jsonRes(report.ok ? 200 : 502, report);
}

// Constant-time string comparison to avoid leaking the secret via timing.
function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// normalizeTerm comes from worker/nonpii-suggest.js, shared with the page rule.

// Add terms to a pending review queue, deduped by term. A repeat bumps count/lastSeen
// instead of adding a row, so the queue stays a vocabulary set, not an event log.
async function enqueueTerms(kv, key, terms, source) {
  const raw = await kv.get(key);
  const list = raw ? JSON.parse(raw) : [];
  const now = new Date().toISOString();
  const index = new Map(list.map((e) => [e.term, e]));
  for (const term of terms) {
    if (!term) continue;
    const existing = index.get(term);
    if (existing) {
      existing.count = (existing.count || 1) + 1;
      existing.lastSeen = now;
    } else {
      const entry = { term, source, count: 1, firstSeen: now, lastSeen: now };
      list.push(entry);
      index.set(term, entry);
    }
  }
  await kv.put(key, JSON.stringify(list));
}

// A word that holds a first name never goes on the non-PII live list (the user's
// ruling, 15 Dec 2026). Returns the refusal, or null when the word may go on.
async function refusesFirstName(kv, list, term) {
  if (list !== "nonpii") return null;
  let learned;
  // With the learned names unread, the word cannot be called safe to accept.
  try { learned = await learnedFirstNames(kv); } catch { return jsonRes(503, { error: "Storage unavailable." }); }
  return holdsFirstName(term, learned) ? jsonRes(409, { error: "On the first-names list." }) : null;
}

// Commit a term to the appropriate LIVE list. "pii" -> force-detect (firstNames in
// scrub-overrides, synced to clients via /api/scrub-config). "nonpii" -> the detection
// exclusion whitelist (nonpii:v2, which only an admin writes). Both callers ask
// refusesFirstName first.
async function commitTerm(kv, list, term) {
  if (list === "pii") {
    const ovRaw = await kv.get("scrub-overrides:v1");
    const ov = ovRaw ? JSON.parse(ovRaw) : { stopwords: [], firstNames: [] };
    const firstNames = Array.from(new Set([...(ov.firstNames || []), term].filter(Boolean)));
    await kv.put("scrub-overrides:v1", JSON.stringify({ ...ov, firstNames }));
  } else {
    const terms = await readList(kv, NONPII_LIVE_KEY);
    if (!terms.some((e) => e.term === term)) {
      await kv.put(NONPII_LIVE_KEY, JSON.stringify(terms.concat([{ term, certifiedAt: new Date().toISOString() }])));
    }
  }
}

// Remove a term from the appropriate LIVE list (admin pruning a bad entry).
async function removeTerm(kv, list, term) {
  if (list === "pii") {
    const ovRaw = await kv.get("scrub-overrides:v1");
    const ov = ovRaw ? JSON.parse(ovRaw) : { stopwords: [], firstNames: [] };
    const firstNames = (ov.firstNames || []).filter((t) => t !== term);
    await kv.put("scrub-overrides:v1", JSON.stringify({ ...ov, firstNames }));
  } else {
    const terms = await readList(kv, NONPII_LIVE_KEY);
    await kv.put(NONPII_LIVE_KEY, JSON.stringify(terms.filter((e) => e.term !== term)));
  }
}

// Any authenticated user: silently enqueue bare scrubbed words into the PII review queue.
// The client only sends words NOT already in its FIRST_NAMES dictionary, and never any
// surrounding text - this is PHI-safe name-vocabulary capture, nothing more.
/* ── Audit / usage events ──────────────────────────────────────────
   Content-free by construction, and re-validated HERE rather than trusted from
   the browser: a modified client must not be able to turn an append-only audit
   log into a place where note text ends up on a server.

   The allowlist is the control. Event type must match a known name, and every
   data value is coerced to a number, a boolean, or a short token-shaped string
   - a sentence cannot survive that, whatever the client sends.

   Stored per technician (`kid` from the session token, which is the login code's
   identity) so a supervisor can see engagement over time. 400-day TTL: long
   enough to be a record, bounded so it cannot accumulate forever. */

/* THE ALLOWLIST WAS SILENTLY DROPPING THREE EVENT TYPES THE BROWSER EMITS.
   Found 2026-08-16 while chasing why a note ran to two and a half times its
   intake. `note_register` is the register measurement, 16 numbers taken on
   every draft, and the whole downstream is built for it: weekly.js filters for
   the type, index.js folds three of its fields into the shape profile, and
   validate.js raised its own key cap to 24 twice, "as note_register grew", with
   a test pinning the gap. None of it ever ran, because the event died here.
   `bt-profiles.shape_profile` held 0 rows on the day this was found, against
   110 correction events, which is the observable end of that chain.
   `recommendation` and `capture` were dropped the same way. Unlike
   VOICE_COVERAGE, which records every exclusion and why, nothing here recorded a
   decision to exclude any of them, so this was an oversight rather than a
   ruling. */
export const AUDIT_TYPES = new Set([
  "note_generated",
  "note_register",
  // The post-pass counts. Added in the same commit as the browser call that
  // emits it, because the three events above show what happens when those two
  // are added in different ones.
  "note_postpass",
  /* Which advisory hint codes a draft actually raised, one key per code. Added
     in the same commit as the browser call that emits it, for the reason the
     block above gives: note_register, recommendation and capture were each
     emitted for months into an allowlist that did not name them. */
  "note_hints",
  /* The type-time screen list, added in the same commit as the call that emits
     it. Counts and a pass name: how many words the technician had cleared that
     this note would otherwise have flagged, and how many of those a role cue
     took back anyway. The words themselves are never in it and there is no
     route that carries them, so this is the only place the feature is visible
     to anybody but the technician who typed. */
  "phi_screen",
  "phi_screen_answer",
  "gap_questions",
  "revision",
  "note_copied",
  "recommendation",
  "capture",
  /* THE SAME OVERSIGHT, FIVE MORE TIMES, found 2026-09-03 by scanning the emit
     calls instead of reading this list. engine.jsx has emitted all five for as
     long as each feature has existed, and none of them has ever been stored:
     sanitizeAuditEvent returns null on an unnamed type, handleAudit answers 200
     with stored:0 because zero-accepted and nothing-to-do share a response
     shape, and the browser reads that 200 as success and drops the batch. This
     destroys rather than delays, which is what separates it from the in-flight
     bug in notes-gate.js.

     What each one answers, and none of it is a word of a note:
       expert_pass             how much the expert says on a real note, beside
                               what the catalog said on the same one
       corrections_pass        how many corrections the pass proposed and how
                               many became marks
       corrections_mark        whether a technician kept a correction or undid it
       corrections_done        the same question totalled over a whole note
       function_claim_answered which function claim was raised and which option
                               was chosen, both closed vocabularies

     The two string values are short slugs by construction - kind is one of
     attention, escape or tangible and option is one of after, before, both or
     other - so the value rule below admits them unchanged and admits nothing
     else. Adding a name here has never been the hard part; noticing was. A
     source scan in audit-events.spec.js now fails on the next one. */
  "expert_pass",
  "corrections_pass",
  "corrections_mark",
  "corrections_done",
  "function_claim_answered",
  /* THE PARTICULARS CHECK (DEV-3), added in the same commit as the browser
     call that emits it. How many particulars the first draft lost, how many
     the page put back, and how many it listed in the panel instead, by kind.
     Integers only: never the number, the quote or the code it found. */
  "particulars",
  /* The expert's questions answered in the NoMe panel (2026-10-04,
     expert-questions.js): how many were answered and how many were shown, two
     integers and never a word of a question or an answer. */
  "expert_questions_answered",
  /* WHERE THE RETYPING HAPPENED, added 2026-09-03. note_copied has carried
     `edited` for a note since the beginning; this carries the same characters
     split by the narrative section they were spent in, one integer per section
     id, and only for the sections that changed. The value rule below admits the
     counts and refuses everything else, which is what keeps a section id from
     ever arriving with a sentence attached to it. */
  "note_retyped",
  /* THE TWO DESIGN-CHANNEL EVENTS, added 2026-09-07 in the same commit as the
     browser calls that emit them, which is what the block above exists to
     insist on.

     They answer the two questions the SAP rebuild cannot answer any other way.
     another_way says which blocks clinicians reject the tool's design on - if
     one section draws every press, that section's prompt is wrong rather than
     that clinician being fussy. coherence_answered says how often the plan
     really does disagree with itself and which of the four kinds it was, which
     is the only way to find out whether the check earns the space it takes.

     Both carry a closed vocabulary and no prose: a section id, and a kind that
     is one of four. No sentence of a plan travels here because a check fired
     on it. */
  "another_way",
  "coherence_answered",
  /* APPROVING A CHANGE, added 2026-09-16 in the same commit as the browser call
     that emits it, which is what the block above exists to insist on.

     It is the one disposition the old row could not record. Reverting,
     rewording and doing nothing were all it could tell apart, and doing nothing
     is the weakest evidence there is: a technician who never read a sentence
     and one who read it and agreed leave the same trace. This separates them.

     It carries the triage round and nothing else. Not the sentence, not which
     sentence, not the question that produced it. The maintainer's rule on this
     ledger has not moved: counts and pass names, never the word. */
  "suggestion_approved",
  /* THE QUEUE SEND, added 2026-09-20 in the same commit as the browser call
     that emits it, which is what the block above exists to insist on. It was
     caught by audit-events.spec.js before it ever ran, which is that scan
     doing exactly the job its comment claims.

     It answers two questions nothing else can. How many changes a technician
     queues before spending a turn, which says whether one-send-for-the-whole
     -note was the right shape or whether they send one at a time anyway. And
     how much wording they are holding out by the time they send, which is the
     tool's own disagreement rate with them, measured rather than assumed.

     Counts and token totals. Not a word of what was asked, not a word of what
     was held out, and not a word of the note either was about. */
  "corrections_ask_send",
  /* HOW THE TRIAGE QUESTIONS GOT ANSWERED, added 2026-10-03 in the same commit
     as the browser call that emits it. His words: "I do want some reporting on
     BT note tool use so that I can guide their performance. Can't do that
     blind. It is a little oos for now, but let's track accepted-as-is."

     One event per Send that finishes a round: how many questions took a
     suggestion as offered, how many took one and reworded it, how many were
     answered in the technician's own words, and how many were left alone, plus
     the round. Tracked only; the view that reads it is on his Later list. This
     type is held to those integer keys by AUDIT_INTEGER_KEYS below, so not even
     the short slugs the general rule admits can ride in it. */
  "triage_answers",
]);

/* Types whose data is a fixed set of integer counts and nothing else. Any key
   not listed is dropped and any value that is not a finite number is dropped,
   so a modified client cannot put a word in these through a slug value. */
export const AUDIT_INTEGER_KEYS = {
  triage_answers: ["accepted_as_is", "edited", "own_words", "not_refined", "round"],
  // "Is this a name?" on a tapped word: three 0-or-1 counts, never the word.
  phi_screen_answer: ["cleared", "confirmed", "document"],
};

export function sanitizeAuditEvent(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.type !== "string" || !AUDIT_TYPES.has(raw.type)) return null;
  const tool = typeof raw.tool === "string" && /^[a-z0-9_-]{1,16}$/.test(raw.tool) ? raw.tool : null;
  const ts = Number.isFinite(raw.ts) ? Math.round(raw.ts) : Date.now();
  const data = {};
  const src = raw.data && typeof raw.data === "object" ? raw.data : {};
  const integerKeys = AUDIT_INTEGER_KEYS[raw.type];
  if (integerKeys) {
    for (const k of integerKeys) {
      const v = src[k];
      if (typeof v === "number" && Number.isFinite(v)) data[k] = Math.max(0, Math.round(v));
    }
    return { type: raw.type, tool, ts, data };
  }
  /* 24, matching MAX_METRIC_KEYS in the profile app rather than sitting under
     it. note_register sends 16 and the overflow here is dropped silently, so a
     lower cap in front would throw away whichever keys happened to sort last
     and say nothing. */
  for (const k of Object.keys(src).slice(0, 24)) {
    /* 32, NOT 24, AND THE TWO NUMBERS ABOVE ARE UNRELATED. The slice caps how
       MANY keys survive; this caps how LONG a key name may be, and it shared a
       number with the other by coincidence. 24 was narrower than the store this
       feeds: profile-api/src/validate.js takes /^[a-z][a-z0-9_]{0,31}$/i, and
       so do the two feature validators in this codebase. So a key between 25
       and 32 characters was dropped here and would have been accepted
       downstream, silently, by the shorter of two limits nobody had compared.
       note_hints puts a tool's own hint codes in the keys and two of bt's are
       over 24: antecedent_effect_unstated is 26 and strategy_in_wrong_section
       is 25. Widening a key NAME limit costs nothing that matters, because the
       safety property is about values, and this pattern still admits nothing
       but an identifier. */
    if (!/^[a-z][a-z0-9_]{0,31}$/i.test(k)) continue;
    const v = src[k];
    /* NOT Math.round. Rounding to an integer destroyed every fractional metric
       in this payload, and it did so where it mattered most: index.js folds a
       note into the shape profile only when sectionCv and sectionStep are both
       finite AND greater than zero, and both are coefficients well under 1. A
       0.34 arrived as 0 and the fold was skipped every time. Three decimals is
       still just a number, so nothing about the safety argument above changes:
       a sentence cannot survive this any more than it could before. */
    if (typeof v === "number" && Number.isFinite(v)) data[k] = Math.round(v * 1000) / 1000;
    else if (typeof v === "boolean") data[k] = v;
    else if (typeof v === "string" && /^[a-z0-9_-]{1,24}$/i.test(v)) data[k] = v;
    // Anything else - objects, arrays, prose - is dropped, not stringified.
  }
  return { type: raw.type, tool, ts, data };
}

async function handleAudit(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const payload = secret ? await readToken(token, secret) : null;
  if (!payload) return jsonRes(401, { error: "Not logged in." });

  let body;
  try { body = await request.json(); } catch { return jsonRes(400, { error: "Invalid JSON." }); }
  const incoming = Array.isArray(body?.events) ? body.events.slice(0, 50) : [];
  const events = incoming.map(sanitizeAuditEvent).filter(Boolean);
  const incomingCorr = Array.isArray(body?.corrections) ? body.corrections.slice(0, 50) : [];
  const corrections = incomingCorr.map(sanitizeCorrection).filter(Boolean);
  const incomingVoice = Array.isArray(body?.voice) ? body.voice.slice(0, VOICE_NOTES_PER_REQUEST) : [];
  const voice = incomingVoice.map(sanitizeVoiceNote).filter(Boolean);
  // Same response shape whether or not there was anything to do, so a caller
  // never has to distinguish "zero accepted" from "key absent".
  if (!events.length && !corrections.length && !voice.length) {
    return jsonRes(200, { stored: 0, corrections: 0, voice: 0, profile: "skipped" });
  }

  // Audit events need KV; corrections do not - they go to the profile store.
  // Refusing the whole request when KV is unbound would couple style learning
  // to a dependency it does not have.
  if (events.length && !env.API_PASSWORDS) {
    return jsonRes(503, { error: "Storage not configured." });
  }

  const kid = profileKidFor(payload);

  // KV stays the durable trail. It is the compliance artifact, it already
  // works, and it must not start depending on a service that did not exist
  // yesterday - so it is written first and its success is what we report.
  if (events.length) {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await env.API_PASSWORDS.put(
      `audit:${kid}:${stamp}`,
      JSON.stringify({ kid, role: payload.role || null, events }),
      { expirationTtl: 60 * 60 * 24 * 400 },
    );
  }

  // Style learning is an enhancement, so this is best-effort by design: if the
  // profile app is down or unbound, the technician still gets their note and
  // the audit record is still safe in KV.
  const forwarded = await profileFetch(env, "/events", {
    kid,
    tool: events[0]?.tool || null,
    corrections,
    metrics: events.map((e) => ({ type: e.type, ts: e.ts, data: e.data })),
    voice,
  });

  return jsonRes(200, {
    stored: events.length,
    corrections: corrections.length,
    voice: voice.length,
    profile: forwarded ? "ok" : "skipped",
  });
}

/* A NOTE'S VOICE READING: which house levels it measured and which synonyms the
 * technician reached for, as numbers and closed-list ids.
 *
 * It rides beside corrections for the reason corrections do: it is style
 * learning, it goes to the profile store and never to the KV trail, and it
 * costs no second round trip. The profile Worker holds the authoritative lists
 * (house features, house families) and rebuilds every entry against them. This
 * is the boundary check: right shape, a tool from NOTES_TOOLS, numbers, and
 * every name checked against a CLOSED list, not only against the shape of an
 * identifier. That is stricter than sanitizeCorrection on purpose. A family id
 * that only had to look like an identifier let "often" or "coached" through as
 * a key, and a word that crosses to another service has left the page even if
 * the store drops it. The two lists below are mirrored from the store
 * (house-prior.js HOUSE_FEATURES, diction-level.js FAMILY_IDS) and pinned to
 * it by apps/profile-api/test/voice-write.test.js. */
const VOICE_NOTES_PER_REQUEST = 20;
const VOICE_FEATURES = Object.freeze(["within_cv", "step_rel", "actor_naming", "hedging"]);
const VOICE_FAMILIES = Object.freeze([
  "prompting", "mand", "elopement", "dysregulation", "aggression", "self_injury", "reinforcement",
  "compliance", "refusal", "engagement", "redirection", "independence", "escalation", "calming",
  "transition", "vocalization", "display", "frequency", "acquisition", "caregiver_training",
]);
/* One note's diction rows. The house dictionary holds 85 variants in 20
   families, so a real note cannot exceed this, and a payload that does is not
   one note's reading. */
const VOICE_DICTION_ROWS = 85;
const VOICE_VARIANT_MAX = 64;

export function sanitizeVoiceNote(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!NOTES_TOOLS.includes(raw.tool)) return null;

  const levels = {};
  const given = raw.levels && typeof raw.levels === "object" && !Array.isArray(raw.levels) ? raw.levels : {};
  for (const k of VOICE_FEATURES) {
    if (!Object.prototype.hasOwnProperty.call(given, k)) continue;
    const v = given[k];
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    // Six places, NOT three: hedging sits near 0.012 per word, and rounding to
    // three would turn an author's real rate into one of a dozen values.
    levels[k] = Math.round(v * 1e6) / 1e6;
  }

  const diction = [];
  for (const row of (Array.isArray(raw.diction) ? raw.diction : []).slice(0, VOICE_DICTION_ROWS)) {
    if (!row || typeof row !== "object") continue;
    if (!VOICE_FAMILIES.includes(row.family_id)) continue;
    if (!Number.isInteger(row.variant_index) || row.variant_index < 0 || row.variant_index >= VOICE_VARIANT_MAX) continue;
    if (!Number.isInteger(row.count) || row.count <= 0) continue;
    diction.push({ family_id: row.family_id, variant_index: row.variant_index, count: row.count });
  }

  if (!Object.keys(levels).length && !diction.length) return null;
  // Engagement, the share of the note that was the technician's own, rides
  // through as a share or not at all; profile-api refuses a malformed one and
  // reads an absent one as full weight.
  const engagement = Number.isFinite(raw.engagement) && raw.engagement >= 0 && raw.engagement <= 1 ? raw.engagement : undefined;
  return engagement === undefined ? { tool: raw.tool, levels, diction } : { tool: raw.tool, levels, diction, engagement };
}

/* SLICE 6, THE READ PATH: the stored voice coming back for a draft.
 *
 * The profile Worker sends ids and numbers (profile-api/src/voice-read.js).
 * This is the same closed-list gate as sanitizeVoiceNote, run the other way,
 * so nothing reaches the browser, and through it the model, that is not a
 * house feature, a direction from a closed pair, a house family id, or a
 * number. A word in any slot is dropped, whoever put it there. The browser
 * turns what is left into prompt text from its own dictionary and templates. */
const VOICE_READ_DIRECTIONS = Object.freeze(["more", "less"]);
const VOICE_READ_LEVEL_MAX = 4; // profile-api LEVEL_MAX, the same plausibility bound
const VOICE_READ_MAX_LEVELS = 2; // MOVES_PER_NOTE
const VOICE_READ_MAX_DICTION = 5; // DICTION_MAX_FAMILIES
// Rows looked at before the caps, so a junk row cannot crowd out a legal one
// and a huge list is not walked.
const VOICE_READ_SCAN = 20;

export function sanitizeVoiceReading(raw) {
  const empty = { levels: [], diction: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
  const levels = [];
  for (const row of (Array.isArray(raw.levels) ? raw.levels : []).slice(0, VOICE_READ_SCAN)) {
    if (levels.length >= VOICE_READ_MAX_LEVELS) break;
    if (!row || typeof row !== "object") continue;
    if (!VOICE_FEATURES.includes(row.feature) || !VOICE_READ_DIRECTIONS.includes(row.direction)) continue;
    if (!Number.isFinite(row.target) || row.target < 0 || row.target > VOICE_READ_LEVEL_MAX) continue;
    if (!Number.isInteger(row.n) || row.n < 1) continue;
    levels.push({ feature: row.feature, direction: row.direction, target: Math.round(row.target * 1e6) / 1e6, n: row.n });
  }
  const diction = [];
  for (const row of (Array.isArray(raw.diction) ? raw.diction : []).slice(0, VOICE_READ_SCAN)) {
    if (diction.length >= VOICE_READ_MAX_DICTION) break;
    if (!row || typeof row !== "object") continue;
    if (!VOICE_FAMILIES.includes(row.family_id)) continue;
    if (!Number.isInteger(row.variant_index) || row.variant_index < 0 || row.variant_index >= VOICE_VARIANT_MAX) continue;
    if (!Number.isFinite(row.share) || row.share < 0 || row.share > 1) continue;
    if (!Number.isInteger(row.notes) || row.notes < 1) continue;
    diction.push({ family_id: row.family_id, variant_index: row.variant_index, share: Math.round(row.share * 1000) / 1000, notes: row.notes });
  }
  return { levels, diction };
}

/* THE SWITCH FOR THE READ PATH, AND IT IS OFF UNTIL KALEB TURNS IT ON.
 *
 * Slice 6 changes every BT's drafts, and a draft is clinical output, so the
 * read path lands dark. The switch lives in KV beside the house voice block
 * and is published the same way, by `wrangler kv key put`; this Worker has no
 * write path to it.
 *
 *   key  voice-read:v1
 *   on for every BT    {"enabled": true, "kids": "all"}
 *   on for some BTs    {"enabled": true, "kids": ["<login id>", ...]}
 *
 * Anything else is OFF: no key, a key that is not JSON, enabled not exactly
 * true, or no `kids` at all. Site-wide takes the explicit word "all", so a key
 * written for a pilot with the list left out cannot quietly switch on every
 * BT. A login id is the `id` on its password record, which is the `kid` on its
 * session token. While a BT is off, the style card carries an empty reading,
 * and the page then drafts on exactly the suffix that shipped before slice 6. */
const VOICE_READ_KV_KEY = "voice-read:v1";
const VOICE_READ_MAX_KIDS = 500;

export function voiceReadSwitchFrom(raw) {
  const off = { enabled: false, scope: "off", kids: [] };
  if (typeof raw !== "string" || !raw) return off;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return off; }
  if (!parsed || typeof parsed !== "object" || parsed.enabled !== true) return off;
  if (parsed.kids === "all") return { enabled: true, scope: "all", kids: [] };
  if (!Array.isArray(parsed.kids)) return off;
  const kids = [...new Set(parsed.kids.filter((k) => typeof k === "string" && k.length > 0 && k.length <= 64))]
    .slice(0, VOICE_READ_MAX_KIDS);
  return kids.length ? { enabled: true, scope: "some", kids } : off;
}

export function voiceReadOnForKid(sw, kid) {
  if (!sw || sw.enabled !== true) return false;
  if (sw.scope === "all") return true;
  return sw.scope === "some" && typeof kid === "string" && sw.kids.includes(kid);
}

async function getVoiceReadSwitch(env) {
  if (!env.API_PASSWORDS) return voiceReadSwitchFrom(null);
  try {
    // The same cache bound as the house voice block: a flip lands within 5 minutes.
    return voiceReadSwitchFrom(await env.API_PASSWORDS.get(VOICE_READ_KV_KEY, { cacheTtl: 300 }));
  } catch {
    return voiceReadSwitchFrom(null);
  }
}

// Admin-only, read-only, like handleVoiceBlockRead: check the switch without wrangler.
async function handleVoiceReadSwitchRead(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const payload = secret ? await readToken(auth.replace(/^Bearer\s+/i, ""), secret) : null;
  if (!payload || payload.role !== "admin") return jsonRes(401, { error: "Admin access required." });
  return jsonRes(200, await getVoiceReadSwitch(env));
}

/**
 * A correction is a measurement of a diff, never the diff itself. The browser
 * sends a feature name and a direction; the words that changed never leave the
 * page.
 *
 * The authoritative check on which features exist lives in the profile Worker
 * (src/features.js) - duplicating that list here would mean two copies to keep
 * in step across two deployables with no shared module. This is the boundary
 * check: right shape, sane range, nothing that could carry prose.
 */
function sanitizeCorrection(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.feature !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(raw.feature)) return null;

  const direction = raw.direction > 0 ? 1 : raw.direction < 0 ? -1 : 0;
  if (direction === 0) return null;

  return {
    feature: raw.feature,
    direction,
    source: raw.source === "manual" ? "manual" : "revision",
    magnitude: Number.isFinite(raw.magnitude) ? Math.max(0, Math.min(1, raw.magnitude)) : 1,
    ts: Number.isFinite(raw.ts) ? Math.round(raw.ts) : Date.now(),
  };
}

/**
 * Call the profile Worker over its service binding.
 *
 * FAILS OPEN, ALWAYS. Every caller treats null as "no profile today" and
 * carries on: a note still generates, an audit record is still kept. The
 * binding is absent entirely until the Worker is deployed and bound, so the
 * unbound case is the normal one during rollout, not an error worth logging
 * loudly.
 *
 * The 1.5s cap matters because two of these sit in front of a clinician waiting
 * on a note. A slow profile store must never become a slow note.
 */
const PROFILE_TIMEOUT_MS = 1500;

/* WHOSE PROFILE A SESSION READS AND WRITES, decided in one place.
 *
 * The login code IS the technician identity, and an admin session has no
 * login code, so it learns under "admin". Until 2026-10-04 only the learning
 * side knew that: the style card read and the mute switch returned "no card"
 * for a session with no kid, so everything learned from Kaleb's edits on the
 * admin login was saved and never read back. He ruled that day that the admin
 * login is his alone, so its card is his card. One function, so the read, the
 * write and the mute cannot disagree again. */
function profileKidFor(payload) {
  return typeof payload?.kid === "string" ? payload.kid : "admin";
}

async function profileFetch(env, path, body, method = "POST", diag = null) {
  const note = (reason) => { if (diag) diag.reason = reason; };
  if (!env.PROFILE) { note("unbound"); return null; }
  try {
    const init = {
      method,
      signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
    };
    if (method !== "GET") init.body = JSON.stringify(body || {});

    const res = await env.PROFILE.fetch(`https://profile.internal${path}`, init);
    if (!res.ok) { note("status_" + res.status); return null; }
    note("ok");
    return await res.json();
  } catch (err) {
    // Timeouts are expected under load and are not incidents. Never log the
    // body - it is the one field that could carry something it should not.
    note(String((err && err.name) || "error"));
    console.error("profile-api unreachable", path, err && err.name);
    return null;
  }
}

/**
 * The technician's own card. A session token is scoped to one login code, so a
 * technician can only ever ask for their own - `kid` comes from the verified
 * token, never from the query string.
 */
async function handleStyleCard(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const payload = secret ? await readToken(auth.replace(/^Bearer\s+/i, ""), secret) : null;
  if (!payload) return jsonRes(401, { error: "Not logged in." });

  const kid = profileKidFor(payload);

  /* tool and seed decide the sentence shape target. The seed must be stable for
     one note and different across notes: stable so a revision replays the same
     prompt prefix and stays inside the cache, different so a hundred notes do
     not all land on one target. The browser supplies it. */
  const tool = String(new URL(request.url).searchParams.get("tool") || "").slice(0, 24);
  const seed = String(new URL(request.url).searchParams.get("seed") || "").slice(0, 64);
  const qs = `/style-card?kid=${encodeURIComponent(kid)}`
    + (tool ? `&tool=${encodeURIComponent(tool)}` : "")
    + (seed ? `&seed=${encodeURIComponent(seed)}` : "");

  const card = await profileFetch(env, qs, null, "GET");
  if (!card) return jsonRes(200, { rules: [], block: "", shapeBlock: "", voice: sanitizeVoiceReading(null), available: false });

  // Slice 6 is dark until the switch names this BT, or names every BT.
  const voiceOn = voiceReadOnForKid(await getVoiceReadSwitch(env), kid);

  return jsonRes(200, {
    rules: card.rules || [],
    block: card.block || "",
    shapeBlock: card.shapeBlock || "",
    voice: sanitizeVoiceReading(voiceOn ? card.voice : null),
    available: true,
  });
}

/**
 * Cohort-level view of what the tool has learned, for deciding whether the
 * house prompt should move. Admin only, and the profile app returns no `kid`
 * from any row, so this cannot be turned into a per-technician report even by
 * an admin. That is the intended limit, not an oversight -- a technician who
 * knows their supervisor reads their style card uses the tool differently.
 */
async function handleStyleInsights(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const payload = secret ? await readToken(auth.replace(/^Bearer\s+/i, ""), secret) : null;
  if (!payload || payload.role !== "admin") {
    return jsonRes(401, { error: "Admin access required." });
  }

  // `available: false` used to mean three different things - no binding, a
  // Worker that answered with an error, a Worker that never answered - and
  // collapsing them cost a day of guessing at which one it was. `reason` is a
  // fixed word from a closed set, carries no data, and is admin-only.
  const diag = { reason: "unknown" };
  const data = await profileFetch(env, "/insights", null, "GET", diag);
  if (!data) {
    return jsonRes(200, {
      available: false, reason: diag.reason, features: [], cohort: { technicians: 0, notes: 0 },
    });
  }
  return jsonRes(200, { available: true, reason: "ok", ...data });
}

/**
 * Supervisor view of individual technician profiles.
 *
 * The first design hid individual cards from BCBAs entirely, reasoning that a
 * technician who knows their supervisor reads their card uses the tool
 * differently. That was overruled on 2026-08-04: the heuristics about staff
 * have to be visible over time, and a rule that is out of line with company or
 * best practice policy has to be removable. Removal is silent and reviewed in
 * supervision rather than announced by the tool.
 *
 * Four routes behind one admin check, because four copies of the same six lines
 * is four chances to leave one of them out:
 *
 *   GET  /api/admin/profile/roster        everyone the store knows about
 *   GET  /api/admin/profile/card?kid=     one card, including muted and removed
 *   GET  /api/admin/profile/history?kid=  how that card moved, replayed
 *   POST /api/admin/profile/suppress      remove a rule, or put it back
 *   GET  /api/admin/profile/metrics?days= what the tool has been doing, as numbers
 *   GET  /api/admin/profile/usage?days=   how each BT answered NoMe's questions,
 *                                         per tool: accepted as is, edited, own
 *                                         words, left unrefined. Counts and rates.
 *
 * Still content-free end to end. These read the same numeric columns as
 * everything else; there is no note text in the store to expose.
 */
const PROFILE_ADMIN_ROUTES = {
  roster:   { path: "/roster",       method: "GET" },
  card:     { path: "/card-detail",  method: "GET" },
  history:  { path: "/card-history", method: "GET" },
  suppress: { path: "/suppress",     method: "POST" },
  metrics:  { path: "/metrics-summary", method: "GET" },
  usage:    { path: "/triage-usage", method: "GET" },
};

async function handleProfileAdmin(request, env, url) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const payload = secret ? await readToken(auth.replace(/^Bearer\s+/i, ""), secret) : null;
  if (!payload || payload.role !== "admin") {
    return jsonRes(401, { error: "Admin access required." });
  }

  const name = url.pathname.slice("/api/admin/profile/".length);
  const route = Object.prototype.hasOwnProperty.call(PROFILE_ADMIN_ROUTES, name)
    ? PROFILE_ADMIN_ROUTES[name]
    : null;
  if (!route || route.method !== request.method) {
    return jsonRes(404, { error: "No such route." });
  }

  let path = route.path;
  let body = null;
  if (route.method === "GET") {
    // Forward only the parameters these routes take. Passing the query string
    // through wholesale would let a caller reach for anything the profile app
    // ever learns to read.
    const kid = url.searchParams.get("kid");
    const points = url.searchParams.get("points");
    const days = url.searchParams.get("days");
    const qs = new URLSearchParams();
    if (kid) qs.set("kid", kid);
    if (points) qs.set("points", points);
    if (days) qs.set("days", days);
    if ([...qs].length) path += "?" + qs.toString();
  } else {
    try { body = await request.json(); } catch { return jsonRes(400, { error: "Invalid JSON." }); }
  }

  const diag = { reason: "unknown" };
  const data = await profileFetch(env, path, body, route.method, diag);
  if (!data) return jsonRes(503, { error: "Style profile is unavailable right now.", reason: diag.reason });
  return jsonRes(200, data);
}

/**
 * File a ticket stub as an Idea Draft card in the Work database in Notion
 * (DEV-60, grill answer F-P9 A).
 *
 * A STUB, and labelled as one: a line the admin typed at the moment they
 * noticed something, waiting on the user to grill it. The browser has already
 * put the note and the target through the scrub; this route sends only what it
 * was given.
 *
 * NEEDS TWO SECRETS on the Pages project, and no Notion id lives in this public
 * repo (F-P8 answer C):
 *   NOTION_TICKET_TOKEN      an internal integration token, Insert content only,
 *                            shared with the Work database and nothing else;
 *   NOTION_WORK_DATA_SOURCE  the Work data source id.
 * Until both are set, the route says so rather than pretending to file.
 *
 * NOTION_API_BASE exists for the tests' fake Notion and is honoured only for an
 * http address on 127.0.0.1 or localhost. Anything else goes to Notion itself.
 */
const NOTION_API = "https://api.notion.com";
const NOTION_VERSION = "2025-09-03";
const TICKET_NOTE_MAX = 2000;
const TICKET_FIELD_MAX = 200;
const TICKET_TITLE_MAX = 72;
const TICKET_TIMEOUT_MS = 6000;
const TICKET_TIME_ZONE = "America/New_York";

function notionBase(env) {
  const raw = String(env.NOTION_API_BASE || "").trim();
  if (!raw) return NOTION_API;
  try {
    const u = new URL(raw);
    const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    return u.protocol === "http:" && local ? u.origin : NOTION_API;
  } catch {
    return NOTION_API;
  }
}

const notionText = (content) => [{ type: "text", text: { content } }];
const notionPara = (content) => ({ object: "block", type: "paragraph", paragraph: { rich_text: notionText(content) } });

/* The card's properties and body, built in one pure function so what a card
   holds is read in one place. */
function ticketPage({ note, where, target, dataSource, now }) {
  const flat = note.replace(/\s+/g, " ");
  const title = "Stub: " + flat.slice(0, TICKET_TITLE_MAX) + (flat.length > TICKET_TITLE_MAX ? "..." : "");
  // en-CA gives YYYY-MM-DD; the board's dates are the user's local day.
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: TICKET_TIME_ZONE }).format(now);
  const logDay = new Intl.DateTimeFormat("en-GB", { timeZone: TICKET_TIME_ZONE, day: "numeric", month: "short" }).format(now);

  const children = [
    { object: "block", type: "quote", quote: { rich_text: notionText(note) } },
  ];
  if (where) children.push(notionPara("Where: " + where));
  if (target) children.push(notionPara("Pointed at: " + target));
  children.push(notionPara("Filed from inside the tool. A stub, not a spec: grill it before building."));
  children.push({ object: "block", type: "heading_2", heading_2: { rich_text: notionText("Log") } });
  children.push({
    object: "block", type: "bulleted_list_item",
    bulleted_list_item: { rich_text: notionText(logDay + ": filed from inside the tool by the admin") },
  });

  return {
    parent: { type: "data_source_id", data_source_id: dataSource },
    properties: {
      Name: { title: notionText(title) },
      Type: { select: { name: "Idea" } },
      Status: { status: { name: "Idea Draft" } },
      "Waiting on": { select: { name: "User" } },
      Component: { select: { name: "Note tools" } },
      Environment: { select: { name: "Note tools" } },
      "Found on": { date: { start: day } },
      Source: { select: { name: "From the tool" } },
    },
    children,
  };
}

// The card number, when the create reply carries it. Found by type, not by the
// property's name, so a rename on the board does not lose it.
function ticketCardNumber(page) {
  const props = (page && page.properties) || {};
  const id = Object.values(props).find((p) => p && p.type === "unique_id" && p.unique_id);
  if (!id || id.unique_id.number == null) return null;
  return (id.unique_id.prefix ? id.unique_id.prefix + "-" : "") + id.unique_id.number;
}

async function handleTicket(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const payload = secret ? await readToken(auth.replace(/^Bearer\s+/i, ""), secret) : null;
  if (!payload || payload.role !== "admin") {
    return jsonRes(401, { error: "Admin access required." });
  }

  let body;
  try { body = await request.json(); } catch { return jsonRes(400, { error: "Invalid JSON." }); }

  const note = String(body?.note || "").trim();
  if (note.length < 5) return jsonRes(400, { error: "Nothing to file." });
  if (note.length > TICKET_NOTE_MAX) {
    return jsonRes(400, { error: "Over 2,000 characters, so nothing was filed.", reason: "too_long" });
  }

  const token = String(env.NOTION_TICKET_TOKEN ?? "").trim();
  const dataSource = String(env.NOTION_WORK_DATA_SOURCE ?? "").trim();
  if (!token || !dataSource) {
    // Named, not swallowed. An admin who thinks they filed a ticket and did
    // not is worse off than one told the wiring is missing.
    return jsonRes(503, { error: "Filing is not configured, so nothing was filed.", reason: "no_notion_config" });
  }

  const where = String(body?.where || "").trim().slice(0, TICKET_FIELD_MAX);
  const target = String(body?.target || "").trim().slice(0, TICKET_FIELD_MAX);
  const page = ticketPage({ note, where, target, dataSource, now: new Date() });

  try {
    const res = await fetch(notionBase(env) + "/v1/pages", {
      method: "POST",
      signal: AbortSignal.timeout(TICKET_TIMEOUT_MS),
      headers: {
        "Authorization": "Bearer " + token,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(page),
    });
    if (!res.ok) {
      return jsonRes(502, { error: "Notion refused it.", reason: "status_" + res.status });
    }
    const created = await res.json().catch(() => ({}));
    const card = ticketCardNumber(created);
    return jsonRes(200, card ? { ok: true, card, url: created.url } : { ok: true, url: created.url });
  } catch (err) {
    // Never log the note itself: it is the one field that could carry anything.
    console.error("ticket filing failed", err && err.name);
    return jsonRes(502, { error: "Could not reach Notion.", reason: String((err && err.name) || "error") });
  }
}

async function handleStyleCardMute(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const payload = secret ? await readToken(auth.replace(/^Bearer\s+/i, ""), secret) : null;
  if (!payload) return jsonRes(401, { error: "Not logged in." });

  const kid = profileKidFor(payload);

  let body;
  try { body = await request.json(); } catch { return jsonRes(400, { error: "Invalid JSON." }); }
  if (typeof body?.feature !== "string") return jsonRes(400, { error: "Missing feature." });

  const ok = await profileFetch(env, "/style-card/mute", {
    kid,
    feature: body.feature,
    muted: body.muted !== false,
  });
  if (!ok) return jsonRes(503, { error: "Style profile is unavailable right now." });
  return jsonRes(200, { ok: true });
}

// How many candidate names a report counts for: its `count`, else the length of
// a legacy `terms` list, capped at 50. The list itself is never read further.
export function scrubReportCount(body) {
  const reported = Number.isSafeInteger(body?.count) ? body.count : Array.isArray(body?.terms) ? body.terms.length : 0;
  return Math.max(0, Math.min(reported, 50));
}

async function handleScrubReport(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const payload = secret ? await readToken(token, secret) : null;
  if (!payload) return jsonRes(401, { error: "Login required." });
  if (!env.API_PASSWORDS) return jsonRes(503, { error: "Storage not configured." });
  let body;
  try { body = await request.json(); } catch { return jsonRes(400, { error: "Invalid body." }); }
  // Counts only (his ruling, 16 Oct 2026, Ask 8): the browser tells us how many
  // candidate names it found, never which. A body that still carries a `terms`
  // list is counted and the list is dropped unread; nothing here stores a name.
  const count = scrubReportCount(body);
  if (count) {
    const day = new Date().toISOString().slice(0, 10);
    const key = "scrub-report-count:" + day;
    const total = (parseInt((await env.API_PASSWORDS.get(key)) || "0", 10) || 0) + count;
    await env.API_PASSWORDS.put(key, String(total), { expirationTtl: 60 * 60 * 24 * 90 });
  }
  return jsonRes(200, { ok: true });
}

// Admin-only: review queue for tech-submitted candidate terms.
// GET -> { piiPending, nonPiiSuggestions }. POST { list, term, decision } approves (commit to
// live list) or rejects; either way the term leaves its pending queue.
async function handleTermQueue(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const payload = secret ? await readToken(token, secret) : null;
  if (!payload || payload.role !== "admin") return jsonRes(401, { error: "Admin access required." });
  if (!env.API_PASSWORDS) return jsonRes(503, { error: "Storage not configured." });
  const kv = env.API_PASSWORDS;
  const PII_Q = "pii-pending:v1";
  const NONPII_Q = NONPII_SUGGEST_KEY;

  if (request.method === "GET") {
    const piiPending = JSON.parse((await kv.get(PII_Q)) || "[]");
    const nonPiiSuggestions = await readList(kv, NONPII_Q);
    return jsonRes(200, { piiPending, nonPiiSuggestions });
  }

  if (request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return jsonRes(400, { error: "Invalid body." }); }
    const list = body.list;
    const decision = body.decision;
    const term = normalizeTerm(body.term);
    if (!term || (list !== "pii" && list !== "nonpii") || (decision !== "approve" && decision !== "reject")) {
      return jsonRes(400, { error: "Decision missing." });
    }
    // Before anything is written, so a refused word stays in the queue.
    const refused = decision === "approve" ? await refusesFirstName(kv, list, term) : null;
    if (refused) return refused;
    const queueKey = list === "pii" ? PII_Q : NONPII_Q;
    const queue = JSON.parse((await kv.get(queueKey)) || "[]");
    await kv.put(queueKey, JSON.stringify(queue.filter((e) => e.term !== term)));
    if (decision === "approve") await commitTerm(kv, list, term);
    return jsonRes(200, { ok: true });
  }

  return jsonRes(405, { error: "Method not allowed." });
}

// Admin-only: directly curate a LIVE term. POST commits immediately (the admin is the
// approver); DELETE prunes a live term.
async function handleTerms(request, env) {
  const secret = (env.ADMIN_SECRET ?? "").trim();
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const payload = secret ? await readToken(token, secret) : null;
  if (!payload || payload.role !== "admin") return jsonRes(401, { error: "Admin access required." });
  if (!env.API_PASSWORDS) return jsonRes(503, { error: "Storage not configured." });
  const kv = env.API_PASSWORDS;

  if (request.method === "POST" || request.method === "DELETE") {
    let body;
    try { body = await request.json(); } catch { return jsonRes(400, { error: "Invalid body." }); }
    const list = body.list;
    const term = normalizeTerm(body.term);
    if (!term || (list !== "pii" && list !== "nonpii")) {
      return jsonRes(400, { error: "Term and list are required." });
    }
    if (request.method === "POST") {
      const refused = await refusesFirstName(kv, list, term);
      if (refused) return refused;
      await commitTerm(kv, list, term);
    } else await removeTerm(kv, list, term);
    return jsonRes(200, { ok: true });
  }

  return jsonRes(405, { error: "Method not allowed." });
}

// Weekly term digest - admin token OR CRON_SECRET (the Friday GitHub Action).
async function handleTermDigest(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const cronSecret = (env.CRON_SECRET ?? "").trim();
  const adminSecret = (env.ADMIN_SECRET ?? "").trim();
  const isCron = cronSecret && timingSafeEqual(token, cronSecret);
  const payload = adminSecret ? await readToken(token, adminSecret) : null;
  const isAdmin = payload && payload.role === "admin";
  if (!isCron && !isAdmin) return jsonRes(401, { error: "Admin or cron authorization required." });
  await sendTermDigest(env);
  return jsonRes(200, { ok: true });
}

// Email a COUNTS-ONLY summary of term-queue activity. Terms are withheld by design -
// pending PII candidates may be real names, so only aggregate counts ever leave the worker.
async function sendTermDigest(env) {
  if (!env.API_PASSWORDS) return;
  const kv = env.API_PASSWORDS;
  const piiPending = JSON.parse((await kv.get("pii-pending:v1")) || "[]");
  const nonPiiSuggested = await readList(kv, NONPII_SUGGEST_KEY);
  const weekAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const newThisWeek = (rows) =>
    rows.filter((e) => e.firstSeen && new Date(e.firstSeen).getTime() >= weekAgoMs).length;
  const piiNew = newThisWeek(piiPending);
  const nonPiiNew = newThisWeek(nonPiiSuggested);

  if (!env.RESEND_API_KEY || !env.SUGGEST_TO_EMAIL) return;
  const runDate = new Date().toISOString().slice(0, 10);
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.RESEND_API_KEY },
    body: JSON.stringify({
      from: "tools@nooutco.me",
      to: env.SUGGEST_TO_EMAIL,
      subject: "PHI terms - weekly review digest (" + runDate + ")",
      text: [
        "Weekly term review digest - " + runDate,
        "",
        "New submissions this week (last 7 days):",
        "  - PII candidates (names techs scrubbed): " + piiNew,
        "  - Not-a-name suggestions (words cleared on note pages): " + nonPiiNew,
        "",
        "Total awaiting your review:",
        "  - PII queue: " + piiPending.length,
        "  - Not-a-name suggestions waiting: " + nonPiiSuggested.length,
        "",
        "Counts only - the terms themselves are withheld from email by design.",
        "Review and approve/reject at:",
        "https://tools.nooutco.me/admin → PII Terms / Algorithm Lab",
      ].join("\n"),
    }),
  }).catch(() => {});
}

/* The nightly scrub-learning run.
 *
 * PROPOSE-ONLY by design. This is a PHI de-identification control with no BAA, so the
 * only safe error direction is over-detection. The run can therefore only ever suggest
 * SUPPRESSING a human-certified false positive (adding a stopword) - never removing a
 * name, never weakening detection. Every suggestion is queued for human approval in the
 * admin Algorithm Lab; nothing here mutates the live detection config.
 *
 * WHY IT WAS REWRITTEN ON 2026-08-26. It had answered {"ok":true} on every run since
 * June while writing nothing, and the cause was small and exact: the call was made with
 * max_tokens 512. Thirteen certified terms need more JSON than that, so the response was
 * cut off inside the suggestions array, the greedy brace match handed JSON.parse a
 * truncated array, and the parse threw. stop_reason came back "max_tokens" on every one
 * of those runs and this function never looked at it.
 *
 * Three things changed, and they are separable on purpose.
 *
 *   1. IT REPORTS. Every exit returns a report and handleScrubRun sends it back instead
 *      of a bare ok. A green tick can no longer mean nothing happened, which is the
 *      property that let this hide for two months.
 *
 *   2. IT CANNOT DIE THE SAME WAY. scrubBudget sizes the ceiling to the batch, the
 *      answer is constrained by a schema rather than fished out with a regex, and a
 *      truncated response is reported AS truncated rather than left to fail as a syntax
 *      error three lines later.
 *
 *   3. IT DRAINS A BACKLOG. It used to read only the terms certified since midnight
 *      today, so 213 terms certified while the crons were blocked could never be
 *      reached however many times it ran. It now works the whole store oldest first, in
 *      capped batches.
 *
 * WHAT scrub-seen:v1 IS FOR. A term the model DECLINES to suggest leaves no trace: it is
 * not queued, not approved, not rejected. Without a record of what has been looked at,
 * the same oldest batch would be re-read every night forever and the backlog would never
 * move. So a term is marked seen once a run has considered it, whatever the model said.
 * It is marked ONLY on the success path - a failed run that burned forty terms would be
 * a worse failure than the one this replaces, because it would be silent AND lossy.
 */

// Terms handed to the model in one run. The cap exists so the budget below has something
// to be sized against, and so a two-hundred-term backlog arrives as six ordinary nights
// rather than one call nobody can debug.
const SCRUB_BATCH_MAX = 40;
// Output budget, in tokens. One suggestion serialises to roughly 40 tokens; 90 is better
// than double that, and the whole defect being fixed here was a ceiling that fit the
// common case and not the real one.
const SCRUB_TOKENS_PER_TERM = 90;
const SCRUB_TOKENS_BASE = 400;
// Asked for in the prompt AND enforced on the way in. The old code asked for no bound
// and sliced at 300, so the model was free to write an essay per term, and it was the
// total length that killed the run.
const SCRUB_REASON_CHARS = 120;
const SCRUB_SEEN_KEY = "scrub-seen:v1";

export function scrubLimits() {
  return {
    batchMax: SCRUB_BATCH_MAX,
    reasonChars: SCRUB_REASON_CHARS,
    seenKey: SCRUB_SEEN_KEY,
  };
}

/* Sized to what the model was actually asked about, so raising SCRUB_BATCH_MAX
   cannot silently reintroduce the truncation this replaced.
   Certified terms AND problem strings, because both produce suggestions: a run
   with no certified terms and six problem strings is still a run that can
   overflow, and sizing on the batch alone would have left that one case with
   exactly the defect being fixed here. */
export function scrubBudget(itemCount) {
  return SCRUB_TOKENS_BASE + Math.max(Number(itemCount) || 0, 1) * SCRUB_TOKENS_PER_TERM;
}

/* Constrained rather than requested. The old prompt ended with "Return ONLY valid JSON
   (no markdown)" and the code fished the object out with a greedy brace match, which is
   the pairing that turned a truncation into a syntax error. */
const SCRUB_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["suggestions", "digest"],
  properties: {
    suggestions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["term", "reason", "confidence"],
        properties: {
          term: { type: "string" },
          reason: { type: "string" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
        },
      },
    },
    digest: { type: "string" },
  },
};

/* Which terms this run looks at, and how many are still waiting behind them.
 *
 * Oldest first, because the backlog is the point: a term certified on a night the cron
 * could not run had no second chance under the old midnight filter, since every later
 * run asked only about that later day. Already approved or already queued counts as
 * already considered, so a store that predates scrub-seen:v1 does not re-propose
 * everything sitting in the queue on the first run after this ships.
 */
function certifiedMs(entry) {
  const t = new Date((entry && entry.certifiedAt) || 0).getTime();
  return Number.isFinite(t) ? t : 0;
}

export function scrubBatch(input) {
  const o = input || {};
  const limit = Number.isFinite(o.limit) ? o.limit : SCRUB_BATCH_MAX;
  const norm = (t) => String(t || "").toLowerCase().trim();
  const settled = new Set([
    ...(o.seen || []).map(norm),
    ...(o.approved || []).map(norm),
    ...(o.queued || []).map(norm),
  ]);
  const pending = (o.nonPii || [])
    .filter((e) => e && typeof e.term === "string" && e.term.trim())
    .filter((e) => !settled.has(norm(e.term)))
    // An unparseable certifiedAt sorts to the front rather than to NaN, because a
    // NaN comparator leaves the order to the engine and the oldest-first claim is
    // the whole point of the window.
    .sort((a, b) => certifiedMs(a) - certifiedMs(b));
  const batch = pending.slice(0, Math.max(limit, 0));
  return {
    batch: batch.map((e) => e.term),
    backlogRemaining: Math.max(0, pending.length - batch.length),
  };
}

/* What came back, as an outcome rather than as a throw.
 *
 * The stop_reason check is the line that would have named this defect in June. The API
 * had been returning "max_tokens" on every failed run for two months and nothing read
 * it, so the run died on a syntax error three lines below instead of on the thing that
 * was actually wrong. */
export function scrubOutcome(apiResp) {
  if (apiResp && apiResp.stop_reason === "max_tokens") {
    return { ok: false, stopped: "model-response-truncated", stopReason: "max_tokens",
      error: "Run stopped: output limit reached.\nNothing written." };
  }
  const content = apiResp?.content?.[0]?.text ?? "";
  if (!content.trim()) {
    return { ok: false, stopped: "model-response-empty", error: "Run returned no result." };
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    return { ok: false, stopped: "model-response-unreadable", error: e.message || String(e) };
  }
  if (!parsed || !Array.isArray(parsed.suggestions)) {
    return { ok: false, stopped: "model-response-unreadable", error: "Run result unreadable." };
  }
  return { ok: true, result: parsed };
}

// One place builds the report, so every caller reads the same keys and a new exit cannot
// quietly return a different shape.
function scrubReport(fields) {
  return {
    ok: false, stopped: null, considered: 0, proposed: 0,
    queueDepth: 0, backlogRemaining: 0, stopReason: null, error: null,
    ...fields,
  };
}

async function notifyScrubFailure(env, message) {
  if (!env.RESEND_API_KEY || !env.SUGGEST_TO_EMAIL) return;
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.RESEND_API_KEY },
    body: JSON.stringify({
      from: "tools@nooutco.me", to: env.SUGGEST_TO_EMAIL,
      subject: "PHI scrub run failed - " + new Date().toISOString().slice(0, 10),
      text: "Nightly scrub learning run failed: " + message,
    }),
  }).catch(() => {});
}

// Core learning logic: called by scheduled() and handleScrubRun().
export async function runScrubLearning(env) {
  if (!env.API_PASSWORDS || !env.ANTHROPIC_API_KEY) {
    // Named, because a report whose only failure detail is null tells the admin button
    // nothing and it falls back to printing a status code.
    return scrubReport({ stopped: "no-bindings", error: "Run unavailable: storage or model key missing." });
  }
  const kv = env.API_PASSWORDS;

  /* A key that will not parse is REPORTED, not read as empty. Returning the
     fallback here would put back the exact shape of the bug this replaces: the
     run would find "nothing to consider" in a store holding 213 terms and would
     answer ok. An absent key is a different thing and is genuinely empty. */
  const unreadable = [];
  const readJson = async (key, fallback) => {
    const raw = await kv.get(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw);
    } catch (e) {
      unreadable.push(key);
      return fallback;
    }
  };

  const nonPiiAll = await readJson(NONPII_LIVE_KEY, []);
  const seen = await readJson(SCRUB_SEEN_KEY, []);
  const queue = await readJson("scrub-suggestions:v1", []);
  const ov = await readJson("scrub-overrides:v1", { stopwords: [], firstNames: [] });
  const approvedStopwords = new Set((ov.stopwords || []).map((w) => String(w).toLowerCase()));
  const queuedTerms = new Set(queue.map((s) => String(s.term).toLowerCase()));

  const { batch, backlogRemaining } = scrubBatch({
    nonPii: nonPiiAll, seen, approved: [...approvedStopwords], queued: [...queuedTerms],
  });

  // Admin-submitted problem strings
  const problemStrings = await readJson("scrub-learn:v1", []);

  if (unreadable.length) {
    const msg = "Run stopped: stored data unreadable (" + unreadable.join(", ") + ").";
    await notifyScrubFailure(env, msg);
    return scrubReport({ stopped: "store-unreadable", error: msg });
  }

  if (batch.length === 0 && problemStrings.length === 0) {
    // A real answer, and it now says so out loud. Before this, an empty night and a
    // broken night returned exactly the same thing.
    return scrubReport({ ok: true, stopped: "nothing-to-consider", queueDepth: queue.length });
  }

  // Vocabulary the AI is allowed to draw from (defense in depth: it cannot invent words).
  const inputVocab = new Set();
  batch.forEach((t) => inputVocab.add(String(t).toLowerCase().trim()));
  problemStrings.forEach((p) => String(p.text || "").split(/\s+/).forEach((w) => {
    const clean = w.replace(/[^A-Za-z'\-]/g, "").toLowerCase().trim();
    if (clean) inputVocab.add(clean);
  }));

  const systemPrompt = [
    "You review terms flagged by a client-side PHI name-detection algorithm used in ABA clinical notes tools.",
    "Your ONLY job is to decide which human-certified non-PII terms are safe to suppress globally by adding them to a STOPWORDS list (always-skip).",
    "Suggest a term ONLY if it is unmistakably common English or ABA clinical vocabulary that could never be a person's name.",
    "If a term could plausibly be anyone's first or last name - including uncommon, nickname, or international names like Raphael or Raphy - DO NOT suggest it; leave it flagged.",
    "You may never remove names or weaken detection; a human reviews every suggestion before it takes effect. When in doubt, suggest nothing.",
    "Keep every reason under " + SCRUB_REASON_CHARS + " characters and the digest to one or two sentences.",
  ].join(" ");

  const userPrompt = [
    "Certified-not-PHI terms (a clinician flagged these as NOT person names):",
    batch.length ? batch.map((t) => "  - " + t).join("\n") : "  (none)",
    "",
    "Admin problem strings (examples where detection went wrong):",
    problemStrings.length ? problemStrings.map((p) => "  - " + p.text).join("\n") : "  (none)",
  ].join("\n");

  let outcome;
  try {
    const apiResp = await callAnthropicApi(
      env.ANTHROPIC_API_KEY, systemPrompt, userPrompt, "claude-haiku-4-5-20251001",
      scrubBudget(batch.length + problemStrings.length), { format: { type: "json_schema", schema: SCRUB_SCHEMA } },
    );
    outcome = scrubOutcome(apiResp);
  } catch (e) {
    outcome = { ok: false, stopped: "model-call-failed", error: e && e.message ? e.message : String(e) };
  }

  if (!outcome.ok) {
    await notifyScrubFailure(env, outcome.error + " (" + batch.length + " terms considered, nothing written)");
    return scrubReport({
      stopped: outcome.stopped, stopReason: outcome.stopReason || null, error: outcome.error,
      considered: batch.length, queueDepth: queue.length, backlogRemaining,
    });
  }
  const result = outcome.result;

  // Accept only terms that (a) the AI returned, (b) appeared in this run's input vocab,
  // (c) aren't already approved or queued. This is the hard guardrail.
  const fresh = [];
  result.suggestions.forEach((s) => {
    const term = String(s.term || "").toLowerCase().trim();
    if (!term || !inputVocab.has(term)) return;
    if (approvedStopwords.has(term) || queuedTerms.has(term)) return;
    queuedTerms.add(term);
    fresh.push({
      id: crypto.randomUUID(),
      term,
      reason: String(s.reason || "").slice(0, SCRUB_REASON_CHARS),
      confidence: ["high", "medium", "low"].includes(s.confidence) ? s.confidence : "low",
      proposedAt: new Date().toISOString(),
    });
  });

  const runDate = new Date().toISOString().slice(0, 10);
  await kv.put("scrub-suggestions:v1", JSON.stringify([...queue, ...fresh]));

  /* Marked seen after the write and only here, on the success path. Every term in the
     batch, not only the suggested ones, because a term the model declined is a term this
     run has answered, and re-asking about it every night is how a backlog stops
     draining. */
  await kv.put(SCRUB_SEEN_KEY, JSON.stringify(
    Array.from(new Set([...seen.map((t) => String(t).toLowerCase().trim()),
                        ...batch.map((t) => String(t).toLowerCase().trim())])),
  ));

  // Record the run on the overrides object (last run + digest) without touching live config.
  await kv.put("scrub-overrides:v1", JSON.stringify({
    stopwords: ov.stopwords || [],
    firstNames: ov.firstNames || [],
    lastRun: new Date().toISOString(),
    digest: result.digest || "",
  }));

  // Clear problem strings queue after processing.
  await kv.put("scrub-learn:v1", JSON.stringify([]));

  // Send a review digest - suggestions are pending, NOT applied.
  if (env.RESEND_API_KEY && env.SUGGEST_TO_EMAIL) {
    const lines = fresh.length
      ? fresh.map((s) => "  - " + s.term + " - " + s.reason + " (" + s.confidence + ")")
      : ["  (no new suggestions)"];
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.RESEND_API_KEY },
      body: JSON.stringify({
        from: "tools@nooutco.me", to: env.SUGGEST_TO_EMAIL,
        subject: "PHI scrub - " + fresh.length + " suggestion" + (fresh.length === 1 ? "" : "s") + " awaiting review",
        text: [
          "PHI scrub review digest - " + runDate,
          "",
          result.digest || "",
          "",
          "These are SUGGESTIONS only - nothing has changed in detection. Approve or reject each at:",
          "https://tools.nooutco.me/admin → Algorithm Lab",
          "",
          "Proposed stopwords (" + fresh.length + "):",
          ...lines,
          "",
          "Input: " + batch.length + " certified terms, " + problemStrings.length + " problem strings",
          // The line that answers "is the backlog moving", which the digest could not
          // answer before there was a backlog window to move through.
          "Backlog: " + backlogRemaining + " certified term" + (backlogRemaining === 1 ? "" : "s") +
            " still waiting" + (backlogRemaining ? ", about " + Math.ceil(backlogRemaining / SCRUB_BATCH_MAX) + " more night(s)" : ""),
        ].join("\n"),
      }),
    }).catch(() => {});
  }

  return scrubReport({
    ok: true,
    considered: batch.length,
    proposed: fresh.length,
    queueDepth: queue.length + fresh.length,
    backlogRemaining,
  });
}
