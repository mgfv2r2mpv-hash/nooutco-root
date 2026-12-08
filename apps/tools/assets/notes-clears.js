/*
 * notes-clears.js - a flagged word cleared as "not a name", for one page load.
 *
 * WHAT THIS IS. A technician taps a highlighted word and answers "Is this a
 * name?". Unticked, the word goes to the model as typed: the tapped occurrence
 * ("This time") or every occurrence of that exact spelling in the note
 * ("This document"). The user's ruling of 7 Dec (DEV-110 Rev 2): no one but an
 * admin persists a non-PHI word, so a clear lives here, in page memory, and
 * nowhere else. Nothing in this file writes localStorage or IndexedDB.
 *
 * WHAT A CLEAR NEVER DOES.
 *   - It never clears an identifier. A word inside a date, phone, address or
 *     record number keeps that span's token whatever was cleared.
 *   - It never beats a role cue. "client max" anywhere in the text masks every
 *     "max", in either scope, the rule screenFilter used to apply.
 *   - It never reaches another note. Clears are keyed by the document: one note
 *     of one tool, a key the engine steps on Clear.
 *
 * HOW A CLEAR REACHES THE SCRUB. keepingClears() swaps each cleared occurrence
 * for a sentinel before the scrub runs and swaps it back after. The sentinel is
 * private-use characters only, so the name pass cannot read it as a word, and
 * applyScrub (case-blind, every occurrence) cannot replace it. Identifier spans
 * and cued words are read from the text BEFORE the swap, so a sentinel can
 * never hide "12 Max Street" from the identifier pass.
 */
