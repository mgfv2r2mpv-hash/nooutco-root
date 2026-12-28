/* worker/nonpii-suggest.js - pure parts of the not-a-name suggestion list.
 * The routes that read and write KV stay in _worker.js beside the other term
 * routes; everything here is a function of its arguments, so the tests import
 * it directly. */
import { FIRST_NAMES } from "./first-names.js";

/* ── Not-a-name suggestions (DEV-110 Rev 2) ──
   The user's D1 ruling of 7 Dec: on the website no one but an admin persists a
   non-PHI word. A clear on a note page posts the word here as a SUGGESTION,
   one record per word, with two counts: times cleared (x) and times left
   masked (y). It is not live until an admin accepts it, and no page reads it.

   A record is { term, h, cleared, masked, firstSeen, lastSeen }: h is the
   SHA-256 of term, so a masked-word hash can find it, and both dates are days,
   so a record cannot be lined up with one technician's audit event. No login,
   kid, tool or text is kept. */
export const NONPII_LIVE_KEY = "nonpii:v2";
export const NONPII_SUGGEST_KEY = "nonpii-suggest:v1";
export const SUGGEST_MAX = 500;
export const MASKED_MAX_HASHES = 50;
export const NONPII_BODY_MAX = 4096;

const HEX64 = /^[0-9a-f]{64}$/;

function today(now) { return new Date(now).toISOString().slice(0, 10); }

/* Pure. A repeat adds 1 to `cleared` and moves lastSeen, never a second row.
   A new word past SUGGEST_MAX is dropped and `full` says so. */
export function addSuggestion(list, term, h, now = Date.now()) {
  const rows = Array.isArray(list) ? list : [];
  const day = today(now);
  const at = rows.findIndex((e) => e && e.term === term);
  if (at !== -1) {
    const next = rows.slice();
    next[at] = { ...rows[at], cleared: (rows[at].cleared || 0) + 1, lastSeen: day };
    return { list: next, added: false, full: false };
  }
  if (rows.length >= SUGGEST_MAX) return { list: rows, added: false, full: true };
  return { list: rows.concat([{ term, h, cleared: 1, masked: 0, firstSeen: day, lastSeen: day }]), added: true, full: false };
}

/* Pure. Adds 1 to `masked` for each record whose h is in `hashes`; every other
   hash is ignored. Returns changed: false when nothing matched. */
export function countMasked(list, hashes, now = Date.now()) {
  const rows = Array.isArray(list) ? list : [];
  const want = new Set((hashes || []).filter((x) => typeof x === "string" && HEX64.test(x)));
  let changed = false;
  const day = today(now);
  const next = rows.map((e) => {
    if (!e || !want.has(e.h)) return e;
    changed = true;
    return { ...e, masked: (e.masked || 0) + 1, lastSeen: day };
  });
  return { list: next, changed };
}

/* Pure. The masked-word body: { hashes: [64-hex, ...] }, 50 at most. Anything
   else is refused whole, and nothing about it is echoed back. */
export function maskedHashes(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.hashes)) return null;
  if (body.hashes.length > MASKED_MAX_HASHES) return null;
  if (!body.hashes.every((x) => typeof x === "string" && HEX64.test(x))) return null;
  return Array.from(new Set(body.hashes));
}

/* Pure. The normalized word of a suggestion body, or "" for anything else.
   Same rule as the page's NotesGate.nonPii.normalize, character for character. */
export function normalizeTerm(raw) {
  if (typeof raw !== "string") return "";
  const first = raw.trim().split(/\s+/)[0] || "";
  return first.toLowerCase().replace(/[^a-z'-]/g, "").slice(0, 40);
}

const BUILT_IN = new Set(FIRST_NAMES);

/* Pure. Is this term a first name, whole or in any part of a joined word? Such
   a word never goes on the live list (the user's ruling, 15 Dec 2026). Same
   rule as the page's holdsFirstName in assets/notes-gate.js. `term` is the
   output of normalizeTerm, never the raw words; `learned` is the first names
   stored in scrub-overrides:v1. */
export function holdsFirstName(term, learned) {
  const added = new Set((Array.isArray(learned) ? learned : []).map((w) => String(w).toLowerCase()));
  return [term, ...term.split(/['’-]/)].some((w) => w !== "" && (BUILT_IN.has(w) || added.has(w)));
}
