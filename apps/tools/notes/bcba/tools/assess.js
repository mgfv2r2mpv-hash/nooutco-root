/* Assessment note tool config - ported from /notes/assess/ with prompts intact,
 * plus the shared engine's revision loop and a starter (generic) hint catalog. */
(function () {
  var menu = window.NoteToolsUtil.menu;
  var normalizeHints = window.NoteToolsUtil.normalizeHints;
  var normalizeRevision = window.NoteToolsUtil.normalizeRevision;
  var hintSchema = window.NoteToolsUtil.hintSchema;
  var revisionKeys = window.NoteToolsUtil.revisionKeys;

  // Canonical option lists - both the menu the AI may choose from and the
  // strings the output checklist renders. They match the EHR form.
  var ACTIVITIES = [
    "Administration of assessment tool",
    "Caregiver/Guardian interview",
    "Functional Behavior Assessment",
    "Functional Analysis",
    "Client Observation",
    "Review results with parent",
  ];

  var REPORTING = [
    "Medical Record Review",
    "Analysis of past data",
    "Assessment Scoring / Interpretation of results",
    "Treatment plan / goal development",
    "Report Review and Edits",
  ];

  var GROUP_OPTIONS = { activities: ACTIVITIES, reporting: REPORTING };

  var FORM_SECTIONS = [
    { kind: "checklist", heading: "Activities Performed", group: "activities" },
    { kind: "checklist", heading: "Assessment Reporting Tasks", group: "reporting" },
    { kind: "narrative", heading: "Brief Summary of Activities Completed", key: "narrative", minHeight: 130 },
    /* The form's SECOND required rich-text field, taken from his screenshot of
       the live EHR on 2026-08-31. It is a separate field holding separate
       content: the summary above says what the Behavior Analyst did, and this
       one says what the assessment found. Until now the tool drafted one of the
       two and the BCBA wrote the other by hand.

       It is a new SECTION_ID rather than more sentences inside `narrative`, and
       that is what makes the engine treat it as its own field: it becomes
       revisable on its own, the empty-section gate counts it, and the expert
       reads it. All three derive from the schema's section enum rather than
       from anything written per tool, so the id is the whole integration. */
    { kind: "narrative", heading: "Results of Assessment", key: "results", minHeight: 170 },
  ];

  var SECTION_IDS = ["activities", "reporting", "narrative", "results"];

  var HINT_CATALOG = {
    thin_section: "Thin relative to the form's expectations",
    ambiguous_item: "Clarify",
    /* Both of these belong to the results field, and both are a failure a
       one-narrative tool could not have had: the intake says what was run and
       never what it showed. That leaves a REQUIRED field on the form with
       nothing to put in it, which is a different thing from a thin section and
       needs its own code to be worth acting on. */
    no_results: "Findings missing; Results of Assessment is empty",
    unscored_instrument: "An instrument is named with no score, level or result given for it",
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
  var revision = revisionKeys(SECTION_IDS);

  var RESPONSE_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: [
      "activities", "reporting", "narrative", "results", "hints",
    ],
    properties: {
      activities: enumArray(ACTIVITIES),
      reporting: enumArray(REPORTING),
      narrative: str,
      // Required rather than optional, because the EHR field is required. A
      // draft that came back without it would leave the BCBA staring at a blank
      // box the form will not let them submit, which is the exact hand-work
      // this field was added to remove.
      results: str,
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
  var BASIC_PROMPT = "You are a BCBA writing an assessment session note. The BCBA is the author; name them \"BCBA\". Use only the facts in the notes below and add no result, number or event that is not there. Write plain third-person clinical prose. Leave a section empty if the notes say nothing for it.";

  var LABELED_FORMAT_BLOCK = "\n\nOUTPUT FORMAT\nReturn labeled sections in the exact order below. For each \"[tick]\" line, list ONLY the options that apply, comma-separated and verbatim from that section's allowed list; if none apply write \"None selected.\" For each \"[narrative]\" line write that field's prose. No JSON, no preamble, no commentary.\n\nACTIVITIES PERFORMED [tick]\nASSESSMENT REPORTING TASKS [tick]\nBRIEF SUMMARY OF ACTIVITIES COMPLETED [narrative]\nRESULTS OF ASSESSMENT [narrative]";

  /* ── Nothing added to what the notes say (card assess-note-accuracy) ────
     From Kaleb's Assessment bench run, 2026-10-10. His 7 FBA hits became 9
     when the note added a group with "unclear antecedents" after its own
     question went unanswered; "parents signed off on goals" became "signed
     authorization"; "will add a parent training goal" became "was added"; his
     neuropsych eval became an "assessment report"; his 4 goals were regrouped
     into 5; "mand at 6 items w full echoic" lost "w full echoic"; a teacher
     interview was ticked as a caregiver interview; and dad, who joined only
     for the bath-time part, was credited with mom's answers.

     These ride in the user prompt, which the browser sends, rather than in
     the system prompt: that is served from the voice-module prompt store, so a
     change there ships with a voice-module deploy, not with this file. The
     parts that can be checked in code are checked in assess-checks.js and
     assess-counts.js, as hints only. */
  var ACCURACY_RULES = [
    "NOTHING ADDED TO WHAT THE NOTES SAY. These rules override the instructions above where they differ:",
    "- Never add a count, a group or a category the notes do not give. The counts in the note add up to the counts in the notes: \"7 episodes, 5 after teacher said clean up, 2 at recess\" is 5 plus 2, and the note says nothing more about the 7. A question you asked that got no answer leaves that fact out of the note. It never becomes \"unclear\", \"unknown\" or \"the remaining episodes\".",
    "- A document keeps the name the BCBA gave it. \"Parents signed off on goals\" is not \"signed authorization\" or \"signed consent\". \"Neuropsych eval from may\" is the neuropsychological evaluation from May, never an \"assessment report\". Name every document the notes name, and never name a document (authorization, consent, plan, report, evaluation) the notes do not.",
    "- Planned stays planned. An action the notes give as still to come (\"will add\", \"plan to\", \"need to\", \"next visit\") is written as still to come: \"BCBA will add a parent training goal for the bedtime routine\", never \"was added\" or \"has been added\".",
    "- A count of goals matches the BCBA's count and grouping. \"4 new goals: 2 communication, 1 social, 1 behavior reduction\" is four goals in those groups. An answer that names the goals fills in those four; it never makes a fifth or moves a goal to another group.",
    "- A detail you are unsure of stays as the BCBA wrote it. \"Mand at 6 items w full echoic\" keeps \"with a full echoic prompt\". You may ask what it means, but never drop it.",
    "- Credit a statement only to the person who made it. Where dad joined only for the bath-time part of mom's interview, dad is credited with the bath-time statement and nothing else, and what mom said is credited to mom.",
    "- \"Caregiver/Guardian interview\" only when a parent, caregiver or guardian was interviewed. An interview with a teacher or other staff is not a caregiver interview.",
  ].join("\n");

  function buildUserPrompt(values) {
    return [
      "Summary notes of activities (primary source, use as the basis of the narrative and the checkbox inference):",
      (values.summaryNotes || "").trim() || "(none provided)",
      "",
      "ALLOWED CHECKBOX OPTIONS (return only verbatim values from these lists):",
      "- activities: " + menu(ACTIVITIES),
      "- reporting: " + menu(REPORTING),
      "",
      ACCURACY_RULES,
    ].join("\n");
  }

  /* The draft read against the BCBA's notes (assess-checks.js,
     assess-counts.js). Hints only: no pick and no sentence is changed. Fails
     open, so a page where the check files did not load drafts as before, and
     says so in the console. */
  function checkHints(out, intake) {
    if (!window.AssessChecks) {
      if (typeof console !== "undefined") {
        console.warn("AssessChecks did not load; this Assessment draft was not checked against the notes.");
      }
      return [];
    }
    return window.AssessChecks.apply(out, intake).hints;
  }

  /* REVIEW RESULTS WITH PARENT, HELD BY CODE. Kaleb's Assessment note,
     2026-10-04: a records-and-data session with no caregiver in it came back
     with this ticked. Notes that name no parent or caregiver anywhere cannot
     carry it. Only on a real draft, where the engine passes the intake. */
  var CAREGIVER_WORD = /\b(?:parents?|caregivers?|guardians?|mom|dad|mother|father|grand(?:ma|pa|mother|father|parents?)|family|families)\b/i;
  var PARENT_REVIEW = "Review results with parent";

  /* THE no_results LABEL SAYS THE FIELD IS EMPTY, so it is only shown when it
     is. Kaleb's Assessment bench run, 2026-10-09: "Findings missing; Results of
     Assessment is empty" sat under a Results of Assessment that had text, in
     both the FBA case and the report-writing case. The model uses the code for
     one missing finding as well as for an empty field, and its detail names
     which ("no current rate for manding"). So the hint keys on the field
     itself: an empty field keeps the label, and a field with text gets the
     model's own detail as a plain note saying what is missing. */
  function resultsHintsTrue(hints, results) {
    if (!String(results || "").trim()) return hints;
    return hints.map(function (h) {
      if (!h || h.code !== "no_results") return h;
      var detail = typeof h.detail === "string" ? h.detail.trim() : "";
      return Object.assign({}, h, {
        code: "other",
        detail: detail ? "A finding is missing from Results of Assessment: " + detail : "Results of Assessment may be missing a finding.",
      });
    });
  }

  function normalizeOutput(raw, ctx) {
    var o = raw && typeof raw === "object" ? raw : {};
    var picked = (Array.isArray(o.activities) ? o.activities : []).filter(function (v) { return ACTIVITIES.indexOf(v) !== -1; });
    var held = [];
    if (ctx && typeof ctx.intake === "string" && picked.indexOf(PARENT_REVIEW) !== -1 && !CAREGIVER_WORD.test(ctx.intake)) {
      picked = picked.filter(function (v) { return v !== PARENT_REVIEW; });
      held.push({ section: "activities", code: "other", detail: "Unticked Review results with parent: the notes name no parent or caregiver." });
    }
    var results = typeof o.results === "string" ? o.results : "";
    var fields = {
      activities: picked,
      reporting: (Array.isArray(o.reporting) ? o.reporting : []).filter(function (v) { return REPORTING.indexOf(v) !== -1; }),
      narrative: typeof o.narrative === "string" ? o.narrative : "",
      results: results,
    };
    // Only a real draft carries the intake it was written from.
    var checked = ctx && typeof ctx.intake === "string" ? checkHints(fields, ctx.intake) : [];
    var out = Object.assign({}, fields, {
      hints: normalizeHints(resultsHintsTrue((Array.isArray(o.hints) ? o.hints : []).concat(held), results).concat(checked), HINT_CATALOG, SECTION_IDS),
    });
    // The three revision keys the engine reads back. Kept separate from the
    // note's own fields because they never reach the EHR: an answer is shown
    // in the panel and a routing decision is consumed before render.
    return Object.assign({}, out, normalizeRevision(o, SECTION_IDS));
  }

  window.NOTE_TOOLS.push({
    id: "assess",
    label: "Assessment",
    title: "Assessment Note Tool",
    subtitle: "Input: what was done and what it showed.\nOutput: both form narratives and suggested EHR checkboxes.",
    assistantIntro: "Enter what was done in the assessment, then Generate Note.\nThin input gets questions before drafting.\nClick a section, or select a phrase in it, to revise.",
    genLabel: "Generate Note",
    inputs: [
      {
        id: "summaryNotes", type: "textarea", label: "Summary Notes of Activities", required: true, height: 200,
        hint: "Activities: assessment tools, interviews, observations and analyses run; reporting tasks (record review, scoring, treatment-plan work).\nFindings: scores in the instrument's own units, strengths and deficits by domain, target behavior topography and the effect of each condition.\nName instruments (e.g. VB-MAPP, Vineland-3).\nActivities feed \"Brief Summary of Activities Completed\"; findings feed \"Results of Assessment\".",
        placeholder: "No PHI. Bulletpoints are OK. Examples: - VB-MAPP milestones administered, levels 1-2 complete - Scored Level 1 overall, 23.5 milestone points - Strong manding + visual matching; imitation generalized in play but not on vocal instruction - Caregiver interview re: increase in tantrums over past 2 weeks - FBA: wordless pitched vocalizations when a preferred item is visible but out of reach - Crying stopped in the tangible condition; kept going in the attention-only condition - No aggression or tears alongside the crying - Scored protocol; began treatment-plan goal development - Need to schedule follow-up for preference assessment",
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
      if (!(values.summaryNotes || "").trim()) return "Summary Notes of Activities is required.";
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
