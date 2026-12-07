/* The particulars the draft lost, put back (DEV-3).
 *
 * WHERE THIS CAME FROM. One supervision note where the writer supplied both
 * halves: of 20 numbers typed into the intake 4 reached the draft, of 6 quoted
 * utterances 1, and of 7 trial-by-trial prompt-code strings none. The draft
 * read machine-made because it abstracted the writer's particulars away, not
 * because of style. His ruling (grill F-P3 A, 7 Dec): a check after the first
 * draft finds what the intake said and the draft dropped, and restores it in
 * place. What it cannot place goes to the conversation window, by a click.
 *
 * WHAT A PARTICULAR IS, as the writer typed it:
 *   number      a fraction (8 of 10, 8/10, 8 out of 10), a percentage (80%,
 *               80 percent), or a count with its noun (3 trials, 5 times, x3)
 *   duration    a number with a time unit (3 s, 30 sec, 2 minutes, 10-min)
 *   quote       a double-quoted span, straight or curly, of 1 to 15 words
 *   promptCode  a run of 3 or more prompt codes (I I G FP +)
 *   time        a clock time (3 pm, 3:15), his D2 b of 7 Dec
 * Not a particular: a date, which the scrub already holds as an identifier
 * token, and a number with nothing after it to say what it counts.
 *
 * IT ONLY INSERTS. A restored particular goes in as a parenthetical before the
 * end mark of the draft sentence that shares the most content words with the
 * intake sentence it came from: "BT implemented prompting procedures (3 s time
 * delay; 8 of 10 trials)." Every word the model wrote stays, in order. His
 * 10 Oct rule is that an automatic check never rewrites a correct sentence;
 * the engine draws each insertion as a green change the writer can undo (D1 b),
 * which is what keeps this an addition the writer sees rather than a rewrite.
 *
 * Pure: no DOM, no network, and it edits nothing it is given. Its counts are
 * audited; its text never is. Exposes window.NoteParticulars.
 */
