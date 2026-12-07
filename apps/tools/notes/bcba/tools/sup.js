/* Supervision note tool config. Two focused inputs (clinical observations vs.
 * staff feedback/fidelity) mapped onto the EHR supervision form's fields,
 * including the Goals Analyzed table. Registered on window.NOTE_TOOLS; the
 * shared engine (../engine.jsx) renders it and runs the conversation loop. */
(function () {
  var menu = window.NoteToolsUtil.menu;
  var normalizeHints = window.NoteToolsUtil.normalizeHints;
  var normalizeRevision = window.NoteToolsUtil.normalizeRevision;
  var hintSchema = window.NoteToolsUtil.hintSchema;
  var revisionKeys = window.NoteToolsUtil.revisionKeys;

  // Canonical session-check options the AI may infer from the notes.
  var SESSION_CHECKS = ["Performance Feedback (PF)", "IOA check", "Reviewed last week's notes", "Follow-up items"];

  // Exact EHR checkbox strings - the model must return one verbatim or "".
  var PROGRESS_LEVELS = [
    "Client is making steady, substantial progress towards meeting goals (see summary below)",
    "Client is making moderate progress towards meeting goals (see summary below)",
    "Client is making minimal progress towards goals and/or is demonstrating barriers (see summary below)",
  ];
  var YES_NO = ["Yes", "No"];

  var GROUP_OPTIONS = {
    sessionChecks: SESSION_CHECKS,
    overallProgress: PROGRESS_LEVELS,
    reviewedNotes: YES_NO,
  };

  // Output render config - mirrors the EHR form top-to-bottom.
  var FORM_SECTIONS = [
    // His layout, 2026-08-04: Goals Analyzed is the wide one and leads, with
    // the two short cards side by side underneath it rather than above.
    // checkAgainstIntake: each goal name is compared with the intake, and one
    // the BCBA never wrote is flagged on its row (goal-names.js, 2026-10-02).
    { kind: "table", heading: "Goals Analyzed", fullWidth: true, key: "goalsAnalyzed", checkAgainstIntake: "goal", columns: [
      { id: "goal", label: "Goal" },
      { id: "progress", label: "Progress" },
      { id: "nextSteps", label: "Next Steps" },
    ] },
    { kind: "checklist", heading: "Session Checks Completed", group: "sessionChecks" },
    { kind: "single", heading: "Overall Client Progress", group: "overallProgress" },
    { kind: "narrative", heading: "Summary of Progress and Findings", key: "progress", minHeight: 130 },
    { kind: "narrative", heading: "Summary of Protocol Modifications Made/Needed", key: "programming", minHeight: 100 },
    { kind: "narrative", heading: "Description of Behavior and Support", key: "behavior", minHeight: 90,
      emptyNote: "(empty, no behaviors of concern documented)" },
    { kind: "narrative", heading: "Feedback Notes", key: "feedback", minHeight: 100 },
    // One yes or no. Full width and on a single band, rather than a tall
    // half-card carrying three lines of explanation for a two-letter answer.
    { kind: "single", heading: "BCBA Reviewed All Session Notes for Last Week", group: "reviewedNotes", fullWidth: true, compact: true },
    { kind: "narrative", heading: "Follow-Up Items", key: "followup", minHeight: 80 },
  ];

  /* FORM_SECTIONS order, exactly. These two held the same nine ids in a
     different order (his 2026-08-04 layout moved Goals Analyzed to lead, and
     this list was not moved with it), which cost nothing while the list stayed
     private. The schema publishes it as an enum now, and "a tool agrees with
     itself about its own sections" is a claim the bench suite makes for every
     tool carrying both. Order has no other effect: normalizeHints matches by
     indexOf and the enum is a set. */
  var SECTION_IDS = ["goalsAnalyzed", "sessionChecks", "overallProgress", "progress", "programming", "behavior", "feedback", "reviewedNotes", "followup"];

  // Canonical hint wording lives HERE, client-side; the model returns only the
  // code (+ optional short detail). Consistent phrasing, nothing fabricated.
  var HINT_CATALOG = {
    no_ioa_result: "IOA mentioned without a result (agreement %)",
    no_fidelity: "No IOA or procedural fidelity check noted",
    no_pf: "No performance feedback or coaching noted",
    no_review: "Nothing noted as reviewed (session notes, data sheets, written materials)",
    no_pending_items: "No pending items or follow-ups noted",
    parent_concerns_unrouted: "Caregiver concerns mentioned without a follow-up",
    disposition_unclear: "Clarify whether this change was made in session or is still pending",
    no_goal_data: "No performance data for this goal (counts, percentages or trial results)",
    thin_behavior: "Behavior noted without topography, intensity or frequency",
    /* Same gap bt had. The shared register rules tell every session tool to
       emit this code for an opinion with no observation and for a feeling with
       nothing attached, and `code` is an enum built from this object, so the
       instruction was unobeyable here. This tool's own prompt also enumerates
       the codes under "code MUST be from this list", so the line there moves
       with this entry: a catalog that accepts a code the prompt forbids is the
       same defect pointing the other way. */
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
      "sessionChecks", "goalsAnalyzed", "overallProgress", "progress",
      "programming", "behavior", "feedback", "reviewedNotes", "followup", "hints",
    ],
    properties: {
      sessionChecks: enumArray(SESSION_CHECKS),
      // One row per goal actually named in the notes. The cap of six lives in
      // the prompt and in normalizeOutput; a schema maxItems would turn a
      // seventh goal into a refusal rather than into a trimmed table.
      goalsAnalyzed: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["goal", "progress", "nextSteps"],
          properties: { goal: str, progress: str, nextSteps: str },
        },
      },
      overallProgress: enumOrBlank(PROGRESS_LEVELS),
      progress: str,
      programming: str,
      // "" when the notes carry no behaviours of concern, which the renderer
      // draws as its empty note rather than as a missing section.
      behavior: str,
      feedback: str,
      reviewedNotes: enumOrBlank(YES_NO),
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
  var BASIC_PROMPT = "You are a BCBA writing a supervision session note. The BCBA is the author; name them \"BCBA\". Use only the facts in the notes below and add no activity, number or event that is not there. Write plain third-person clinical prose. Leave a section empty if the notes say nothing for it.";

  var LABELED_FORMAT_BLOCK = "\n\nOUTPUT FORMAT\nReturn labeled sections in the exact order below. For \"[tick]\" lines, list ONLY the values that apply, comma-separated and verbatim from the allowed list; if none apply write \"None selected.\" For \"[choose one]\" pick exactly one allowed value (or \"None\"). For GOALS ANALYZED write one block per goal: \"Goal: …\" / \"Progress: …\" / \"Next Steps: …\" on separate lines (or \"None identified\"). For each \"[narrative]\" follow the section specification. Do NOT output hints. No JSON, no preamble, no commentary.\n\nSESSION CHECKS COMPLETED [tick]\nGOALS ANALYZED [table]\nOVERALL CLIENT PROGRESS [choose one]\nSUMMARY OF PROGRESS AND FINDINGS [narrative]\nSUMMARY OF PROTOCOL MODIFICATIONS MADE/NEEDED [narrative]\nDESCRIPTION OF BEHAVIOR AND SUPPORT [narrative, omit if no behaviors of concern]\nFEEDBACK NOTES [narrative]\nBCBA REVIEWED ALL SESSION NOTES FOR LAST WEEK [choose one: Yes | No]\nFOLLOW-UP ITEMS [one per line]";

  // The goal picker's choices, as plain names. Anything that is not a non-empty
  // string is dropped, so a hand-edited draft cannot put an object in the prompt.
  function cleanGoalNames(list) {
    return (Array.isArray(list) ? list : []).filter(function (n) { return typeof n === "string" && n.trim() !== ""; });
  }

  function describeRow(row) {
    var counts = row.correct === null ? "no counts" : row.correct + " correct, " + row.incorrect + " incorrect";
    var parts = [row.program, row.target, counts];
    if (row.sequence.length) parts.push("sequence: " + row.sequence.join(" "));
    if (row.mismatch) parts.push("stated percent disagrees with the counts; the counts stand");
    if (row.unexplained.length) parts.push("unexplained codes: " + row.unexplained.join(", "));
    return parts.join(" | ");
  }

  // Goal names the technician chose, then the data rows the notes carry in
  // bracket form, parsed so the model reads the trial sequence as a sequence.
  // Both are reference: a goal row still never restates counts or a percent.
  function goalBlocks(values) {
    var blocks = [];
    var chosen = cleanGoalNames(values.chosenGoals);
    if (chosen.length) {
      blocks.push([
        "CHOSEN GOALS (one Goals Analyzed row each, names exactly as written here, in this order):",
        chosen.map(function (n, i) { return (i + 1) + ". " + n; }).join("\n"),
        "",
      ].join("\n"));
    }
    var rows = window.GoalCandidates ? window.GoalCandidates.parseRows(values.clinicalNotes) : [];
    if (rows.length) {
      blocks.push([
        "PARSED DATA ROWS (for reading the session only; do not restate counts or percents in a goal row):",
        rows.map(describeRow).join("\n"),
        "",
      ].join("\n"));
    }
    return blocks;
  }

  /* ── Only what the BCBA wrote (card sup-note-accuracy, 2026-10-09) ────────
     From Kaleb's Supervision bench run. With "BT ok" as the whole of the staff
     box and "Told BT to fade to gesture on colors next session, no fidelity
     check today" as the answer, the note invented a fidelity reading and a
     coaching point about full physical prompting, and lost the real feedback.
     It made up next steps ("provide advance warning when ending iPad time"),
     dropped "errorless" from "changed to errorless w immediate echoic prompt",
     and called progress "steady, substantial" with tacting stalled for three
     sessions.

     These ride in the user prompt, which the browser sends, rather than in
     the system prompt: that is served from the voice-module prompt store, so a
     change there ships with a voice-module deploy, not with this file. Where
     a rule here and the section specification differ, this block says it
     wins. The parts that can be checked exactly are checked in normalizeOutput
     below. */
  var FIDELITY_RULES = [
    "",
    "ONLY WHAT THE BCBA WROTE. These rules override the section specifications where they differ:",
    "- feedback: only feedback the BCBA wrote or gave as an answer. Never describe how the technician performed, what was coached, or a fidelity or IOA finding the notes do not state. When the notes give one line of feedback, such as \"Told BT to fade to gesture on colors next session\", write that feedback and stop. A check the notes say was not done (\"no fidelity check today\") was not done: say so if the notes do, and never imply a result.",
    "- nextSteps and followup: only from what the BCBA wrote. When the notes give no next step for a goal, leave that row's nextSteps as \"\" for the BCBA to fill. When the notes give no follow-up item, leave followup as \"\". Never write a next step, an assessment to run, or a strategy to try that the notes do not name. This overrides the rule that every goal row carries a nextSteps sentence.",
    "- A named procedure stays named. Errorless, most-to-least, least-to-most, time delay, BST, DTT, NET, FCT, task analysis, chaining, shaping, DRA and DRO keep their names. \"Changed to errorless w immediate echoic prompt\" is written as a change to errorless teaching with an immediate echoic prompt, never as a prompt change alone.",
    "- Name a prompt level only when the notes name that level. Never supply full physical, partial physical, gestural or any other level the BCBA did not write.",
    "- overallProgress: when any program has stalled (the notes say stalled, flat, plateaued, no progress or not progressing) or a new behavior of concern appears, choose no higher than the moderate option.",
  ];

  function buildUserPrompt(values) {
    var btPresent = values.btPresent;
    return [
      "BT/RBT present during session: " + (btPresent ? "Yes" : "No"),
      "",
      "CLINICAL OBSERVATIONS, client skill progress, goal data, behavior observations, protocol changes made or still needed, probe/baseline/generalization findings (primary source, expand faithfully, never fabricate):",
      (values.clinicalNotes || "").trim() || "(none provided)",
      "",
      "STAFF FEEDBACK, TRAINING & FIDELITY, feedback given to staff, skills trained or modeled, anything reviewed, IOA/procedural fidelity checks and results:",
      (values.staffNotes || "").trim() || "(none provided)",
      "",
    ].concat(goalBlocks(values), [
      "ALLOWED VALUES (return only verbatim strings from these lists):",
      "- sessionChecks: " + menu(SESSION_CHECKS),
      "- overallProgress: " + menu(PROGRESS_LEVELS),
      "- reviewedNotes: " + menu(YES_NO),
      "",
      "SOURCE MAPPING",
      "- goalsAnalyzed, overallProgress, progress, programming, behavior ← CLINICAL OBSERVATIONS",
      "- feedback, reviewedNotes ← STAFF FEEDBACK, TRAINING & FIDELITY",
      "- followup ← both (pending protocol changes + explicit follow-up items)",
      "",
      "Feedback section framing: " + (btPresent
        ? "Feedback provided to direct service staff (BT/RBT) regarding implementation, skill acquisition targets, or behavior intervention."
        : "No technician was present. Describe Behavior Analyst-only activities: what was run, evaluated, modeled, or explained. Begin with: 'No technician was present; the BCBA performed…'. Staff-related hint codes do not apply."),
    ], FIDELITY_RULES).join("\n");
  }

  // A row is a reduction target by its NAME, never by its progress text: a skill
  // row that says "reduced prompting" is still a skill. The name is either one
  // the goal picker marked as a reduction target (ctx.reductionGoals), or it
  // carries a reduction frame itself ("Aggression (behavior of concern)").
  var REDUCTION_NAME = /\breduc(?:e|ed|tion|ing)\b|\bbehaviou?rs? of concern\b|\bmaladaptive\b|\bchallenging behaviou?r\b|\binterfering behaviou?r\b|\bbehaviou?r goal\b/i;
  var GOAL_ROW_MAX = 6;

  function goalKey(n) {
    return String(n || "").toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim().replace(/\s+goal$/, "").trim();
  }

  // Six rows in all. Reduction-target rows have first claim on the six, then
  // skill rows in the order given; both keep their order in the table.
  function capGoalRows(rows, ctx) {
    var known = ((ctx && Array.isArray(ctx.reductionGoals)) ? ctx.reductionGoals : []).map(goalKey).filter(Boolean);
    var isReduction = function (r) {
      return REDUCTION_NAME.test(r.goal) || (goalKey(r.goal) !== "" && known.indexOf(goalKey(r.goal)) !== -1);
    };
    var reduction = rows.filter(isReduction).slice(0, GOAL_ROW_MAX);
    var skills = rows.filter(function (r) { return !isReduction(r); }).slice(0, GOAL_ROW_MAX - reduction.length);
    return rows.filter(function (r) { return reduction.indexOf(r) !== -1 || skills.indexOf(r) !== -1; });
  }

  function normalizeOutput(raw, ctx) {
    var o = raw && typeof raw === "object" ? raw : {};
    var out = {};
    out.sessionChecks = (Array.isArray(o.sessionChecks) ? o.sessionChecks : []).filter(function (v) { return SESSION_CHECKS.indexOf(v) !== -1; });
    out.goalsAnalyzed = (Array.isArray(o.goalsAnalyzed) ? o.goalsAnalyzed : [])
      .map(function (r) {
        r = r && typeof r === "object" ? r : {};
        return {
          goal: typeof r.goal === "string" ? r.goal : "",
          progress: typeof r.progress === "string" ? r.progress : "",
          nextSteps: typeof r.nextSteps === "string" ? r.nextSteps : "",
        };
      })
      .filter(function (r) { return (r.goal + r.progress + r.nextSteps).trim() !== ""; });
    out.goalsAnalyzed = capGoalRows(out.goalsAnalyzed, ctx);
    out.overallProgress = PROGRESS_LEVELS.indexOf(o.overallProgress) !== -1 ? o.overallProgress : "";
    out.reviewedNotes = YES_NO.indexOf(o.reviewedNotes) !== -1 ? o.reviewedNotes : "";
    ["progress", "programming", "behavior", "feedback", "followup"].forEach(function (k) {
      out[k] = typeof o[k] === "string" ? o[k] : "";
    });
    /* The draft read against the BCBA's own notes (sup-checks.js): hints for
       a substantial progress pick beside a stall or a new behavior, a dropped
       procedure name, and an invented prompt level. It never changes a pick or
       the prose. Only on a real draft, which carries the intake. Fails open
       when the file did not load, and says so in the console, because a
       silent skip looks exactly like a clean note. */
    var isDraft = !!(ctx && typeof ctx.intake === "string");
    if (isDraft && !window.SupChecks && typeof console !== "undefined") {
      console.warn("SupChecks did not load; this Supervision draft was not checked against the notes.");
    }
    var checked = isDraft && window.SupChecks ? window.SupChecks.apply(out, ctx.intake) : { output: out, hints: [] };
    out = checked.output;
    out.hints = normalizeHints((Array.isArray(o.hints) ? o.hints : []).concat(checked.hints), HINT_CATALOG, SECTION_IDS);
    // The three revision keys the engine reads back. Kept separate from the
    // note's own fields because they never reach the EHR: an answer is shown
    // in the panel and a routing decision is consumed before render.
    return Object.assign({}, out, normalizeRevision(o, SECTION_IDS));
  }

  window.NOTE_TOOLS.push({
    id: "sup",
    label: "Supervision",
    title: "Supervision Note Tool",
    subtitle: "Inputs: clinical observations and staff feedback.\nOutput: the EHR supervision form fields.\nRevisions available after the first draft.",
    assistantIntro: "Enter clinical observations and staff feedback, then Generate Note.\nThin input gets questions before drafting.\nClick a section, or select a phrase in it, to revise.",
    genLabel: "Generate Note",
    // The widest output of any tool here: up to 6 goal rows of three prose fields
    // each, five narratives, follow-ups, and hints - and every revision turn
    // re-emits the whole object, so the cap has to cover a full note, not a diff.
    // 4500 sat close enough to a dense session's output that a long note could be
    // truncated mid-JSON, which surfaced to the clinician as a parse error.
    // Well under both the non-streaming ceiling (~16k) and the model's own (64k
    // for Haiku 4.5); the real bound is GEN_TIMEOUT_MS in notes-gate.js, raised
    // alongside this - a cap the request can't reach before the client aborts
    // just trades a truncated note for a timed-out one.
    maxTokens: 8000,
    inputs: [
      {
        id: "btPresent", type: "toggle", label: "BT / RBT Present?",
        options: [
          { value: true, label: "Yes" },
          { value: false, label: "No, Behavior Analyst only" },
        ],
      },
      {
        id: "clinicalNotes", type: "textarea", label: "Session Notes / Clinical Observations", required: true, height: 190,
        hint: "Client skill progress and goal data, behavior observations, protocol changes made or still needed, probe/baseline/generalization findings.\nEach named goal becomes a row in Goals Analyzed.",
        placeholder: "No PHI.\nBullets OK. Examples:\n- 3-step motor imitation: initiating before full SD most of observation, minimal progress, placed on hold, teaching wait-before-responding first\n- FCT \"my turn\" with peers: independent 2 of 4 opportunities, up from 0-1\n- Reviewed data trends; expressive/receptive goals variable since last protocol mod\n- Elopement x2, blocked, no escalation\n- Updated PECS lesson plan to contrive more opportunities (done today)",
      },
      {
        id: "staffNotes", type: "textarea", label: "Staff Feedback, Training & Fidelity", height: 150,
        hint: "Feedback given to staff, skills trained or modeled, anything reviewed (last week's notes, data sheets, written materials), IOA or procedural fidelity checks and their results, caregiver concerns raised.",
        placeholder: "No PHI.\nExamples:\n- Observed RBT run teaching strategies; gave feedback on assent-withdrawal signs\n- BST on the new prompting procedure after the change\n- Ran IOA on tact data - 92% agreement\n- Reviewed last week's session notes\n- Parent asked about morning routine, follow up Thursday",
      },
    ],
    groupOptions: GROUP_OPTIONS,
    formSections: FORM_SECTIONS,
    /* The particulars a first draft lost and the check puts back (DEV-3,
       particulars.js). All five kinds; a clock time is one by his D2 b. */
    particularKinds: ["number", "duration", "quote", "promptCode", "time"],
    // The narrative sections the repeat check compares, in note order.
    repeatSections: ["progress", "programming", "behavior", "feedback"],
    hintCatalog: HINT_CATALOG,
    responseSchema: RESPONSE_SCHEMA,
    validate: function (values) {
      if (!(values.clinicalNotes || "").trim()) return "Session Notes / Clinical Observations is required.";
      if (values.btPresent === null || values.btPresent === undefined) return "BT / RBT Present is required.";
      return null;
    },
    // Old single-textarea drafts carry over into the clinical notes box. Every
    // draft leaves with a chosenGoals list, the picker's choices, empty when the
    // technician has not picked.
    migrateDraft: function (saved) {
      if (!saved) return saved;
      var base = saved.notes && !saved.clinicalNotes
        ? { btPresent: saved.btPresent, clinicalNotes: saved.notes, staffNotes: saved.staffNotes || "" }
        : saved;
      return Object.assign({}, base, { chosenGoals: cleanGoalNames(saved.chosenGoals) });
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
