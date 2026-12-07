/* SAP Goals & Planning tool config.
 *
 * WHAT CHANGED ON 2026-09-07, and why the file looks different.
 *
 * This tool used to return four nested objects and render four cards. The
 * Exercise card alone hid eight company-required blocks behind one key, and
 * formatExercise dropped the label of any block the model left empty - so a
 * plan that lost Purpose and Prompt Hierarchy came back looking like a plan
 * with a shorter Exercise section, and nothing in the shape gate could tell
 * the difference. The gate checks that four keys are PRESENT; twelve of the
 * thirteen required blocks were never keys at all.
 *
 * All thirteen are keys now. Each one is its own card, its own click target,
 * its own diff, and its own line in the shape gate. Copy still hands back the
 * four fields the EHR actually has, with the eight labels typed inside the
 * Exercise block exactly as they read today - see COPY_GROUPS.
 *
 * The second change is stance. The old prompt forbade the tool an opinion, and
 * the old triage asked a clinician to supply mechanics it was not allowed to
 * propose. A SAP is a DESIGN document: the BCBA is designing an intervention,
 * not reporting a session that already happened, so there is no observation to
 * be faithful to and nothing is gained by refusing to draft a hierarchy. The
 * tool now designs the plan and says what it chose, and triage asks only about
 * the learner - the things no amount of ABA knowledge can supply.
 */