(function () {
  "use strict";

  var KINDS = ["number", "duration", "quote", "promptCode", "time"];

  /* The placement floors and the cap, his spec's numbers. Chosen, not derived:
     a particular below either floor goes to the panel rather than into a
     sentence that shares little with where it came from. */
  var MIN_SHARED_STEMS = 2;
  var MIN_SHARED_SHARE = 0.25;
  var MAX_PER_SENTENCE = 2;
  var MAX_QUOTE_WORDS = 15;
  var MAX_CONTEXT_WORDS = 2;

  /* The duration pattern, copied from tools/sap-numbers.js because bt's page
     does not load that file. A test pins the two together. */
  var NUM = "(\\d+(?:\\.\\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|single)";
  var UNIT = "(seconds?|secs?|s|minutes?|mins?|min)";
  var DURATION_SRC = "\\b" + NUM + "[-\\s]*" + UNIT + "\\b";

  /* goal-candidates.js KNOWN_CODES, plus the minus for an incorrect trial,
     which that file reads as code-shaped without naming. A test pins it. */
  var PROMPT_CODES = ["I", "M", "P", "FP", "PP", "GP", "VP", "TP", "G", "V", "T", "+", "-"];
  var CODE = "(?:FP|PP|GP|VP|TP|I|M|P|G|V|T|\\+|-)";
  var CODE_SEP = "(?:\\s*[,/]\\s*|\\s+|-)";
  var CODE_RUN = new RegExp("(?<![A-Za-z0-9+\\-])" + CODE + "(?:" + CODE_SEP + CODE + "){2,}(?![A-Za-z0-9])", "g");
  var ONE_CODE = new RegExp(CODE, "g");

  var WORD_DIGITS = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10" };

  /* Words that end a particular's context and carry no weight in placement.
     The role words are here because nearly every sentence in a note has one,
     so sharing one says nothing about which sentence a particular came from. */
  var STOP = {};
  ("a an the of on in at to for with by from and or but nor then than as per each every across during " +
    "before after while when until into onto over under about around within without between through " +
    "is was were are be been being am pm it its he she they him her his hers their them this that these " +
    "those which who whom so not no more less out up down off also still again all both only just very " +
    "approximately approx total there here what how why where if do did does had has have will would " +
    "could should may might can our we us you your i me my always perhaps sometimes besides towards afterwards " +
    "client clients bt rbt bcba staff technician therapist caregiver parent mom dad").split(" ")
    .forEach(function (w) { STOP[w] = true; });

  var UNIT_WORD = /^(?:seconds?|secs?|s|minutes?|mins?|min|x)$/i;

  /* What a count counts: a plural noun, one of these singular ones ("1
     trial"), or a plural after one modifier ("3 independent mands"). Without
     it, "Session 3 went well" read as a count of "went well". */
  var COUNT_NOUN = /^(?:trial|time|item|response|prompt|mand|tact|step|target|token|opportunity|instance|occurrence|episode|attempt|session|program|probe|card|word|set|block|round|bite|point|page|problem|question|peer|minute|hour|day|week|month)$/;
  function isPlural(w) {
    return /^[a-z]{2,}s$/.test(w) && !/(?:ss|us|is)$/.test(w);
  }
  var CONTEXT_WORD = /^[a-z][a-z'-]*$/;

  // Dates and scrub tokens: never a particular, and nothing inside one is.
  var MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
  var DATES = [
    /\b\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}\b/g,
    /\b\d{4}-\d{1,2}-\d{1,2}\b/g,
    new RegExp("\\b" + MONTH + "\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b", "gi"),
    new RegExp("\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?" + MONTH + "\\b(?:,?\\s+\\d{4})?", "gi"),
    /\[\[?[A-Za-z]+(?:[_-]?\d+)?\]\]?/g,
  ];

  var TIMES = [
    /(?<![\w:.])(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*(?:[ap]m\b|[ap]\.m\.))?/gi,
    /(?<![\w:.])(?:1[0-2]|0?[1-9])\s*(?:[ap]m\b|[ap]\.m\.)/gi,
  ];
  var QUOTE = /["“]([^"“”\n]+)["”]/g;
  var FRACTION = /(?<![\w.\/])\d+(?:\.\d+)?\s*(?:\/|\s(?:out\s+of|of)\s)\s*\d+(?:\.\d+)?(?![\w\/])/gi;
  var PERCENT = /(?<![\w.])\d+(?:\.\d+)?\s*(?:%|percent\b)/gi;
  var TIMES_X = [/(?<![A-Za-z0-9])x\s?\d+(?![\w])/gi, /(?<![\w.])\d+\s?x(?![\w])/gi];
  var COUNT = /(?<![\w.:\/$])\d+(?:\.\d+)?(?=\s+[a-z])/g;

  function str(v) {
    return typeof v === "string" ? v : "";
  }

  /* ── Normalising, so "eight out of ten" keeps "8 of 10" ────────────── */

  function normalize(text) {
    return str(text).toLowerCase()
      .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
      .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\b/g, function (w) { return WORD_DIGITS[w]; })
      .replace(/(\d)\s*(?:\/|\bout\s+of\b)\s*(\d)/g, "$1 of $2")
      .replace(/(\d)\s+of\s+(\d)/g, "$1 of $2")
      .replace(/(\d)\s*(?:%|percent\b)/g, "$1%")
      .replace(/(\d)[-\s]*(?:seconds?|secs?|s)\b/g, "$1 s")
      .replace(/(\d)[-\s]*(?:minutes?|mins?)\b/g, "$1 min")
      .replace(/\bx\s?(\d+)\b/g, "$1x")
      .replace(/(\d)\s?x\b/g, "$1x")
      .replace(/(\d)\s*([ap])\.?m\b\.?/g, "$1 $2m")
      .replace(/\s+/g, " ")
      .trim();
  }

  function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function codesOf(text) {
    return (str(text).match(ONE_CODE) || []).join(" ");
  }

  /* ── Sentences that rebuild exactly ────────────────────────────────── */

  // Pieces whose concatenation is the text, so a rebuilt section reads exactly
  // as it did with only the insertions added. A full stop inside "2.5" is not
  // an end: an end mark is followed by whitespace or the end of the text.
  // An end mark after one of these, or inside a quote still open, ends
  // nothing: "Dr. " and "e.g. " are not sentence ends, and "I want that.
  // Now." is one quote.
  var ABBREV = /(?:^|[\s(])(?:dr|mr|mrs|ms|st|jr|sr|vs|etc|approx|cf|e\.g|i\.e)$/i;
  function quoteOpen(text) {
    var straight = (text.match(/"/g) || []).length;
    var opened = (text.match(/\u201c/g) || []).length;
    var closed = (text.match(/\u201d/g) || []).length;
    return straight % 2 === 1 || opened > closed;
  }

  function pieces(text) {
    var s = str(text);
    var out = [];
    var re = /[.!?]+["'”’)\]]*(?:\s+|$)|\n+/g;
    var last = 0;
    var m;
    while ((m = re.exec(s)) !== null) {
      if (!m[0]) { re.lastIndex += 1; continue; }
      var end = m.index + m[0].length;
      var isLine = m[0].charAt(0) === "\n";
      if (!isLine && end < s.length &&
          (ABBREV.test(s.slice(last, m.index + 1).replace(/\.$/, "")) || quoteOpen(s.slice(last, end)))) continue;
      out.push(s.slice(last, end));
      last = end;
    }
    if (last < s.length) out.push(s.slice(last));
    return out;
  }

  function intakeSentences(text) {
    var out = [];
    var offset = 0;
    str(text).split("\n").forEach(function (line) {
      var bullet = (line.match(/^\s*(?:[-*•◦]|\d+[.)])\s+/) || [""])[0];
      var at = offset + bullet.length;
      pieces(line.slice(bullet.length)).forEach(function (p) {
        if (p.trim()) out.push({ text: p, at: at });
        at += p.length;
      });
      offset += line.length + 1;
    });
    return out;
  }

  /* ── Content stems, for placement ──────────────────────────────────── */

  function stem(word) {
    var w = word.toLowerCase().replace(/'s$/, "");
    if (w.length > 5 && /ing$/.test(w)) w = w.slice(0, -3);
    else if (w.length > 4 && /ed$/.test(w)) w = w.slice(0, -2);
    else if (w.length > 4 && /es$/.test(w)) w = w.slice(0, -2);
    else if (w.length > 3 && /s$/.test(w) && !/ss$/.test(w)) w = w.slice(0, -1);
    if (w.length > 4 && /e$/.test(w)) w = w.slice(0, -1);
    return w;
  }

  /* A scrub token is a content word too: the scrub turns any capitalised word
     it cannot rule out into [[T101]], including the first word of a line, and
     the model writes the same token back. A role token ([CLIENT]) is in
     nearly every sentence, so it counts for nothing, like the role words. */
  var TOKEN_OR_WORD = /\[\[?[A-Za-z]+(?:[_-]?\d+)?\]\]?|[A-Za-z][A-Za-z'-]*/g;
  var ROLE_TOKEN = /^\[[A-Za-z]+(?:-\d+)?\]$/;

  function stems(text) {
    var seen = {};
    var out = [];
    (str(text).match(TOKEN_OR_WORD) || []).forEach(function (raw) {
      if (raw.charAt(0) === "[") {
        var t = raw.toLowerCase();
        if (!ROLE_TOKEN.test(raw) && !seen[t]) { seen[t] = true; out.push(t); }
        return;
      }
      var lower = raw.toLowerCase();
      var acronym = raw.length >= 2 && raw === raw.toUpperCase();
      if (STOP[lower]) return;
      if (raw.length < 3 && !acronym) return;
      var s = stem(raw);
      if (!seen[s]) { seen[s] = true; out.push(s); }
    });
    return out;
  }

  /* ── Finding them ──────────────────────────────────────────────────── */

  function overlaps(taken, start, end) {
    return taken.some(function (t) { return start < t[1] && end > t[0]; });
  }

  // Up to two words after a particular, so "3 s" goes back as "3 s time delay"
  // and "8 of 10" as "8 of 10 trials". A second word only follows a first that
  // is not already a plural noun, and never a past tense or adverb.
  function contextAfter(sentence, end) {
    var rest = sentence.slice(end);
    var words = [];
    var re = /^(\s+)([^\s.,;:!?()"“”]+)/;
    var used = 0;
    for (var i = 0; i < MAX_CONTEXT_WORDS; i++) {
      var m = rest.slice(used).match(re);
      if (!m) break;
      var w = m[2];
      if (!CONTEXT_WORD.test(w) || STOP[w] || UNIT_WORD.test(w) || /(?:ed|ly)$/.test(w)) break;
      if (i > 0 && /s$/.test(words[0]) && !/ss$/.test(words[0])) break;
      words.push(w);
      used += m[0].length;
    }
    return { text: sentence.slice(end, end + used), words: words };
  }

  function add(out, taken, sentence, kind, start, end, core) {
    taken.push([start, end]);
    out.push({ kind: kind, text: sentence.text.slice(start, end), core: core, at: sentence.at + start, sentence: sentence.text });
  }

  function scan(re, s, fn) {
    var r = new RegExp(re.source, re.flags);
    var m;
    while ((m = r.exec(s)) !== null) {
      fn(m);
      if (!m[0]) r.lastIndex += 1;
    }
  }

  /* A clause that names a prompt or a delay, on bt: bt.js tells the model to
     say "independently" or "with prompts" and no more about prompting, since
     the EHR holds the prompt type. */
  var PROMPT_CLAUSE = /\b(?:delay\w*|prompt\w*|wait\w*)\b/i;
  function clauseAround(s, start, end) {
    var before = s.slice(0, start).split(/[,;:]|\b(?:and|but|then|while)\b/i);
    var after = s.slice(end).split(/[,;:.!?]|\b(?:and|but|then|while)\b/i);
    return before[before.length - 1] + s.slice(start, end) + after[0];
  }

  function findIn(sentence, kinds, opts) {
    var s = sentence.text;
    var want = {};
    kinds.forEach(function (k) { want[k] = true; });
    var out = [];
    var taken = [];
    var skipPrompt = !!(opts && opts.skipPromptDurations);

    // Quotes first: a quote holding a scrub token ("more [[T101]] please") is
    // still the writer's quote, and the token restores inside it.
    scan(QUOTE, s, function (m) {
      var inner = m[1].trim().replace(/[.,;:!?]+$/, "");
      var n = (inner.match(/\S+/g) || []).length;
      if (!want.quote || n < 1 || n > MAX_QUOTE_WORDS || overlaps(taken, m.index, m.index + m[0].length)) {
        taken.push([m.index, m.index + m[0].length]);
        return;
      }
      add(out, taken, sentence, "quote", m.index, m.index + m[0].length, normalize(inner));
    });

    DATES.forEach(function (re) {
      scan(re, s, function (m) {
        if (!overlaps(taken, m.index, m.index + m[0].length)) taken.push([m.index, m.index + m[0].length]);
      });
    });

    TIMES.forEach(function (re) {
      scan(re, s, function (m) {
        var start = m.index, end = m.index + m[0].length;
        if (overlaps(taken, start, end)) return;
        // "a 1:10 ratio" is a staffing ratio, not a clock time.
        if (/ratio\W*$/i.test(s.slice(Math.max(0, start - 12), start)) || /^\s*ratio/i.test(s.slice(end))) {
          taken.push([start, end]);
          return;
        }
        if (!want.time) { taken.push([start, end]); return; }
        var core = normalize(m[0].replace(/\.$/, ""));
        if (/:/.test(core)) core = core.replace(/\s*[ap]m$/, "");
        add(out, taken, sentence, "time", start, end, core);
      });
    });

    scan(new RegExp(DURATION_SRC, "gi"), s, function (m) {
      var start = m.index, end = m.index + m[0].length;
      if (overlaps(taken, start, end)) return;
      // "ones" and "tens" are words, not "one s" and "ten s".
      if (/^[a-z]+s$/i.test(m[0])) return;
      var ctx = contextAfter(s, end);
      var full = end + ctx.text.length;
      if (!want.duration || (skipPrompt && PROMPT_CLAUSE.test(clauseAround(s, start, full)))) {
        taken.push([start, full]);
        return;
      }
      add(out, taken, sentence, "duration", start, full, normalize(m[0]));
    });

    [FRACTION, PERCENT].concat(TIMES_X).forEach(function (re) {
      scan(re, s, function (m) {
        var start = m.index, end = m.index + m[0].length;
        if (overlaps(taken, start, end)) return;
        var full = re === FRACTION || re === PERCENT ? end + contextAfter(s, end).text.length : end;
        if (!want.number) { taken.push([start, full]); return; }
        add(out, taken, sentence, "number", start, full, normalize(m[0]));
      });
    });

    scan(COUNT, s, function (m) {
      var start = m.index, end = m.index + m[0].length;
      if (overlaps(taken, start, end)) return;
      var ctx = contextAfter(s, end);
      var w = ctx.words;
      var nounFirst = w.length > 0 && (isPlural(w[0]) || COUNT_NOUN.test(w[0]));
      var nounSecond = !nounFirst && w.length > 1 && isPlural(w[1]);
      if (!nounFirst && !nounSecond) return;
      var used = nounFirst ? ctx.text.match(/^\s+\S+/)[0] : ctx.text;
      var full = end + used.length;
      if (overlaps(taken, start, full)) return;
      if (!want.number) { taken.push([start, full]); return; }
      add(out, taken, sentence, "number", start, full, normalize(m[0]) + " " + stem(nounFirst ? w[0] : w[1]));
    });

    scan(CODE_RUN, s, function (m) {
      var start = m.index, end = m.index + m[0].length;
      var codes = codesOf(m[0]).split(" ");
      if (codes.length < 3 || codes.every(function (c) { return c === "-"; })) return;
      if (overlaps(taken, start, end)) return;
      if (!want.promptCode) { taken.push([start, end]); return; }
      add(out, taken, sentence, "promptCode", start, end, codes.join(" "));
    });

    return out;
  }

  /* Every particular of the kinds asked for, in the order the writer typed
     them, each once. */
  function find(intake, kinds, opts) {
    var list = Array.isArray(kinds) ? kinds.filter(function (k) { return KINDS.indexOf(k) !== -1; }) : [];
    if (!list.length) return [];
    var all = [];
    intakeSentences(intake).forEach(function (sentence) {
      all = all.concat(findIn(sentence, list, opts));
    });
    all.sort(function (a, b) { return a.at - b.at; });
    var seen = {};
    return all.filter(function (p) {
      var key = p.kind + "|" + p.core;
      if (seen[key]) return false;
      seen[key] = true;
      return true;
    });
  }

  function durations(text) {
    var out = [];
    scan(new RegExp(DURATION_SRC, "gi"), str(text), function (m) {
      out.push({ index: m.index, text: m[0] });
    });
    return out;
  }

  /* ── Kept or lost ──────────────────────────────────────────────────── */

  function kept(p, draftNorm, draftCodes) {
    if (p.kind === "promptCode") {
      return draftCodes.some(function (run) { return (" " + run + " ").indexOf(" " + p.core + " ") !== -1; });
    }
    if (!p.core) return true;
    var count = p.kind === "number" ? p.core.match(/^(\S+) ([a-z][a-z'-]*)$/) : null;
    if (count) {
      // "23.5 points" is kept by "23.5 milestone points".
      return new RegExp("(?<![\\w.])" + escapeRe(count[1]) + "(?:\\s+\\S+){0,2}?\\s+" +
        escapeRe(count[2]) + "[a-z]*(?![\\w])").test(draftNorm);
    }
    return new RegExp("(?<![\\w.])" + escapeRe(p.core) + "(?![\\w%])").test(draftNorm);
  }

  function stringsOf(value, acc) {
    if (typeof value === "string") acc.push(value);
    else if (Array.isArray(value)) value.forEach(function (v) { stringsOf(v, acc); });
    else if (value && typeof value === "object") Object.keys(value).forEach(function (k) { stringsOf(value[k], acc); });
    return acc;
  }

  /* ── Putting it back ───────────────────────────────────────────────── */

  // A sentence that ends inside a closing quote has no place before its end
  // mark that is not inside the quote, so it is never a target.
  function insertInto(piece, list) {
    var trail = (piece.match(/\s*$/) || [""])[0];
    var body = piece.slice(0, piece.length - trail.length);
    var end = (body.match(/[.!?]+$/) || [""])[0];
    var head = body.slice(0, body.length - end.length).replace(/\s+$/, "");
    var gap = body.slice(head.length, body.length - end.length);
    return head + " (" + list.join("; ") + ")" + gap + end + trail;
  }

  function eligible(piece) {
    return !/[.!?]+["'”’)\]]+\s*$/.test(piece) && stems(piece).length > 0;
  }

  function zeroCounts() {
    var c = { restored: 0, unplaced: 0 };
    KINDS.forEach(function (k) { c[k] = 0; });
    return c;
  }

  /* opts: kinds, the kinds this tool takes; sections, the narrative keys a
     particular may go into; keptKeys, other keys whose text counts as the
     draft keeping one (a goal row that carries "3 of 5" has kept it);
     skipPromptDurations, bt's rule.

     Returns { output, restored, unplaced, counts }. `output` is a new object;
     the one given is not touched. `restored` lists each insertion with the
     exact text inserted, so the caller can draw it. The per-kind counts are of
     particulars the draft lost, restored or not. */
  function restore(output, intake, opts) {
    var o = output && typeof output === "object" ? output : {};
    var op = opts || {};
    var sections = Array.isArray(op.sections) ? op.sections : [];
    var counts = zeroCounts();
    var none = { output: o, restored: [], unplaced: [], counts: counts };
    var found = find(intake, op.kinds, op);
    if (!found.length) return none;

    var keys = sections.concat(Array.isArray(op.keptKeys) ? op.keptKeys : []);
    var draftText = keys.reduce(function (acc, k) { return stringsOf(o[k], acc); }, []).join("\n");
    var draftNorm = normalize(draftText);
    var draftCodes = [];
    scan(CODE_RUN, draftText, function (m) { draftCodes.push(codesOf(m[0])); });

    var lost = found.filter(function (p) { return !kept(p, draftNorm, draftCodes); });
    if (!lost.length) return none;

    var targets = [];
    sections.forEach(function (key) {
      if (typeof o[key] !== "string") return;
      pieces(o[key]).forEach(function (p, i) {
        targets.push({ key: key, index: i, text: p, stems: eligible(p) ? stems(p) : [], adds: [] });
      });
    });

    var unplaced = [];
    lost.forEach(function (p) {
      counts[p.kind] += 1;
      var source = stems(p.sentence);
      var best = null;
      var bestShared = 0;
      targets.forEach(function (t) {
        if (!t.stems.length) return;
        var shared = source.filter(function (s) { return t.stems.indexOf(s) !== -1; }).length;
        if (shared > bestShared) { best = t; bestShared = shared; }
      });
      var floor = Math.max(MIN_SHARED_STEMS, MIN_SHARED_SHARE * source.length);
      if (!best || bestShared < floor || best.adds.length >= MAX_PER_SENTENCE) {
        unplaced.push({ kind: p.kind, text: p.text });
        return;
      }
      best.adds.push(p);
    });

    var next = {};
    Object.keys(o).forEach(function (k) { next[k] = o[k]; });
    var restored = [];
    sections.forEach(function (key) {
      var mine = targets.filter(function (t) { return t.key === key; });
      if (!mine.some(function (t) { return t.adds.length; })) return;
      next[key] = mine.map(function (t) {
        if (!t.adds.length) return t.text;
        var texts = t.adds.map(function (p) { return p.text; });
        t.adds.forEach(function (p) {
          restored.push({ section: key, kind: p.kind, text: p.text, insert: "(" + texts.join("; ") + ")" });
        });
        return insertInto(t.text, texts);
      }).join("");
    });

    counts.restored = restored.length;
    counts.unplaced = unplaced.length;
    return { output: next, restored: restored, unplaced: unplaced, counts: counts };
  }

  /* Which marks are restored particulars. A mark is one when it is an
     addition in the section a particular went into and its whole text is that
     insertion. Matching the whole text, not a quote inside it, keeps a short
     pass mark ("8", "s") from taking the reason. Returns new marks. */
  function labelMarks(marks, inserts, why) {
    var key = function (t) { return str(t).replace(/\s+/g, " ").trim().toLowerCase(); };
    var list = Array.isArray(inserts) ? inserts : [];
    return (Array.isArray(marks) ? marks : []).map(function (m) {
      var hit = m && m.type === "ins" && list.some(function (i) {
        return i && i.section === m.id && key(i.text) === key(m.text);
      });
      if (!hit) return m;
      var next = {};
      Object.keys(m).forEach(function (k) { next[k] = m[k]; });
      next.why = why;
      next.particular = true;
      return next;
    });
  }

  window.NoteParticulars = {
    labelMarks: labelMarks,
    KINDS: KINDS,
    PROMPT_CODES: PROMPT_CODES,
    DURATION_SRC: DURATION_SRC,
    find: find,
    durations: durations,
    normalize: normalize,
    restore: restore,
    zeroCounts: zeroCounts,
  };
})();