(function () {
  "use strict";

  /* ── The store: page memory, one record per document ──
     { words: { spelling: true }   "This document" in an intake field
       anchors: [ anchor ]         "This time" in an intake field, and every
                                   clear made in a box that is not the intake
       masks: [ anchor ] }         a "This time" tick that re-masks one
                                   occurrence of a document-cleared spelling
     anchor = { field, word, sentence, ordinal, idx }. field is the intake
     field id, or BOX for any other box. */
  var BOX = "box";
  var records = {};
  var currentDoc = "";
  var context = null;

  function blank() { return { words: {}, anchors: [], masks: [] }; }
  function rec(doc) {
    var key = doc == null ? currentDoc : doc;
    if (!records[key]) records[key] = blank();
    return records[key];
  }

  /* Every clear gone. Anything the page scrubbed while they stood (the held
     intake) is now stale, so the page is told. */
  function reset() {
    records = {};
    try { window.dispatchEvent(new CustomEvent("notes-clears-reset")); } catch (e) { /* no listener to tell */ }
  }

  function setDoc(key) {
    var next = String(key || "");
    if (next === currentDoc) return;
    currentDoc = next;
  }

  /* A Clear starts a new intake, possibly about a different client, so the old
     document's clears are dropped rather than left behind in memory. */
  function dropDoc(key) { delete records[String(key || "")]; }

  /* The engine tells this file which textareas are the intake, what the intake
     says (for role cues across fields) and what the conversation already
     carries. A page with no engine (the scrub test page) gets the defaults. */
  function setContext(ctx) { context = ctx || null; }
  function ctx() { return context || {}; }

  function fieldKeyOf(ta) {
    var c = ctx();
    if (c.fieldKeyOf) return c.fieldKeyOf(ta);
    var id = ta && ta.id ? String(ta.id) : "";
    return /^field-/.test(id) ? id.slice(6) : BOX;
  }

  /* ── Text geometry ── */

  /* Sentences with their offsets. A sentence ends at . ! or ? followed by
     space, or at a line break. Good enough to anchor a tap: an anchor that
     fails to match fails MASKED, which is the direction this has to fail in. */
  function sentencesOf(text) {
    var out = [];
    var re = /[^\n.!?]*(?:[.!?]+(?=\s|$)|[^\n.!?]+(?=\n|$))|[^\n]+/g;
    var t = String(text || "");
    var m;
    while ((m = re.exec(t)) !== null) {
      if (!m[0]) { re.lastIndex += 1; continue; }
      out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
    }
    return out;
  }

  function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  /* Same word edges as detection and applyScrub (\b), but case-exact. */
  function occurrences(text, spelling) {
    var out = [];
    if (!spelling) return out;
    var re;
    try { re = new RegExp("\\b" + escapeRe(spelling) + "\\b", "g"); } catch (e) { return out; }
    var m;
    var t = String(text || "");
    while ((m = re.exec(t)) !== null) {
      if (!m[0].length) { re.lastIndex += 1; continue; }
      out.push(m.index);
    }
    return out;
  }

  function anchorAt(field, text, start, word) {
    var sents = sentencesOf(text);
    for (var i = 0; i < sents.length; i++) {
      var s = sents[i];
      if (start < s.start || start >= s.end) continue;
      var sentence = s.text.trim();
      var ordinal = 0;
      for (var j = 0; j < i; j++) if (sents[j].text.trim() === sentence) ordinal += 1;
      var idx = occurrences(s.text, word).indexOf(start - s.start);
      if (idx < 0) return null;
      return { field: field, word: word, sentence: sentence, ordinal: ordinal, idx: idx };
    }
    return null;
  }

  /* A box anchor ignores the ordinal: the boxes are joined differently at each
     send (one string for the gate, one per answer for the wire), so the same
     sentence can sit at a different ordinal each time. */
  function sameAnchor(a, b) {
    return a.field === b.field && a.word === b.word && a.sentence === b.sentence &&
      a.idx === b.idx && (a.field === BOX || a.ordinal === b.ordinal);
  }

  function hasAnchor(list, a) {
    for (var i = 0; i < list.length; i++) if (sameAnchor(list[i], a)) return true;
    return false;
  }

  function scrubApi() { return (window.NotesGate && window.NotesGate._scrub) || null; }

  function identifierSpans(text) {
    var s = scrubApi();
    var t = String(text || "");
    if (!s || !s.detectIdentifiers || !t) return [];
    var spans = [];
    var hits;
    try { hits = s.detectIdentifiers(t) || []; } catch (e) { return [{ start: 0, end: t.length }]; }
    hits.forEach(function (h) {
      var lit = String(h.text || "");
      if (!lit) return;
      var from = 0;
      var at;
      while ((at = t.indexOf(lit, from)) !== -1) {
        spans.push({ start: at, end: at + lit.length });
        from = at + 1;
      }
    });
    return spans;
  }

  /* Where a multi-word name sits. detectNames returns single words, and the
     overlay marks each one, so "Max Smith" is two adjacent marks. A clear is
     of one word, so it never reaches a word that runs into another detected
     word across a space or a hyphen: un-swapping half a name would send the
     first name in clear beside a masked surname. */
  function nameSpans(text) {
    var s = scrubApi();
    var t = String(text || "");
    if (!s || !s.detectNames || !t) return [];
    var names;
    try { names = s.detectNames(t) || []; } catch (e) { return [{ start: 0, end: t.length }]; }
    var hits = [];
    names.forEach(function (n) {
      var lit = String(n || "");
      if (!lit) return;
      var re;
      try { re = new RegExp("\\b" + escapeRe(lit) + "\\b", "gi"); } catch (e) { return; }
      var m;
      while ((m = re.exec(t)) !== null) {
        if (!m[0].length) { re.lastIndex += 1; continue; }
        hits.push({ start: m.index, end: m.index + m[0].length });
      }
    });
    hits.sort(function (x, y) { return x.start - y.start; });
    var spans = [];
    var run = null;
    hits.forEach(function (h) {
      if (run && h.start >= run.end && /^[ \t]*-?[ \t]*$/.test(t.slice(run.end, h.start)) && h.start - run.end <= 3) {
        run.end = Math.max(run.end, h.end);
        run.count += 1;
        return;
      }
      if (run && run.count > 1) spans.push({ start: run.start, end: run.end });
      run = { start: h.start, end: h.end, count: 1 };
    });
    if (run && run.count > 1) spans.push({ start: run.start, end: run.end });
    return spans;
  }

  /* Spans no clear can reach: identifiers and multi-word names. */
  function protectedSpans(text) { return identifierSpans(text).concat(nameSpans(text)); }

  function insideAny(spans, start, end) {
    for (var i = 0; i < spans.length; i++) {
      if (start < spans[i].end && end > spans[i].start) return true;
    }
    return false;
  }

  function cuedSet(text) {
    var s = scrubApi();
    if (!s || !s.cuedWords) return {};
    try { return s.cuedWords(String(text || "")) || {}; } catch (e) { return {}; }
  }

  function bareLower(word) { return String(word || "").replace(/['‘’]s$/i, "").toLowerCase(); }

  function intakeText() {
    var c = ctx();
    if (!c.intakeTexts) return "";
    var o = c.intakeTexts() || {};
    return Object.keys(o).map(function (k) { return o[k] || ""; }).join("\n");
  }

  /* ── Is this one occurrence cleared? ── */

  function clearedAt(field, text, start, word, r) {
    if (field === BOX) {
      var a = anchorAt(BOX, text, start, word);
      return !!a && hasAnchor(r.anchors, a);
    }
    var an = anchorAt(field, text, start, word);
    if (an && hasAnchor(r.masks, an)) return false;
    if (r.words[word]) return true;
    return !!an && hasAnchor(r.anchors, an);
  }

  /* What the popover and the overlay need to know about a tapped mark. The
     cue, identifier and name reads cover the whole text, so statusMany does
     them once for every mark the overlay draws on a keystroke. */
  function readsFor(t, cueText) {
    return {
      cues: cuedSet(cueText != null ? cueText : t + "\n" + intakeText()),
      ids: identifierSpans(t),
      names: nameSpans(t),
    };
  }

  function statusWith(field, t, start, end, reads) {
    var word = t.slice(start, end);
    var out = { word: word, cleared: false, cued: false, identifier: false, twoWord: false };
    if (!word) return out;
    if (/\s/.test(word.trim())) { out.twoWord = true; return out; }
    if (reads.cues[bareLower(word)]) { out.cued = true; return out; }
    if (insideAny(reads.ids, start, end)) { out.identifier = true; return out; }
    if (insideAny(reads.names, start, end)) { out.twoWord = true; return out; }
    out.cleared = clearedAt(field, t, start, word, rec());
    return out;
  }

  function status(field, text, start, end, cueText) {
    var t = String(text || "");
    if (!t.slice(start, end)) return statusWith(field, t, start, end, { cues: {}, ids: [], names: [] });
    return statusWith(field, t, start, end, readsFor(t, cueText));
  }

  /* ranges: [{start, end}]. One status per range, the reads done once. */
  function statusMany(field, text, ranges) {
    var t = String(text || "");
    var list = ranges || [];
    if (!list.length) return [];
    var reads = readsFor(t);
    return list.map(function (r) { return statusWith(field, t, r.start, r.end, reads); });
  }

  /* ── Confirm ──
     opts: { field, text, start, end, name (the box's tick), scope: "time" or
     "document" }. Returns { ok, cleared } or { ok: false, reason }. */
  function confirm(opts) {
    var o = opts || {};
    var field = o.field || BOX;
    var text = String(o.text || "");
    var start = Number(o.start);
    var end = Number(o.end);
    var word = text.slice(start, end);
    var st = status(field, text, start, end, o.cueText);
    if (!word || st.twoWord || st.cued || st.identifier) {
      if (!o.name) return { ok: false, reason: st.twoWord ? "two-word" : st.cued ? "cued" : "identifier" };
    }
    var r = rec();
    var docScope = o.scope === "document";
    var anchor = anchorAt(field, text, start, word);

    if (o.name) {
      if (docScope) {
        if (field !== BOX) delete r.words[word];
        r.anchors = r.anchors.filter(function (a) { return !(a.word === word && a.field === field); });
        r.masks = r.masks.filter(function (a) { return !(a.word === word && a.field === field); });
      } else if (anchor) {
        r.anchors = r.anchors.filter(function (a) { return !sameAnchor(a, anchor); });
        if (field !== BOX && r.words[word] && !hasAnchor(r.masks, anchor)) r.masks.push(anchor);
      }
      return { ok: true, cleared: false, word: word };
    }

    if (docScope && field !== BOX) {
      r.words[word] = true;
      r.masks = r.masks.filter(function (a) { return a.word !== word || a.field === BOX; });
    } else if (docScope) {
      occurrences(text, word).forEach(function (at) {
        var a = anchorAt(BOX, text, at, word);
        if (a && !hasAnchor(r.anchors, a)) r.anchors.push(a);
      });
    } else if (anchor) {
      r.masks = r.masks.filter(function (a) { return !sameAnchor(a, anchor); });
      if (!hasAnchor(r.anchors, anchor)) r.anchors.push(anchor);
    } else {
      return { ok: false, reason: "no-anchor" };
    }
    return { ok: true, cleared: true, word: word };
  }

  /* ── The swap ── */

  var SENTINEL_EDGE = "";
  var SENTINEL_BASE = 0xE100;
  var SENTINEL_SPAN = 0x0F00;
  var SENTINEL_RE = /[-][-]/g;

  function sentinel(n) {
    return SENTINEL_EDGE +
      String.fromCharCode(SENTINEL_BASE + (n % SENTINEL_SPAN)) +
      String.fromCharCode(SENTINEL_BASE + Math.floor(n / SENTINEL_SPAN) % SENTINEL_SPAN) +
      SENTINEL_EDGE;
  }

  function candidateWords(field, r) {
    var set = {};
    if (field !== BOX) Object.keys(r.words).forEach(function (w) { set[w] = true; });
    r.anchors.forEach(function (a) { if (a.field === field) set[a.word] = true; });
    return Object.keys(set);
  }

  /* fields: { key: text }. opts.box: every field is a box (not the intake).
     opts.cueText: the text a role cue is looked for in; by default every field
     given plus the intake. fn(swapped, restore) runs the scrub and may return a
     promise; restore(text) puts every cleared word back. */
  function keepingClears(fields, fn, opts) {
    var o = opts || {};
    var src = fields || {};
    var keys = Object.keys(src);
    var r = rec(o.doc);
    var all = keys.map(function (k) { return String(src[k] || ""); }).join("\n");
    var cues = cuedSet(o.cueText != null ? o.cueText : all + "\n" + intakeText());
    var table = {};
    var n = 0;
    var swapped = {};
    keys.forEach(function (k) {
      var text = String(src[k] || "");
      var field = o.box ? BOX : k;
      var words = candidateWords(field, r).filter(function (w) { return !cues[bareLower(w)]; });
      if (!words.length) { swapped[k] = text; return; }
      var ids = protectedSpans(text);
      var hits = [];
      words.forEach(function (w) {
        occurrences(text, w).forEach(function (at) {
          if (insideAny(ids, at, at + w.length)) return;
          if (!clearedAt(field, text, at, w, r)) return;
          hits.push({ start: at, end: at + w.length, word: w });
        });
      });
      hits.sort(function (a, b) { return a.start - b.start; });
      var out = "";
      var pos = 0;
      hits.forEach(function (h) {
        if (h.start < pos) return;
        var s = sentinel(n++);
        table[s] = h.word;
        out += text.slice(pos, h.start) + s;
        pos = h.end;
      });
      swapped[k] = out + text.slice(pos);
    });
    /* An unknown sentinel is dropped rather than left in: nothing it stood for
       is known, and a stray private-use character must not reach a model. */
    function restore(s) {
      return String(s == null ? "" : s).replace(SENTINEL_RE, function (m) {
        return Object.prototype.hasOwnProperty.call(table, m) ? table[m] : "";
      });
    }
    return fn(swapped, restore);
  }

  function hasSentinel(s) { SENTINEL_RE.lastIndex = 0; return SENTINEL_RE.test(String(s || "")); }

  /* Does the conversation already carry this spelling? Then a tick cannot take
     it back out of what was sent, and the popover says so. */
  function alreadySent(word) {
    var c = ctx();
    return !!(c.conversationHas && c.conversationHas(word));
  }

  /* ── Emptied on a reload (by being memory), a back-forward restore, and a
     sign-in change. A Clear steps the document key in the engine. ── */
  function ownerNow() {
    var g = window.NotesGate;
    try { return g && g.sessionOwner ? g.sessionOwner() : null; } catch (e) { return null; }
  }
  var owner = ownerNow();
  window.addEventListener("pageshow", function (e) { if (e && e.persisted) reset(); });
  /* The auth event also fires on a token refresh for the same person, which
     must not throw away the clears mid-note. Only a different signed-in
     person, or nobody, empties them. */
  window.addEventListener("notes-auth-change", function () {
    var next = ownerNow();
    if (next === owner) return;
    owner = next;
    reset();
  });

  window.NotesClears = {
    BOX: BOX,
    setDoc: setDoc,
    doc: function () { return currentDoc; },
    dropDoc: dropDoc,
    setContext: setContext,
    fieldKeyOf: fieldKeyOf,
    status: status,
    confirm: confirm,
    keepingClears: keepingClears,
    hasSentinel: hasSentinel,
    alreadySent: alreadySent,
    reset: reset,
    statusMany: statusMany,
    // exposed for tests
    _sentencesOf: sentencesOf,
    _anchorAt: anchorAt,
    _count: function () {
      var r = rec();
      return Object.keys(r.words).length + r.anchors.length;
    },
  };
})();