(function () {
  var U = window.NoteToolsUtil;
  var normalizeHints = U.normalizeHints;
  var normalizeRevision = U.normalizeRevision;
  var hintSchema = U.hintSchema;

  var SMART_TOOLTIP = "SMART goals are: Specific (clearly defines the target behavior and context, what, where, with whom), Measurable (includes quantifiable criteria, e.g. \"4 out of 5 opportunities\" or \"80% accuracy\"), Achievable (realistic within the authorization period given the client's current baseline), Relevant (tied to the client's diagnosis, functional independence, and medical necessity, not academics), and Time-bound (specifies a timeframe, e.g. \"within 1 authorization period\" or \"across 3 consecutive sessions\").";

  /* THIRTEEN, and the order is the order they are read in.
   *
   * These are flat top-level string keys now, not three nested objects. The
   * engine derives expectKeys from formSections, so flattening is what finally
   * puts every company-required block under the shape gate. */
  var SECTION_IDS = [
    "refinedGoal",
    "purpose",
    "teachingStrategy",
    "lessonSetUp",
    "sd",
    "correctResponse",
    "incorrectResponse",
    "masteryCriteria",
    "promptHierarchy",
    "generalizationCriteria",
    "maintenanceCriteria",
    "errorCorrectionInitial",
    "errorCorrectionMaintenance",
  ];
  // Bound after SECTION_IDS, which it reads: `var` hoists the declaration but
  // not the value, so binding this above would seal the enum as undefined.
  var revision = U.revisionKeys(SECTION_IDS);

  // Used only when the model omits reentryRule. Single-sourced so the JSON path
  // and the copy-paste path cannot drift apart.
  var REENTRY_FALLBACK = "After 2 consecutive maintenance probes below Maintenance Criteria, contact BCBA so a skill can re-enter teaching.";

  /* The re-entry rule is a model field and NOT a fourteenth card. It is one
     sentence, it belongs under the maintenance steps, and it renders exactly
     where it renders today: as the trailing "Note:" line of the Error
     Correction - Maintenance block. NOTE_PREFIX is how both the draft path and
     the revision path find it, so the two cannot drift. */
  var NOTE_PREFIX = "Note: ";

  var HINT_CATALOG = {
    thin_section: "Thin relative to what technicians need to implement",
    ambiguous_item: "Clarify",
    other: "",
  };

  /* THE FOUR FIELDS THE EHR ACTUALLY HAS.
   *
   * The thirteen-way split is for editing. The company form has four boxes,
   * and the eight Exercise labels are typed into the second box as text. So
   * Copy reassembles them here, and the output is byte-identical to what this
   * tool produced before the split - which is the whole point of splitting for
   * editing rather than splitting the form.
   *
   * A block with no content drops out with its label, which is what the old
   * formatExercise did. The difference is that an empty block is now a visible
   * empty card and a missing key the gate rejects, so it can no longer vanish
   * quietly on its way to the clipboard. */
  var COPY_GROUPS = [
    { heading: "Treatment Goal (Refined)", parts: [{ id: "refinedGoal", label: "" }] },
    {
      heading: "Exercise",
      parts: [
        { id: "purpose", label: "Purpose" },
        { id: "teachingStrategy", label: "Teaching Strategy" },
        { id: "lessonSetUp", label: "Lesson Set Up" },
        { id: "sd", label: "SD (Demand / Discriminative Stimulus)" },
        { id: "correctResponse", label: "Correct Response" },
        { id: "incorrectResponse", label: "Incorrect Response" },
        { id: "masteryCriteria", label: "Mastery Criteria" },
        { id: "promptHierarchy", label: "Prompt Hierarchy" },
      ],
    },
    {
      heading: "Generalization",
      parts: [
        { id: "generalizationCriteria", label: "Generalization Criteria" },
        { id: "maintenanceCriteria", label: "Maintenance Criteria" },
      ],
    },
    {
      heading: "Error Correction",
      parts: [
        { id: "errorCorrectionInitial", label: "During Initial Teaching" },
        { id: "errorCorrectionMaintenance", label: "During Maintenance" },
      ],
    },
  ];

  var str = { type: "string" };

  /* WHAT THE TOOL CHOSE, AND WHAT YOU WOULD MOVE TO CHANGE IT.
   *
   * The tool is allowed to design now, which makes "where did this come from?"
   * a question the clinician is entitled to ask about every block on the page.
   * One line per designed block answers it: the choice, and the single lever
   * that would change it. `proposed` separates the tool's own ABA judgement
   * from a block that only rephrases what the clinician wrote, because the
   * first deserves a mark on the card and the second does not.
   *
   * Every proposal is ACCEPTED BY DEFAULT. That is his ruling and it is the
   * generous reading: the plan is complete the moment it is drafted, and a
   * proposal is dropped with one click rather than taken with one. */
  var DESIGN_SCHEMA = {
    type: "array",
    items: {
      type: "object",
      additionalProperties: false,
      required: ["section", "choice", "lever", "proposed"],
      properties: {
        section: { type: "string", enum: SECTION_IDS },
        choice: {
          type: "string",
          description: "What you chose for this block, in one clause a BCBA reads at a glance. " +
            "Name the procedure, not the reasoning. Under 15 words.",
        },
        lever: {
          type: "string",
          description: "The ONE thing about this learner that would change the choice above. " +
            "Written so the clinician can tell at a glance whether it applies to their client. " +
            "Under 15 words.",
        },
        proposed: {
          type: "boolean",
          description: "true when this block is your own clinical design. false when it only " +
            "restates a mechanic the clinician already specified. Be honest: a block marked " +
            "false that they never wrote is the one failure this field exists to prevent.",
        },
      },
    },
  };

  /* WHERE THE PLAN DISAGREES WITH ITSELF.
   *
   * Not an arithmetic check. The commonest real inconsistency in a program plan
   * is a procedure NAMED one thing and DESCRIBED as another - "NET" over a
   * description of discrete trials at a table, "Most-to-Least" over a trial
   * that starts independent. A technician runs the description and a supervisor
   * reads the label, so the two disagreeing is a plan that gets implemented
   * differently from the plan that was approved.
   *
   * A conflict is REPORTED, never resolved. The readings are named accurately
   * and the clinician picks, because "Most-to-Least written by mistake" and "a
   * prompt delay described correctly" are different procedures and only the
   * person who wrote it knows which one they meant. */
  var CONFLICT_SCHEMA = {
    type: "array",
    items: {
      type: "object",
      additionalProperties: false,
      required: ["sections", "kind", "question", "readings"],
      properties: {
        sections: {
          type: "array",
          items: { type: "string", enum: SECTION_IDS },
          description: "Every section this disagreement spans. Usually two.",
        },
        kind: {
          type: "string",
          enum: ["label_vs_description", "description_vs_description", "undefined_level", "figures"],
          description: '"label_vs_description" when a named procedure and its description are ' +
            'different procedures. "description_vs_description" when two blocks describe ' +
            'incompatible arrangements. "undefined_level" when a prompt level or term is used ' +
            'that the plan never defines. "figures" when two numbers disagree.',
        },
        question: {
          type: "string",
          description: "Quote both sides back and ask which holds. Never assert that one is " +
            "wrong. Under 45 words.",
        },
        readings: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "consequence"],
            properties: {
              name: { type: "string", description: "The procedure's real name, as a BCBA would say it." },
              consequence: { type: "string", description: "What a technician would actually do under this reading. One clause." },
            },
          },
          description: "Two or three genuinely different procedures that fit what they wrote. " +
            "Include the deliberate hybrid or the third procedure where one is live - a check " +
            "that cannot say \"you are running a mixed format\" is a check that argues with a " +
            "correct plan.",
        },
      },
    },
  };

  /* THE DRAFT SCHEMA. Thirteen flat sections, all required, plus reentryRule.
   *
   * The API constrains output to a subset of JSON Schema - no recursion, no
   * numeric bounds, no string lengths - and every object must seal itself with
   * additionalProperties:false. Every section is listed in `required`: an
   * optional key is one the model may omit, which is the blank-section hole the
   * shape gate exists to catch, and having only four keys is what let eight
   * required blocks sit outside that guarantee for as long as they did. */
  var RESPONSE_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: SECTION_IDS.concat(["reentryRule", "hints", "design", "conflicts"]),
    properties: {
      refinedGoal: str,
      purpose: str,
      teachingStrategy: str,
      lessonSetUp: str,
      sd: str,
      correctResponse: str,
      incorrectResponse: str,
      masteryCriteria: str,
      promptHierarchy: str,
      generalizationCriteria: str,
      maintenanceCriteria: str,
      errorCorrectionInitial: str,
      errorCorrectionMaintenance: str,
      reentryRule: {
        type: "string",
        description: "One line: how many consecutive maintenance probes below criteria trigger " +
          "BCBA contact and re-entry to teaching. This MUST agree with the probe schedule in " +
          "maintenanceCriteria. It is appended to Error Correction - Maintenance as a Note line.",
      },
      hints: hintSchema(HINT_CATALOG, SECTION_IDS),
      design: DESIGN_SCHEMA,
      conflicts: CONFLICT_SCHEMA,
      bcbaQuestion: revision.bcbaQuestion,
      answer: revision.answer,
      crossSection: revision.crossSection,
    },
  };

  /* THE REVISION SCHEMA, and the reason the plan stopped shrinking.
   *
   * A revision used to ask for the COMPLETE updated object with all keys, every
   * unaffected section copied verbatim. That is roughly 2,500 tokens of prose
   * the model has to re-type to change one sentence, and models do not re-type
   * 2,500 tokens - they paraphrase. Every paraphrase came back as a real diff
   * against the previous text, so the clinician was shown entire sections
   * struck through in red for a change they did not ask for, on every turn.
   *
   * Now it names only what it is changing. A section it does not name is
   * untouched BY CONSTRUCTION rather than by the model's diligence, so a
   * section can no longer shrink by accident - only by being named.
   *
   * `dependents` is the other half. An edits-only contract introduces staleness
   * the whole-note contract did not have: change the mastery figure and the
   * goal's own ratio still says the old one. So the model reports the blocks
   * its own edit made stale in the SAME reply, which costs no extra call, and
   * those are applied and marked as the tool's doing. */
  function editList(what) {
    return {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["section", "content", "why"],
        properties: {
          section: { type: "string", enum: SECTION_IDS },
          content: { type: "string", description: "The COMPLETE new text of this block. Not a diff, not a fragment." },
          why: { type: "string", description: "One short clause the clinician reads, naming what sent the change here." },
        },
      },
      description: what,
    };
  }

  var REVISION_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["edits", "dependents", "conflicts", "hints", "design"],
    properties: {
      edits: editList(
        "Every block you are changing, and NOTHING else. A block you do not list " +
        "is left exactly as it stands, so there is no reason to list one you are not changing."
      ),
      dependents: editList(
        "Blocks the clinician did not ask you to touch, that YOUR edit above just made " +
        "stale or contradictory. You changed the number, so you know which blocks quote it. " +
        "Fix them here and they are applied with a mark saying you did it. Empty is the " +
        "normal case."
      ),
      conflicts: CONFLICT_SCHEMA,
      hints: hintSchema(HINT_CATALOG, SECTION_IDS),
      design: DESIGN_SCHEMA,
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
  var BASIC_PROMPT = "You are a BCBA writing a Skill Acquisition Program for behavior technicians. Design the teaching procedure from standard ABA practices, and state no fact about the learner that is not given below. Write in plain operational language.";

  /* ── What the BCBA set stands (card sap-note-accuracy, 2026-10-09) ───────
     From Kaleb's SAP bench run. The bench passed 3 of 3 and the drafts still
     had real errors: "use most-to-least for 'help', he gets frustrated with
     errors" came back as least-to-most on both buttons with the reason turned
     around; a 2-step instruction was taught as two 1-step instructions; the
     waiting plan started above the baseline it said it started below; the
     refined goal gained "by the end of 1 authorization period"; the tablet
     reinforcer was lost; a hierarchy said five levels and listed four; and
     readiness waited for a grab, the behavior the program replaces.

     These ride in the user prompt, which the browser sends, rather than in
     the system prompt: that is served from the voice-module prompt store
     (draftKind sap_design), so a change there ships with a voice-module
     deploy, not with this file. Where a rule here and the standing defaults or the
     section templates differ, this block says it wins. The parts that can be
     checked exactly are checked in sap-checks.js and sap-numbers.js. */
  var ACCURACY_RULES = [
    "WHAT THE BCBA SET STANDS. These rules override the standing defaults and the section templates where they differ:",
    "- A teaching method, mastery criterion, prompting direction or prompt hierarchy the BCBA states, in the goal, the specifications or an answer, is used exactly as stated for the target it names. \"use most-to-least for 'help'\" means Help is taught Most-to-Least, whatever a standing default would choose, and a direction stated for one target does not move to another. You may raise a question about it, but the plan is written with the BCBA's choice. Never switch it, and never restate the BCBA's reason so that it points the other way: \"he gets frustrated with errors\" is the reason FOR Most-to-Least.",
    "- Treatment Goal (Refined): keep the BCBA's wording and make it measurable, but never add a deadline, a setting, a person or a count that is not in the goal, the specifications or an answer. This overrides the instruction to add 'by the end of 1 authorization period': where the goal has no timeframe, leave it without one and flag it for the BCBA.",
    "- A 2-step instruction (or longer) is delivered as ONE SD that contains every step, for example \"Get your shoes and sit down.\" Reinforcement is delivered only after the learner completes every step. Never reinforce step 1 on its own, and never present step 2 as a new SD: that teaches two 1-step instructions. The SD, Teaching Strategy, Correct Response, Incorrect Response and both Error Correction blocks all describe it this way.",
    "- Numbers agree with each other. A percentage and the fraction beside it are the same value: 4 of 5 is 80%, and 2 of 3 is 67%, not 80%. With 3-trial probes the only possible scores are 1 of 3, 2 of 3 and 3 of 3, so write that criterion as a count. A starting value called below baseline is lower than the baseline figure the BCBA gave. A step plan reaches its target no sooner than the sessions it takes: (target minus start) divided by the step size is the number of steps, and each step takes at least one session.",
    "- Every reinforcer the BCBA names, in the specifications or in an answer, stays in the plan with the amount given, for example \"tablet for 30 seconds or one goldfish cracker per request\". Where one word names both a reinforcer and the AAC device, keep them apart: \"30 seconds of tablet time\" for the reinforcer, \"the AAC device\" for the communication device.",
    "- Prompt Hierarchy: a stated number of levels matches the levels listed. Every level the error correction steps use, Independent included, is a level in the hierarchy, and a level removed from the hierarchy is removed from the error correction too.",
    "- Never write a rule that conflicts with another rule you wrote and then ask the BCBA to settle it. Make your own blocks agree before you return. A conflict is for the BCBA's own input disagreeing with itself or with a standing default.",
    "- Readiness, and the moment to run the program, never require the behavior targeted for reduction. If the program replaces grabbing, readiness is never \"has grabbed in the last 30 seconds\". Use a sign of motivation that is not that behavior: looking at, pointing toward or moving toward the item, or a stretch without access to it.",
  ].join("\n");

  function buildUserPrompt(values) {
    return "Treatment Goal:\n" + (values.goal || "") + "\n\nSAP Specifications:\n" + ((values.sapSpecs || "").trim() || "(No additional specifications provided. Design the plan.)") + "\n\n" + ACCURACY_RULES;
  }

  /* The logged-out copy-prompt path, kept a logged-out feature by his ruling of
     2026-08-04. It returns the FOUR labeled EHR fields, because whoever pastes
     this into another model is pasting the result into the company form, not
     into this tool. The basic prompt above leads, then the format lines. */
  function buildLabeledPrompt(values) {
    var sys = [
      BASIC_PROMPT,
      "",
      "Given a treatment goal and SAP specifications, return exactly the following labeled sections",
      "(label on its own line, content below, blank line before next label).",
      "No preamble, no commentary after the last section.",
      "",
      "REFINED TREATMENT GOAL",
      "[Refined SMART goal, preserve clinician wording wherever possible. Only fill in missing SMART elements. If timeframe is missing add 'by the end of 1 authorization period'.]",
      "",
      "EXERCISE",
      "Purpose:",
      "[* clinical indication: functional skill deficit or behavioral barrier addressed]",
      "[* functional outcome: independence or safety gain this goal targets]",
      "",
      "Teaching Strategy:",
      "[Strategy name, then briefly how it applies to THIS program, the actual target, arrangement, stimuli or contingency from the goal above, and who does what. Not the method in the abstract, and not an argument for why the method was chosen. 2-4 sentences, or * bullets where the strategy has distinct components.]",
      "",
      "Lesson Set Up:",
      "[* how the space and stimuli are arranged for THIS target, the actual materials and positions]",
      "[* how to tell the learner is ready, and how to pick the moment to run it]",
      "[* what to do if the program has to pause, and what has to be true to resume. A basic need outranks the program: if distress interferes with eating, toileting or sleep, let the client meet the need, re-pair, and resume at baseline.]",
      "",
      "SD (Demand / Discriminative Stimulus):",
      "[* What adult says/does, use [CLIENT] for client]",
      "[e.g., 3 example questions/demands in neutral third-person]",
      "[* Delivery condition]",
      "",
      "Correct Response:",
      "[+ criterion]",
      "[+ criterion]",
      "",
      "Incorrect Response:",
      "[- criterion]",
      "[- criterion]",
      "",
      "Mastery Criteria:",
      "[One line: Minimum N trials at X% accuracy across N consecutive sessions.]",
      "",
      "Prompt Hierarchy:",
      "[Prompting direction, e.g. Most-to-Least (MtL) or Least-to-Most (LtM)]",
      "[* ABBR (Full Prompt Name): what the technician does at this level]",
      "[one line per level. Where the clinician named the levels, use theirs. Where they did not, design a hierarchy suited to this target and say so. 3 to 7 levels; do not pad to a fixed count]",
      "",
      "GENERALIZATION",
      "Generalization Criteria:",
      "[2-3 sentences: conditions, contexts, people, stimuli]",
      "",
      "Maintenance Criteria:",
      "[Schedule, probe structure, accuracy threshold. 2-4 sentences.]",
      "",
      "ERROR CORRECTION",
      "During Initial Teaching:",
      "[(1) step, name who does what, and the actual prompt level, stimuli or contingency for THIS program]",
      "[(2) step]",
      "[(3) step]",
      "[One additional rule if warranted]",
      "",
      "During Maintenance:",
      "[(1) step, same: actor and condition, not the generic procedure]",
      "[(2) step]",
      "[One additional rule if warranted]",
      "",
      "Note: [how many consecutive maintenance probes below criteria trigger BCBA contact and re-entry to teaching, must agree with the Maintenance Criteria above]",
      "",
      "COHERENCE CHECK",
      "[Read the plan and the specifications back as one document. List every place a procedure NAMED one thing is DESCRIBED as another - NET described as table trials, Most-to-Least described as starting independent - plus any arrangement, undefined prompt level or figure that disagrees with another. Quote both sides, name each reading as the real procedure it is, and ask which holds. Never assert a mistake. Write 'No inconsistencies found.' when there are none.]",
      "",
      "Write dashes as a plain hyphen (-). Do not use an em dash.",
      "Expand every acronym on first use, then abbreviate. Cut words that carry no clinical precision (utilize, facilitate, appropriate, effectively).",
    ].join("\n");

    var user = "Treatment Goal:\n" + (values.goal || "") + "\n\nSAP Specifications:\n" + ((values.sapSpecs || "").trim() || "(No additional specifications. Design the plan.)");
    return sys + "\n\n" + ACCURACY_RULES + "\n\n---\n\n" + user;
  }

  function s(v) { return typeof v === "string" ? v : ""; }

  /* The Note line is appended here, on the draft path only, and only to a
     maintenance block that actually has steps in it. An errorCorrection the
     model failed to fill used to render ~119 characters of boilerplate, so the
     section looked populated to any emptiness check. */
  function withReentry(maintenance, reentryRule) {
    var body = s(maintenance).trim();
    if (!body) return "";
    return body + "\n\n" + NOTE_PREFIX + (s(reentryRule).trim() || REENTRY_FALLBACK);
  }

  /* The draft read against the BCBA's intake and against itself
     (sap-checks.js, sap-numbers.js). Hints only: no block is rewritten. Fails
     open, so a page where the check files did not load drafts as before. */
  function checkHints(out, intake, revision) {
    if (!window.SapChecks) {
      if (typeof console !== "undefined") {
        console.warn("SapChecks did not load; this SAP draft was not checked against the intake or itself.");
      }
      return [];
    }
    return window.SapChecks.apply(out, intake, { sections: SECTION_IDS, revision: revision }).hints;
  }

  function normalizeOutput(raw, ctx) {
    var o = raw && typeof raw === "object" ? raw : {};
    var out = {};
    SECTION_IDS.forEach(function (id) { out[id] = s(o[id]); });
    out.errorCorrectionMaintenance = withReentry(o.errorCorrectionMaintenance, o.reentryRule);
    out.design = U.normalizeDesign(o.design, SECTION_IDS);
    out.conflicts = U.normalizeConflicts(o.conflicts, SECTION_IDS);
    // Only a real draft carries the intake it was written from.
    var checked = ctx && typeof ctx.intake === "string" ? checkHints(out, ctx.intake, false) : [];
    out.hints = normalizeHints((Array.isArray(o.hints) ? o.hints : []).concat(checked), HINT_CATALOG, SECTION_IDS);
    return Object.assign({}, out, normalizeRevision(o, SECTION_IDS));
  }

  /* THE REVISION PATH'S NORMALIZER. Takes the model's edits plus the note as it
     currently stands, and returns a whole note. Merging here rather than in the
     engine means the engine's existing diff-and-review machinery sees exactly
     what it always saw - a complete note - and every section the model did not
     name is carried across byte-identical, so it produces no diff at all.
     That is the fix: a section can no longer shrink unless it was named. */
  function mergeRevision(raw, current) {
    var o = raw && typeof raw === "object" ? raw : {};
    var cur = current && typeof current === "object" ? current : {};
    var edits = U.normalizeEdits(o.edits, SECTION_IDS);
    var dependents = U.normalizeEdits(o.dependents, SECTION_IDS);
    var out = {};
    SECTION_IDS.forEach(function (id) { out[id] = s(cur[id]); });
    edits.concat(dependents).forEach(function (e) { out[e.section] = e.content; });
    /* A DETERMINISTIC FLOOR ON THE ONE LINE THE COMPANY FORM REQUIRES.
       The re-entry rule lives inside the maintenance block's text, so a model
       rewriting that block can drop it while doing exactly what it was asked.
       If the block had a Note line before the edit and the new text has none,
       the old line is carried across. The clinician can still delete it by
       hand; only the model is stopped from losing it in passing. */
    var prev = s(cur.errorCorrectionMaintenance);
    var next = out.errorCorrectionMaintenance;
    if (next && next !== prev && prev.indexOf("\n" + NOTE_PREFIX) !== -1 && next.indexOf(NOTE_PREFIX) === -1) {
      out.errorCorrectionMaintenance = next.trim() + "\n\n" + prev.slice(prev.lastIndexOf("\n" + NOTE_PREFIX) + 1);
    }
    out.design = U.normalizeDesign(o.design, SECTION_IDS);
    out.conflicts = U.normalizeConflicts(o.conflicts, SECTION_IDS);
    // The revised plan read against itself only: the revision may carry a
    // newer instruction than the first intake, so nothing is read against that.
    out.hints = normalizeHints((Array.isArray(o.hints) ? o.hints : []).concat(checkHints(out, "", true)), HINT_CATALOG, SECTION_IDS);
    // Which sections the model itself said it changed on its own initiative,
    // so the engine can mark them without re-deriving the intent from a diff.
    out.dependentSections = dependents.map(function (e) { return e.section; });
    // And why each block moved, in the model's own words, keyed by section. The
    // engine shows this to the clinician verbatim; a change it cannot explain
    // is a change that arrives unannounced somewhere they were not looking.
    out.editReasons = {};
    edits.concat(dependents).forEach(function (e) { out.editReasons[e.section] = e.why; });
    return Object.assign({}, out, normalizeRevision(o, SECTION_IDS));
  }

  window.NOTE_TOOLS.push({
    id: "sap",
    label: "SAP",
    title: "SAP Goals & Planning Tool",
    subtitle: "Input: treatment goal and SAP specifications.\nOutput: a prompt, or a complete Service Authorization Plan draft for clinical review.",
    assistantIntro: "Enter the treatment goal and SAP specifications, then Generate SAP.\nQuestions about the learner come before drafting.\nTool-designed blocks are marked; one click changes each.",
    genLabel: "Generate SAP",
    outputTitle: "Generated SAP Draft",
    promptIntro: "Paste into any AI chat.\nOutput: a refined SMART goal and a complete SAP draft.",
    maxTokens: 4200,
    inputs: [
      {
        id: "goal", type: "textarea", label: "Treatment Goal", required: true, height: 120, charCount: true,
        tooltip: SMART_TOOLTIP,
        hint: "SMART goal tied to the client's diagnosis and functional needs.\nNo PHI.\nSMART criteria: hover the i icon.",
        placeholder: "e.g., [Client] will independently request preferred items or activities using their AAC device in 4 out of 5 opportunities, absent behaviors targeted for reduction, across 3 consecutive sessions within 1 authorization period, as measured by direct observation during structured and unstructured activities.",
      },
      {
        id: "sapSpecs", type: "textarea", label: "SAP Specifications", height: 150, charCount: true,
        tip: "Plan mechanics not specified here are designed by the tool and marked.\nAnything specified here is used as given.\nLearner details: current repertoire, what competes with the target, what has been tried, settings the skill must work in.\nNo PHI.",
        placeholder: "Learner details, e.g.:\n- Already matches identical pictures, breaks down when the field goes past 3\n- Grabs and vocalizes when the demand goes up\n- Tried a picture exchange binder last authorization, abandoned it, too slow\n- Works for the tablet and for crunchy snacks; stickers stopped working\n- Has to work with 2 staff at the clinic and with mom at home\n- 45 minute sessions, one technician",
      },
    ],
    groupOptions: {},
    /* THIRTEEN CARDS. Every company-required block is now a real section: its
       own click target, its own diff, its own line in the shape gate. Copy
       still hands back the four EHR fields - see COPY_GROUPS above. */
    formSections: [
      { kind: "narrative", heading: "Treatment Goal (Refined)", key: "refinedGoal", minHeight: 100 },
      { kind: "narrative", heading: "Purpose", key: "purpose", minHeight: 90 },
      { kind: "narrative", heading: "Teaching Strategy", key: "teachingStrategy", minHeight: 130 },
      { kind: "narrative", heading: "Lesson Set Up", key: "lessonSetUp", minHeight: 150 },
      { kind: "narrative", heading: "SD (Demand / Discriminative Stimulus)", key: "sd", minHeight: 120 },
      { kind: "narrative", heading: "Correct Response", key: "correctResponse", minHeight: 90 },
      { kind: "narrative", heading: "Incorrect Response", key: "incorrectResponse", minHeight: 90 },
      { kind: "narrative", heading: "Mastery Criteria", key: "masteryCriteria", minHeight: 70 },
      { kind: "narrative", heading: "Prompt Hierarchy", key: "promptHierarchy", minHeight: 150 },
      { kind: "narrative", heading: "Generalization Criteria", key: "generalizationCriteria", minHeight: 120 },
      { kind: "narrative", heading: "Maintenance Criteria", key: "maintenanceCriteria", minHeight: 110 },
      { kind: "narrative", heading: "Error Correction - Initial Teaching", key: "errorCorrectionInitial", minHeight: 130 },
      { kind: "narrative", heading: "Error Correction - Maintenance", key: "errorCorrectionMaintenance", minHeight: 130 },
    ],
    copyGroups: COPY_GROUPS,
    hintCatalog: HINT_CATALOG,
    responseSchema: RESPONSE_SCHEMA,
    /* THE EDITS CONTRACT, SWITCHED ON FOR THIS TOOL ALONE.
       His ruling: build it as the engine's contract, ship it for sap, leave the
       other four tools on the whole-note path - exactly how responseSchema
       rolled out. The engine reads both flags together; a tool with one and not
       the other is caught by sap-edits.spec.js. */
    editsOnly: true,
    revisionSchema: REVISION_SCHEMA,
    mergeRevision: mergeRevision,
    /* A NEW KIND NAME, AND THE REASON IS DEPLOY ORDER.
       One prompt store serves both the production and the dev Pages projects.
       Replacing the stored "sap" and "sap_triage" prompts would hand the
       thirteen-key prompt to production's four-key client the moment
       voice-module deployed. New kinds let the two clients coexist: the old
       pair keeps serving main until main carries this code. */
    draftKind: "sap_design",
    /* SAP triage asks about the LEARNER, not about behavior counts, from a
       stored prompt of its own. Without this key the engine asks for the
       generic "triage" prompt and errors nowhere. server-prompt.spec.js pins
       it by value. */
    triageKind: "sap_design_triage",
    triageIntro: "CLINICIAN'S GOAL AND SPECIFICATIONS:",
    validate: function (values) {
      if (!(values.goal || "").trim()) return "Treatment Goal is required.";
      return null;
    },
    /* The system prompt, drafting and triage alike, is composed inside the
       Worker from the prompt store and is not sent from here. */
    serverPrompt: true,
    buildUserPrompt: buildUserPrompt,
    buildLabeledPrompt: buildLabeledPrompt,
    normalizeOutput: normalizeOutput,
  });
})();
