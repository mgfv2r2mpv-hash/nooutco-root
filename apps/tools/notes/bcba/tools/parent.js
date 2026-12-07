/* Parent/caregiver training note tool config - ported from /notes/parent/ with
 * prompts intact, plus the shared engine's revision loop and a starter hint
 * catalog. */
(function () {
  var menu = window.NoteToolsUtil.menu;
  var normalizeHints = window.NoteToolsUtil.normalizeHints;
  var normalizeRevision = window.NoteToolsUtil.normalizeRevision;
  var hintSchema = window.NoteToolsUtil.hintSchema;
  var revisionKeys = window.NoteToolsUtil.revisionKeys;

  // Canonical option lists - these labels are both the menu the AI may choose
  // from and the strings the output checklist renders. They match the EHR form.
  var INDIVIDUALS = ["Parent/Caregiver", "Client", "Technician", "Teacher", "Specialist/s", "Sibling(s)/Peer(s)"];

  var SUPPORT_ACTIVITIES = [
    "Collected data on current goals",
    "Modeled strategies/interventions",
    "Problem-solved concerns",
    "Discussed programs/progress/data collection",
    "Feedback provided",
  ];

  var CAREGIVER_RESPONSES = [
    "Parent/Family is not responding to training due to large barriers and/or resistance.",
    "Parent/Family is trying to learn new strategies, but there are some small barriers to generalization.",
    "Parent/Family is responding to training and generalization of skills is occurring. There are no barriers with their training.",
  ];

  var PROGRESS_OPTIONS = [
    "Minimal progress towards goals",
    "Moderate progress towards goals",
    "Substantial progress towards goals",
  ];

  var GROUP_OPTIONS = {
    individualsPresent: INDIVIDUALS,
    supportActivities: SUPPORT_ACTIVITIES,
    caregiverResponse: CAREGIVER_RESPONSES,
    progressStatus: PROGRESS_OPTIONS,
  };

  var FORM_SECTIONS = [
    { kind: "checklist", heading: "Individuals Present", group: "individualsPresent" },
    { kind: "checklist", heading: "Caregiver Received the Following Support", group: "supportActivities" },
    { kind: "single", heading: "Caregiver Response to Training", group: "caregiverResponse" },
    { kind: "single", heading: "Progress Status", group: "progressStatus" },
    { kind: "narrative", heading: "Summary of Goal Progress & Modifications", key: "summary", minHeight: 110 },
    { kind: "narrative", heading: "Behavior Analyst Follow Up", key: "followup", minHeight: 80 },
  ];

  var SECTION_IDS = ["individualsPresent", "supportActivities", "caregiverResponse", "progressStatus", "summary", "followup"];

  var HINT_CATALOG = {
    thin_section: "Thin relative to the form's expectations",
    ambiguous_item: "Clarify",
    other: "",
  };

  /* ── Response schema ───────────────────────────────────────────────────
     What the model is CONSTRAINED to, not merely asked for. The stored
     prompt's output format describes the same shape, but for a served draft
     this is the enforcement.

     IT IS ALSO WHAT TURNS THE EXPERT ON. expertSectionIds() in engine.jsx reads
     its section enum and returns null for a tool that has no schema, so until
     this existed the second reading never ran on this tool. His instruction,
     2026-08-30: extend the expert to sup, parent and assess.

     The enum comes from SECTION_IDS rather than formSections, which is the one
     distinction the comparison bench had to learn the hard way. */

  var str = { type: "string" };
  var enumArray = function (values) {
    return { type: "array", items: { type: "string", enum: values } };
  };
  // Single-selects allow "" for "the notes do not support a choice", so the
  // model has an honest option other than picking one at random.
  var enumOrBlank = function (values) {
    return { type: "string", enum: values.concat([""]) };
  };
  var revision = revisionKeys(SECTION_IDS);

  var RESPONSE_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: [
      "individualsPresent", "supportActivities", "caregiverResponse",
      "progressStatus", "summary", "followup", "hints",
    ],
    properties: {
      individualsPresent: enumArray(INDIVIDUALS),
      supportActivities: enumArray(SUPPORT_ACTIVITIES),
      caregiverResponse: enumOrBlank(CAREGIVER_RESPONSES),
      progressStatus: enumOrBlank(PROGRESS_OPTIONS),
      summary: str,
      followup: str,
      // An empty array is the "note stands on its own" case, so hints is
      // required as a key even though it is routinely empty. The shape is
      // shared, so rank, kind and the whole-note section arrive here without
      // this file restating any of them.
      hints: hintSchema(HINT_CATALOG, SECTION_IDS),
      // Optional, and shared: the engine sends REVISION_RULES on every turn of
      // every tool, so a schema that omitted these would leave the model
      // unable to obey rules it is still being told to follow.
      bcbaQuestion: revision.bcbaQuestion,
      answer: revision.answer,
      crossSection: revision.crossSection,
    },
  };

  /* THE LOGGED-OUT PROMPT IS A BASIC ONE (card DEV-111, ruling F-P12 A).
     Drafting reads the full system prompt from the voice-module prompt store,
     inside the Worker, and this file no longer holds it. What stays here is
     what the logged-out Generate Prompt button hands a visitor to paste
     elsewhere: this short prompt, the section labels below and their scrubbed
     notes. The drafting prompt is edited in voice-module (src/prompts/), never
     here. The wording is the approved text on the spec, pinned by
     copy-prompt-logged-out.spec.js. */
  var BASIC_PROMPT = "You are a BCBA writing a parent and caregiver training note. The BCBA is the author; name the actors \"BCBA\" and \"Caregiver\". Use only the facts in the notes below and add no activity, number or event that is not there. Write plain third-person clinical prose. Leave a section empty if the notes say nothing for it.";

  var LABELED_FORMAT_BLOCK = "\n\nOUTPUT FORMAT\nReturn labeled sections in the exact order below. For each \"[tick]\" line, list ONLY the options that apply, comma-separated and verbatim from that section's allowed list; if none apply write \"None selected.\" For \"[choose one]\" pick exactly one allowed option (or \"None\"). For \"[narrative]\" write the prose. No JSON, no preamble, no commentary.\n\nINDIVIDUALS PRESENT [tick]\nCAREGIVER RECEIVED THE FOLLOWING SUPPORT [tick]\nCAREGIVER RESPONSE TO TRAINING [choose one]\nPROGRESS STATUS [choose one]\nSUMMARY OF GOAL PROGRESS & MODIFICATIONS [narrative: 3-5 clinical sentences]\nBEHAVIOR ANALYST FOLLOW UP [narrative: 1 to 3 task-list items, each an action with a deliverable, one per line, no bullets/numbers]";

  function buildUserPrompt(values) {
    return [
      "Session notes (primary source, expand faithfully, never fabricate):",
      (values.sessionNotes || "").trim() || "(none provided)",
      "",
      "ALLOWED CHECKBOX OPTIONS (return only verbatim values from these lists):",
      "- individualsPresent: " + menu(INDIVIDUALS),
      "- supportActivities: " + menu(SUPPORT_ACTIVITIES),
      "",
      'ALLOWED SINGLE-SELECT OPTIONS (one verbatim value, or "" if unclear):',
      "- caregiverResponse: " + menu(CAREGIVER_RESPONSES),
      "- progressStatus: " + menu(PROGRESS_OPTIONS),
    ].join("\n");
  }

  /* FOLLOW UP IS A TASK LIST, NOT A QUESTION LIST. A production parent note's
     Follow Up came back as "Clarify baseline climbing rate...", "Specify
     topography...", "Confirm whether ...": the model's own gap questions,
     written into a field the BCBA signs as their own next steps. His word for
     it was "the WORST of the whole lot". The prompt now defines the field;
     this is the backstop for a draft that ignores it. A line that opens with a
     request for information, or ends in a question mark, is moved to hints. */
  // Narrow on purpose. "Confirm onboarding date with the new technician" is a
  // real task, so only the wordings that ask the author something are caught.
  var QUESTION_LINE = /^\s*(clarify|specify|(confirm|verify|determine|check|ask|identify) (whether|if)|find out (whether|if))\b|\?\s*$/i;

  function splitFollowupQuestions(text) {
    var kept = [];
    var hints = [];
    String(text || "").split("\n").forEach(function (line) {
      if (!line.trim()) return;
      if (QUESTION_LINE.test(line)) {
        hints.push({ section: "followup", code: "ambiguous_item", detail: line.trim().split(/\s+/).slice(0, 10).join(" ") });
      } else {
        kept.push(line);
      }
    });
    return { kept: kept.join("\n"), hints: hints };
  }

  /* TWO DEFAULTS HE RULED, HELD BY CODE. Approved 2026-10-04 (Q7, "accepted").
     The prompt already states both, and his two live runs that day still
     left Technician out of 3 of 6 drafts and Caregiver Response wrong or blank
     in 3 of 8. The Follow Up check above is code and held in 8 of 8, so these
     are code too. Both only ever ADD a checkbox or fill a blank one: nothing
     here removes a person or a word the notes name. (The barrier rule below
     is the one that changes a pick, and only ever downward.)

     They run only on a real draft, where the engine passes the intake it was
     written from (ctx.intake, scrubbed, so a BT reads "[BT]"). */
  var BT = "\\[?(?:bt|rbt|technician|tech)\\]?";
  var BT_ABSENT = new RegExp(
    "\\b(?:no|without(?:\\s+(?:the|a))?)\\s+" + BT + "(?![a-z])" +
    "|" + BT + "\\s+(?:was\\s+|is\\s+)?(?:absent|not\\s+(?:present|there|in\\s+session)|out\\s+(?:today|sick)|did\\s+not\\s+attend|didn'?t\\s+attend|cancell?ed)" +
    "|when\\s+(?:the\\s+)?" + BT + "\\s+is\\s+(?:present|there|back)" +
    "|\\b(?:caregivers?|parents?|client)\\s+and\\s+(?:caregivers?|parents?|client)\\s+only\\b",
    "i");

  /* A BARRIER TO GENERALIZATION, also held by code (Kaleb, 2026-10-04, Q
     "Caregiver Response", A). The third Caregiver Response says there are no
     barriers, and his run-3 drafts still picked it beside a missed step. Two
     things in the notes are a barrier: a caregiver step missed (a Parent Goal
     count a/b with b above 0, or a caregiver who forgot, missed or was late),
     and a poor client response (a client goal with no trial correct), because
     "there are barriers to generalization to caregivers (client response)".
     Either one moves the third option down to the second, with a hint. */
  var CAREGIVER = /\b(?:caregivers?|parents?|mom|dad|mother|father|grand(?:ma|pa|mother|father|parents?)|family)\b/i;
  var MISSED_STEP = /\b(?:forg[eo]t\w*|miss(?:ed|es|ing)|late|needed\s+(?:a\s+|the\s+)?(?:reminder|prompt))\b/i;
  var NEGATED = /\b(?:not|never|no|without|n't)\s+(?:\w+\s+)?$/i;
  var COUNT = /\b(\d+)\s*\/\s*(\d+)\b/g;

  function counts(line) {
    var found = [], m;
    COUNT.lastIndex = 0;
    while ((m = COUNT.exec(line))) found.push({ done: +m[1], missed: +m[2] });
    return found;
  }

  /* The caregiver has to be the one who missed: the miss word follows the
     caregiver within a few words, with no other actor between ("Mom said the
     client missed school" is the client). "Late" counts only for a prompt or
     reinforcement, never for arriving late. */
  var OTHER_ACTOR = /\b(?:client|child|kid|he|she|they|sibling|brother|sister|teacher|bt|technician)\b/i;
  var LATE_STEP = /\blate\s+(?:prompt|reinforc|deliver)|\b(?:prompt|reinforc|deliver)\w*\s+(?:\w+\s+){0,2}late\b/i;

  function caregiverMissedStep(sentence) {
    var who = CAREGIVER.exec(sentence);
    if (!who) return false;
    var after = sentence.slice(who.index + who[0].length);
    var m = MISSED_STEP.exec(after);
    if (!m) return false;
    var between = after.slice(0, m.index);
    if (NEGATED.test(between) || OTHER_ACTOR.test(between) || between.split(/\s+/).filter(Boolean).length > 5) return false;
    return !/^late$/i.test(m[0]) || LATE_STEP.test(sentence);
  }

  function generalizationBarrier(intake) {
    var inParent = false, reason = "";
    String(intake).split(/\n/).forEach(function (line) {
      if (/\bparent goals?\s*:/i.test(line)) inParent = true;
      else if (/\b(?:client|child|skill|behavior) goals?\s*:/i.test(line)) inParent = false;
      var parentLine = inParent || /\bparent goal\b/i.test(line);
      /* A percentage on the line settles the notation. Some authors write a/b
         as correct out of total, so "5/5 100%" is a perfect caregiver, not 5
         misses: with a percentage, a miss is anything under 100 and no trial
         correct is 0. Without one, a/b is read as correct/incorrect. */
      var pct = /\b(\d{1,3})\s*%/.exec(line);
      counts(line).forEach(function (c) {
        if (reason) return;
        var missed = pct ? +pct[1] < 100 : c.missed > 0;
        var noneCorrect = pct ? +pct[1] === 0 : c.done === 0 && c.missed > 0;
        if (parentLine && missed) reason = "a caregiver step was missed (" + c.done + "/" + c.missed + " on a parent goal)";
        else if (!parentLine && noneCorrect) reason = "the client got no trial correct on a goal (" + c.done + "/" + c.missed + ")";
      });
      if (!reason && line.split(/[.!?;]\s+/).some(caregiverMissedStep)) reason = "the notes say a caregiver missed a step";
    });
    return reason;
  }

  /* PROGRESS STATUS, HELD BY CODE where his ruling settles it. The prompt
     states it (progressStatus, under CHECKBOX INFERENCE): "A client goal at 0
     of 3 beside caregiver goals at 85 to 100 percent is Moderate progress: not
     Minimal, because the caregiver goals carry it, and not Substantial, because
     a client goal with no trial correct holds it back. Substantial only when
     the caregiver goals and the client goals both moved." His 9 Oct 2026 bench
     run still picked other than Moderate on exactly that note (v1), so the
     ruling is held here the way the Caregiver Response one is.

     It reads the goal data lines only. A follow-up question ("Q: You wrote 0/3
     on ...") quotes data already counted from the boxes, so it is skipped, and
     it ends a goal section the way a new heading does: an answer is not under
     "Parent Goals:" unless it says Parent Goal itself. */
  var STRONG_PCT = 85;

  function goalData(intake) {
    var inParent = false;
    var lines = [];
    String(intake).split(/\n/).forEach(function (line) {
      if (/^\s*Q:/.test(line)) { inParent = false; return; }
      if (/\bparent goals?\s*:/i.test(line)) inParent = true;
      else if (/\b(?:client|child|skill|behavior) goals?\s*:/i.test(line)) inParent = false;
      var found = counts(line);
      if (!found.length) return;
      var pct = /\b(\d{1,3})\s*%/.exec(line);
      lines.push({ parent: inParent || /\bparent goal\b/i.test(line), count: found[0], pct: pct ? +pct[1] : null });
    });
    return lines;
  }

  // Same notation rule as the barrier: a percentage on the line settles it.
  function noneCorrect(d) { return d.pct !== null ? d.pct === 0 : d.count.done === 0 && d.count.missed > 0; }
  function strong(d) {
    if (d.pct !== null) return d.pct >= STRONG_PCT;
    var total = d.count.done + d.count.missed;
    return total > 0 && (d.count.done / total) * 100 >= STRONG_PCT;
  }

  function holdProgress(pick, intake) {
    var data = goalData(intake);
    var clientZero = data.filter(function (d) { return !d.parent && noneCorrect(d); })[0];
    if (!clientZero) return { pick: pick, hint: null };
    var parentGoals = data.filter(function (d) { return d.parent; });
    var caregiversCarry = parentGoals.length > 0 && parentGoals.every(strong);
    var moderate = PROGRESS_OPTIONS[1];
    var ruled = pick === PROGRESS_OPTIONS[2] || (caregiversCarry && pick !== moderate);
    if (!ruled) return { pick: pick, hint: null };
    var zero = clientZero.count.done + "/" + clientZero.count.missed;
    var why = caregiversCarry
      ? "the caregiver goals ran at " + STRONG_PCT + " to 100 percent and a client goal had no trial correct (" + zero + ")"
      : "a client goal had no trial correct (" + zero + ")";
    return { pick: moderate, hint: { section: "progressStatus", code: "other", detail: "Set to Moderate because " + why + ". Check it." } };
  }

  function holdDefaults(out, intake) {
    var hints = [];
    // Technician is present unless the notes say the BT was not there.
    var present = out.individualsPresent;
    if (present.indexOf("Technician") === -1 && !BT_ABSENT.test(intake)) {
      present = INDIVIDUALS.filter(function (v) { return v === "Technician" || present.indexOf(v) !== -1; });
    }
    // A blank Caregiver Response becomes the middle option, and says so.
    var response = out.caregiverResponse;
    if (!response) {
      response = CAREGIVER_RESPONSES[1];
      hints.push({ section: "caregiverResponse", code: "thin_section", detail: "Notes say nothing on caregiver response; set to the middle option. Check it." });
    }
    // "No barriers" never stands beside a barrier the notes name.
    var barrier = response === CAREGIVER_RESPONSES[2] ? generalizationBarrier(intake) : "";
    if (barrier) {
      response = CAREGIVER_RESPONSES[1];
      hints.push({ section: "caregiverResponse", code: "other", detail: "Set to the middle option because " + barrier + ". Check it." });
    }
    var progress = holdProgress(out.progressStatus, intake);
    if (progress.hint) hints.push(progress.hint);
    return { individualsPresent: present, caregiverResponse: response, progressStatus: progress.pick, hints: hints };
  }

  function normalizeOutput(raw, ctx) {
    var o = raw && typeof raw === "object" ? raw : {};
    var out = {};
    Object.keys(GROUP_OPTIONS).forEach(function (key) {
      var opts = GROUP_OPTIONS[key];
      var isSingle = key === "caregiverResponse" || key === "progressStatus";
      if (isSingle) out[key] = opts.indexOf(o[key]) !== -1 ? o[key] : "";
      else out[key] = (Array.isArray(o[key]) ? o[key] : []).filter(function (v) { return opts.indexOf(v) !== -1; });
    });
    ["summary", "followup"].forEach(function (key) { out[key] = typeof o[key] === "string" ? o[key] : ""; });
    // A follow-up line that is a question to the author is a gap, not a task:
    // it moves to hints, where gaps belong, and never reaches the signed note.
    var moved = splitFollowupQuestions(out.followup);
    out.followup = moved.kept;
    var held = ctx && typeof ctx.intake === "string" ? holdDefaults(out, ctx.intake) : null;
    if (held) {
      out.individualsPresent = held.individualsPresent;
      out.caregiverResponse = held.caregiverResponse;
      out.progressStatus = held.progressStatus;
    }
    out.hints = normalizeHints((Array.isArray(o.hints) ? o.hints : []).concat(moved.hints, held ? held.hints : []), HINT_CATALOG, SECTION_IDS);
    // The three revision keys the engine reads back. Kept separate from the
    // note's own fields because they never reach the EHR: an answer is shown
    // in the panel and a routing decision is consumed before render.
    return Object.assign({}, out, normalizeRevision(o, SECTION_IDS));
  }

  window.NOTE_TOOLS.push({
    id: "parent",
    label: "Parent Training",
    title: "Parent Note Tool",
    subtitle: "Input: session notes.\nOutput: the clinical note and suggested EHR checkboxes.",
    assistantIntro: "Enter session notes, then Generate Note.\nThin input gets questions before drafting.\nClick a section, or select a phrase in it, to revise.",
    genLabel: "Generate Note",
    inputs: [
      {
        id: "sessionNotes", type: "textarea", label: "Session Notes", required: true, height: 200,
        hint: "Who was present, support provided (data, modeling, problem-solving, discussion, feedback), caregiver response, progress toward goals, follow-ups.",
        placeholder: "No PHI. Bulletpoints are OK. Examples: - Parent + client present; modeled manding, parent practiced, 70% independent - Reviewed token board setup, parent unsure of steps - Phase change needed on DTT targets - Parent to practice prompting hierarchy at home",
      },
    ],
    groupOptions: GROUP_OPTIONS,
    formSections: FORM_SECTIONS,
    /* The particulars a first draft lost and the check puts back (DEV-3,
       particulars.js). All five kinds; a clock time is one by his D2 b. */
    particularKinds: ["number", "duration", "quote", "promptCode", "time"],
    hintCatalog: HINT_CATALOG,
    responseSchema: RESPONSE_SCHEMA,
    validate: function (values) {
      if (!(values.sessionNotes || "").trim()) return "Session Notes is required.";
      return null;
    },
    /* The system prompt, drafting and triage alike, is composed inside the
       Worker from the prompt store and is not sent from here. buildLabeledPrompt
       is the logged-out Generate Prompt path: the basic prompt above, then this
       tool's labels, then the visitor's scrubbed notes. */
    serverPrompt: true,
    buildUserPrompt: buildUserPrompt,
    buildLabeledPrompt: function (values) {
      return BASIC_PROMPT + LABELED_FORMAT_BLOCK + "\n\n---\n\n" + buildUserPrompt(values);
    },
    normalizeOutput: normalizeOutput,
  });
})();
