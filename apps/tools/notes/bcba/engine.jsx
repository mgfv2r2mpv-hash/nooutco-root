/* Shared engine for the unified BCBA notes page. Each tool (sup/sap/assess/parent)
 * registers a config on window.NOTE_TOOLS (see tools/*.js); this engine renders the
 * active one and provides everything shared: inputs, scrub wiring, the multi-turn
 * conversation with the LLM (prompt-cached server-side), per-section revision with
 * an accept/discard preview, improvement hints, copy affordances, drafts, and the
 * cache-expiry idle timer. */

const TOOLS = window.NOTE_TOOLS || [];
const DEFAULT_TOOL = TOOLS.length ? TOOLS[0].id : "sup";

// Note-freshness window: Anthropic's prompt cache lives ~5 minutes from the LAST
// call (each generation/revision refreshes it). A gentle floating countdown nudges
// prompt edits while the note is still "warm"; nothing blocks when it reaches zero.
const CACHE_WINDOW_S = 300;
const CACHE_LOW_S = 60;

function toolById(id) {
  for (const t of TOOLS) if (t.id === id) return t;
  return null;
}

// Each tool has its own address (/notes/sup/); tool-nav.js reads it, and still
// accepts the older ?tool=sup.
function urlToolParam() {
  const p = window.NoteToolNav
    ? NoteToolNav.idFromLocation()
    : new URLSearchParams(location.search).get("tool");
  return toolById(p) ? p : DEFAULT_TOOL;
}

// Diagnostic escape hatch: ?schema=off drops back to the model hand-writing its
// own JSON - not a new mode, but exactly what shipped before responseSchema. It
// exists so a constrained and an unconstrained draft can be produced in one
// deployment, on one login, minutes apart; without it, comparing them means
// capturing a baseline from another environment BEFORE deploying, which cannot
// be recovered once missed. Also the fastest way to answer "is the schema doing
// this?" if a draft ever looks wrong in production.
//
// Admin-only so a clinician never lands on it by accident. isAdmin() decodes the
// session token in the browser without verifying its signature, so this is a UI
// control and not a security boundary - and does not need to be one, since the
// only thing the flag can select is the behaviour production already had.
function schemaDisabled() {
  if (!window.NotesGate || !NotesGate.isAdmin()) return false;
  return new URLSearchParams(location.search).get("schema") === "off";
}
// Exposed deliberately rather than relying on this file being a classic script,
// so the tests keep working if it is ever loaded as a module.
window.schemaDisabled = schemaDisabled;

/* ── The expert, beside the draft ─────────────────────────────────────────
 *
 * WHAT IT IS. A second reading of the same intake, by a model carrying the ABA
 * glossary and the mentalism lexicon, running at the same moment as the draft
 * and answering a question the drafting model is never asked: what does this
 * note most need, and which of these sentences claims something the clinician
 * did not observe. /api/expert-pass has existed since 2026-08-24 and the admin
 * bench was its only caller.
 *
 * WHY IT RUNS BESIDE THE LOOP RATHER THAN INSIDE IT. The live hint channel has
 * eight fixed codes per tool, and between them they cannot say "you wrote 'he
 * wanted attention', and that is a function claim". Whether the expert actually
 * beats that catalog is an open question, and the only way to answer it is to
 * put the two channels on the SAME note and read them together. So nothing is
 * replaced: the catalog hints render exactly as they did, and the expert's
 * findings sit beside them, labelled.
 *
 * EVERYONE WHOSE LOGIN CARRIES THE TOOL, widened on 2026-08-26 at his
 * instruction. This ran for an admin alone until then, which was a scope
 * decision I made rather than one he asked for: the reasoning was that a
 * technician should not meet an unproven second channel on a note they are
 * about to sign, while the person calibrating it should. He read that and
 * overruled it in one word, and the call was always his.
 *
 * canUseTool(), not isLoggedIn(), because it mirrors the check the route
 * already makes. handleExpertPass takes any live login and then refuses a tool
 * the login's own list does not carry. A looser gate here would fire a call the
 * Worker is going to answer 403, and the clinician would watch the reading fail
 * for a reason that was knowable before it was sent.
 *
 * Like schemaDisabled() above, this decodes the session token in the browser
 * without verifying its signature, so it is a UI control and nothing more - the
 * Worker still checks the token and the tool scope on every call.
 *
 * ?expert=off turns it off for a clean side-by-side against the catalog alone,
 * the same escape hatch and the same reasoning as ?schema=off.
 */
function expertEnabled(toolId) {
  if (!window.NotesGate || !NotesGate.canUseTool || !NotesGate.canUseTool(toolId)) return false;
  return new URLSearchParams(location.search).get("expert") !== "off";
}
window.expertEnabled = expertEnabled;

/* What the follow-up answers ride under in the first draft, for every tool.
   The last clause is Kaleb's Assessment note of 2026-10-04: his answer said
   rates were lower with BCBA present, and the draft still kept the reasons the
   notes had guessed for them being higher. Exposed so the bench and the live
   parent script send the same header the page does. */
const ANSWERS_HEADER = "\n\nTHE TECHNICIAN ADDED, ANSWERING FOLLOW-UP QUESTIONS (each A: answers the Q: above it, so write it where that question points; treat as part of the notes above; where an answer corrects the notes, the answer wins and what it corrected goes):\n";
window.ANSWERS_HEADER = ANSWERS_HEADER;

/* The corrections pass runs for the same people the expert pass runs for, and
   the gate is the same check for the same reason: the route takes any live
   login and then refuses a tool the login's own list does not carry, so a
   looser gate here would spend a call the Worker is going to answer 403.

   ?corrections=off turns it off, and it is worth more here than the expert's
   escape hatch is. This pass edits the note, so "show me the draft the model
   actually wrote" has to stay one query parameter away. */
function correctionsEnabled(toolId) {
  if (!window.NoteCorrections || !window.CorrectionsView) return false;
  if (!window.NotesGate || !NotesGate.canUseTool || !NotesGate.canUseTool(toolId)) return false;
  return new URLSearchParams(location.search).get("corrections") !== "off";
}
window.correctionsEnabled = correctionsEnabled;

/* THE AUTHOR AID IS OFF UNTIL IT IS ASKED FOR, and that is the opposite default
   to ?schema=off and ?corrections=off above. Those two turn a shipped behaviour
   OFF for a side-by-side. This one turns an unshipped surface ON, because the
   maintainer asked to walk it on his own phone before it replaces anything the
   technicians use. ?aid=1 is the whole gate.

   Nothing inside the flag may change what the tool produces. It adds a strip
   that reports where each section stands and it records when a section was
   copied. The note, the prompts and the scrub are untouched by it, so a
   technician on the current page gets byte-identical behaviour. */
function authorAidEnabled() {
  return new URLSearchParams(location.search).get("aid") === "1";
}
window.authorAidEnabled = authorAidEnabled;

/* THE SECTION LIST COMES OUT OF THE RESPONSE SCHEMA. The obvious source is
   formSections, and the reason not to read it is worth stating accurately,
   because this comment stated it wrongly until 2026-08-30. It is NOT that the
   two lists disagree: measured across all five tools at 6f38ff0d, four matched
   exactly and sup matched as a set in a different order. It is that nothing
   MAKES them agree. formSections is a render order the layout owns - his
   2026-08-04 change moved Goals Analyzed to lead and SECTION_IDS was not moved
   with it - while the schema enum is the contract the response is serialized
   against. Agreement between them is maintained by hand, and a caller reading
   the render order would send ids off the wrong structure the first time
   somebody reordered a card.

   hintSchema builds the enum as SECTION_IDS.concat(["note"]) for every tool, so
   the schema is the one place they all agree. Returns null for a tool with no
   responseSchema, which is how a tool opts out: giving it a schema opts it in.
   All five carry one since 2026-08-30, so the opt-out is currently unused - and
   it is kept rather than removed because it is what makes adding a sixth tool a
   one-file change.

   Kept byte-identical in intent to expertSections() in admin/index.html. The
   two are separate files with no module system between them, so the pin is
   tests/expert-in-notes.spec.js rather than a shared import. */
function expertSectionIds(tool) {
  let enumList = null;
  try {
    enumList = tool.responseSchema.properties.hints.items.properties.section.enum;
  } catch (e) { return null; }
  if (!Array.isArray(enumList)) return null;
  const whole = window.NoteToolsUtil ? window.NoteToolsUtil.HINT_WHOLE_NOTE : "note";
  return enumList.filter((id) => id !== whole);
}
window.expertSectionIds = expertSectionIds;

// File an internal ticket for a defect. Takes the caught error, not its message,
// so it can both skip the non-defects and carry the diagnostics bag.
function reportError(toolId, err) {
  const tok = localStorage.getItem("notes_auth_token");
  if (!tok) return;
  // A user-facing error (expired session, timeout, connection drop) is normal
  // operation, not something to file. Only internal faults become tickets.
  if (err && err.userFacing) return;
  fetch(NotesGate.apiUrl("/api/error-report"), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
    body: JSON.stringify({
      message: (err && err.message) || "unknown",
      diagnostics: (err && err.diagnostics) || null,
      tool: toolId,
      timestamp: new Date().toISOString(),
    }),
  }).catch(() => {});
}

/* ── Section data helpers ─────────────────────────────────────────────── */

// The output key a section reads/writes ("progress", "sessionChecks", …).
/* "Pointed at" on a filed ticket: the annotation's kind and its heading or
   label, as in "quote: NoMe" or "page: Send button". A page annotation's text
   is the label of the control clicked; every other kind's text is words from
   the note or the conversation, so only its heading goes (DEV-60, P1). */
function ticketTarget(annotation) {
  if (!annotation || !annotation.kind) return "";
  const label = annotation.kind === "page"
    ? (annotation.text || annotation.heading || "")
    : (annotation.heading || "");
  return label ? annotation.kind + ": " + label : annotation.kind;
}

const sectionId = (s) => s.key || s.group;

// Sections whose value comes from the model. A "facts" section echoes the
// clinician's own quick-picks and is never in the response, so including it in
// the expected-shape check would fail every generation on a key the model was
// never asked for.
const isModelSection = (s) => s.kind !== "facts";

// Resolve one row of a "facts" section. Facts mix quick-pick answers the
// clinician gave (from `values`) with the one field the model does decide
// (servicePaused, from `output`), so it needs both sides.
function factRowValue(row, output, values) {
  const src = row.from === "values" ? values : output;
  const v = src ? src[row.id] : null;
  return v == null || v === "" ? "Not specified" : String(v);
}

// Body text for a section - used by per-section Copy (NO heading; the EHR field
// already has its own label) and as "current content" context in revision turns.
function sectionBody(section, output, values) {
  const v = output ? output[sectionId(section)] : null;
  if (section.kind === "narrative") return v || "";
  if (section.kind === "single") return v || "None selected";
  if (section.kind === "checklist") {
    const ticks = Array.isArray(v) ? v : [];
    return ticks.length ? ticks.join(", ") : "None selected";
  }
  if (section.kind === "table") {
    const rows = Array.isArray(v) ? v : [];
    if (!rows.length) return "None identified";
    return rows.map((r) => section.columns.map((c) => `${c.label}: ${r[c.id] || ""}`).join("\n")).join("\n\n");
  }
  if (section.kind === "facts") {
    return (section.rows || []).map((r) => `${r.label}: ${factRowValue(r, output, values)}`).join("\n");
  }
  return "";
}

// Copy All keeps headings as separators between EHR fields.
function sectionBlock(section, output, values) {
  return `${section.heading}\n${sectionBody(section, output, values)}`;
}

/* ONE CARD IS NOT ALWAYS ONE EHR FIELD, and on the SAP tool it is not.
 *
 * That form has four boxes. The eight Purpose / Teaching Strategy / ... labels
 * are typed into the second one as text, so splitting the tool into thirteen
 * cards was a change to what a clinician can CLICK, never to what the company
 * form takes. copyGroups is how the two stay separate: the cards are the
 * editing surface, the groups are the form, and Copy hands back exactly the
 * four blocks this tool produced before the split.
 *
 * A part with no text drops out with its label, which is what the old nested
 * formatter did. The difference is that an empty block is now a visible empty
 * card and a missing key the shape gate rejects, so it can no longer go missing
 * quietly on the way to the clipboard - which is precisely how eight required
 * blocks used to disappear.
 *
 * A tool that declares no groups is unchanged: one card, one field, as before. */
function copyBlocks(tool, output, values) {
  if (!Array.isArray(tool.copyGroups) || !tool.copyGroups.length) {
    return tool.formSections.map((sec) => sectionBlock(sec, output, values));
  }
  return tool.copyGroups.map((group) => `${group.heading}\n${copyGroupBody(tool, group, output, values)}`);
}

/* ONE EHR FIELD, AS IT IS TYPED INTO ITS BOX.
 *
 * His words, 2026-09-28: "I do expect that I can copy for an entire section,
 * not each of the subsections that we had to break it down into for the expert
 * to understand the shape of the response." Copy All already built each field
 * from its parts; this is that same builder for one field, so a field's own
 * Copy and Copy All cannot disagree about what the field holds.
 *
 * The group heading is left off here and kept by Copy All: it names the box on
 * the form, and Copy All is the only path where one paste carries all four
 * boxes and so needs the names as separators. */
function copyGroupBody(tool, group, output, values) {
  const byId = new Map(tool.formSections.map((sec) => [sectionId(sec), sec]));
  return group.parts
    .map((part) => {
      const sec = byId.get(part.id);
      const text = sec ? sectionBody(sec, output, values) : "";
      if (!text.trim()) return "";
      return part.label ? `${part.label}:\n${text}` : text;
    })
    .filter(Boolean)
    .join("\n\n");
}

/* The group whose FIRST part is this section, so a field's Copy sits above the
   first card it covers. Any other section, grouped or not, gets null. */
function groupStartingAt(tool, id) {
  if (!Array.isArray(tool.copyGroups)) return null;
  return tool.copyGroups.find((g) => g.parts.length && g.parts[0].id === id) || null;
}

function valuesEqual(a, b) {
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
}

/* ── Presentational bits ──────────────────────────────────────────────── */

const card = { background: "white", borderRadius: 12, border: "1px solid #c0d4a8", padding: 24, marginBottom: 20 };
const lbl = { fontSize: 13, fontWeight: 600, color: "#374528", textTransform: "uppercase", letterSpacing: "0.04em", display: "block", marginBottom: 8 };
const subLbl = { fontSize: 15, fontWeight: 700, color: "#2d3a1f", display: "block", marginBottom: 6 };
const hintStyle = { fontSize: 12.5, color: "#7a9460", marginBottom: 10, lineHeight: 1.55 };
const inputBase = { width: "100%", padding: "10px 14px", borderRadius: 8, border: "1.5px solid #c0d4a8", fontSize: 14, color: "#2d3a1f", background: "#fafcf8" };
const smallBtn = { padding: "4px 12px", borderRadius: 6, border: "1px solid #c0d4a8", background: "white", color: "#374528", fontSize: 12, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap" };

/* PREVIEW OR RAW TEXT, ONE TOGGLE, REMEMBERED PER TOOL. His ask, 2 Oct 2026:
   switch the generated note between the formatted preview and raw text he can
   edit by hand. Preview is the note as it has always drawn: correction marks,
   ticks and tables. Raw text is every section as the plain text Copy takes,
   and a narrative is a box he types in even where the preview draws marks.

   The choice is a per-viewer convenience, so it lives in localStorage and every
   read and write is guarded: a private window or blocked storage just opens on
   Preview. */
const NOTE_VIEWS = ["preview", "raw"];
const noteViewKey = (toolId) => "nome:noteView:" + toolId;
function readNoteView(toolId) {
  try {
    const v = localStorage.getItem(noteViewKey(toolId));
    return NOTE_VIEWS.includes(v) ? v : "preview";
  } catch (e) { return "preview"; }
}
function writeNoteView(toolId, view) {
  try { localStorage.setItem(noteViewKey(toolId), view); } catch (e) { /* the toggle still works for this visit */ }
}

// Label-adjacent "i" help affordance. Shows on hover/focus (desktop) and on
// tap (mobile) via a click toggle; taps outside or Escape dismiss it. On open,
// the bubble is clamped horizontally to the viewport so it never runs off an
// edge regardless of where the icon sits in the label row.
function InfoTooltip({ text }) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef(null);
  const iconRef = React.useRef(null);
  const bubbleRef = React.useRef(null);

  const position = React.useCallback(() => {
    const icon = iconRef.current, bubble = bubbleRef.current;
    if (!icon || !bubble) return;
    const GUTTER = 8;
    // Clamp to the visible viewport width (clientWidth), not innerWidth - the
    // latter includes any horizontal overflow and would let the bubble sit
    // past the right edge on mobile.
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const iconRect = icon.getBoundingClientRect();
    const bubbleW = bubble.offsetWidth;
    let vpLeft = iconRect.left; // default: anchor bubble's left to the icon
    if (vpLeft + bubbleW > vw - GUTTER) vpLeft = vw - GUTTER - bubbleW;
    if (vpLeft < GUTTER) vpLeft = GUTTER;
    bubble.style.left = (vpLeft - iconRect.left) + "px";
    bubble.style.setProperty("--arrow-left", (iconRect.left + iconRect.width / 2 - vpLeft) + "px");
  }, []);

  // Clamp the bubble to the viewport whenever it can show: on mount, on
  // resize/orientation change, on open, and on hover or focus. An offset goes
  // stale when the icon moves with no resize (the deletions strip on a dismiss
  // moves it), so it is worked out again as the bubble appears. While hidden
  // the bubble is position:fixed (notes-page.css), which keeps it out of the
  // page's scroll width: a stale hidden bubble sat 76px past a 375px screen,
  // and Firefox and WebKit both count a visibility:hidden absolute box. A
  // ResizeObserver on the body did not cover it, because the strip moves the
  // icon without resizing the body and WebKit fired nothing after the dismiss.
  React.useLayoutEffect(() => {
    position();
    const onResize = () => position();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [position]);

  React.useLayoutEffect(() => { if (open) position(); }, [open, position]);

  React.useEffect(() => {
    if (!open) return;
    const onDocDown = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <span ref={ref} className={"info-tip" + (open ? " open" : "")} onPointerEnter={position} onFocus={position}>
      <span
        ref={iconRef}
        className="info-icon"
        tabIndex="0"
        role="button"
        aria-label="More information"
        aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen((o) => !o); } }}
      >i</span>
      <span ref={bubbleRef} className="info-bubble" role="tooltip">{text}</span>
    </span>
  );
}

function Tip({ text }) {
  return (
    <div style={{ fontSize: 12, color: "#5a7040", background: "#eef4e6", border: "1px solid #c8dba8", borderRadius: 7, padding: "7px 11px", marginBottom: 10, lineHeight: 1.55, whiteSpace: "pre-line" }}>{text}</div>
  );
}

// Scannable in-flow help for an input: bold term - plain description. Recognition
// rather than recall, which matters for the BT tool specifically: a newly
// credentialed technician can name a strategy they used far more reliably than
// they can produce it from memory into an empty box. Collapsed by default so it
// doesn't crowd the form for someone who already knows the buckets.
function HelpList({ intro, items }) {
  return (
    <div style={{ background: "#eef4e6", border: "1px solid #c8dba8", borderRadius: 8, padding: "11px 14px", margin: "2px 0 12px", fontSize: 12.5, color: "#41502c", lineHeight: 1.5 }}>
      {intro ? <p style={{ marginBottom: items && items.length ? 8 : 0 }}>{intro}</p> : null}
      {items && items.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: 0, listStyle: "none", display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))", columnGap: 18, rowGap: 5 }}>
          {items.map((it, i) => (
            <li key={i}><strong style={{ color: "#2d3a1f" }}>{it.t}</strong>{it.d ? ` - ${it.d}` : ""}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

// A free-text input with its label, optional collapsible examples, hint and box.
// Module-scope so the examples' open/closed state survives the parent re-render
// that every keystroke causes - inlining this in App would slam it shut on the
// first character typed.
function TextareaField({ field: f, value, onChange, meter, revealed }) {
  const [helpOpen, setHelpOpen] = React.useState(false);
  /* The outline waits to be asked for. A box nobody has been in yet is not
     "short", it is untouched, and painting it red on arrival would scold a
     technician for a note she has not started. It stays once she has been in it
     (focus, or Generate pressed while it was short), and a draft restored with
     words in it counts as visited. */
  const [visited, setVisited] = React.useState(false);
  const m = meter && meter.state !== "optional" ? meter : null;
  const showRing = !!m && (visited || revealed || m.count > 0);
  const ring = showRing ? m.color : null;
  // Tie the label to the box. Without this the field has a visible label and no
  // accessible name, so a screen reader announces an unlabelled text area.
  const fieldId = "field-" + f.id;
  return (
    <div style={{ marginBottom: 20 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 6 }}>
        <label htmlFor={fieldId} style={{ ...subLbl, marginBottom: 0 }}>
          {f.label}{f.required ? <span style={{ color: "#c0392b" }}> *</span> : null}
          {/* A one-line field shows its example IN the box, so an "i" beside the
              label would offer the same three words twice. */}
          {(f.tooltip || (f.placeholder && !f.oneLine)) ? <InfoTooltip text={f.tooltip || f.placeholder} /> : null}
        </label>
        {f.help ? (
          <button
            type="button"
            onClick={() => setHelpOpen((o) => !o)}
            aria-expanded={helpOpen}
            style={{
              flexShrink: 0, padding: "4px 12px", borderRadius: 20, cursor: "pointer",
              border: helpOpen ? "1.5px solid #374528" : "1.5px solid #c0d4a8",
              background: helpOpen ? "#374528" : "white",
              color: helpOpen ? "white" : "#5a7040",
              fontFamily: "inherit", fontSize: 12, fontWeight: 600, whiteSpace: "nowrap",
            }}
          >
            {helpOpen ? "Hide examples ▴" : "Examples ▾"}
          </button>
        ) : null}
      </div>
      {helpOpen && f.help ? <HelpList intro={f.help.intro} items={f.help.items} /> : null}
      {f.tip ? <Tip text={f.tip} /> : null}
      {f.hint ? <p style={{ ...hintStyle, whiteSpace: "pre-line" }}>{f.hint}</p> : null}
      <textarea
        id={fieldId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setVisited(true)}
        placeholder={f.placeholder}
        rows={f.oneLine ? 1 : undefined}
        aria-describedby={meter ? fieldId + "-words" : undefined}
        data-word-state={ring ? m.state : undefined}
        style={{
          ...inputBase,
          ...(ring ? {
            border: "2px solid " + ring,
            padding: "9.5px 13.5px",
            boxShadow: "0 0 0 3px " + ring + "26",
            background: m.state === "gold" ? "#fffaf0" : inputBase.background,
            transition: "border-color .25s ease, box-shadow .25s ease, background .25s ease",
          } : null),
          height: f.height || 160,
          /* Three words do not need a drag handle, and on a phone the handle is
             a target nobody meant to hit. */
          resize: f.oneLine ? "none" : "vertical",
          lineHeight: 1.6,
        }}
      />
      {f.charCount ? <p style={{ fontSize: 12, color: "#aaa", marginTop: 4 }}>{(value || "").length} characters</p> : null}
      {meter ? <WordCount id={fieldId + "-words"} fieldId={f.id} meter={meter} ringed={showRing} /> : null}
    </div>
  );
}

/* The count under a box. The words and the glyph carry the state on their own,
   so the outline's colour is never the only thing saying it: someone who cannot
   tell the red from the green reads "9 more to go" and a check mark instead.
   Text stays one neutral colour for the same reason the outline is solved to a
   contrast ratio, since an amber sentence on pale green would fail 4.5:1. */
function WordCount({ id, fieldId, meter: m, ringed }) {
  let note = "";
  let glyph = "";
  if (m.state === "short") { note = m.remaining + " more to go"; glyph = "○"; }
  else if (m.state === "met") { note = "enough to write from"; glyph = "✓"; }
  else if (m.state === "gold") { note = "plenty to write from"; glyph = "★"; }
  const label = m.state === "optional" ? m.count + " words" : m.count + " / " + m.min + " words";
  return (
    <p
      id={id}
      data-word-count={fieldId}
      data-state={m.state}
      aria-live="polite"
      style={{ fontSize: 12, color: "#5a6b4a", marginTop: 5, display: "flex", gap: 8, alignItems: "baseline" }}
    >
      <span>{label}</span>
      {note ? (
        <span style={{ fontWeight: 600 }}>
          <span aria-hidden="true" style={{ color: ringed ? m.color : "#5a6b4a", marginRight: 4 }}>{glyph}</span>
          {note}
        </span>
      ) : null}
    </p>
  );
}

/* The bar that fills as the intake does. It is the same thin shape whether the
   technician is at 3 words or 65, sticks to the bottom of the viewport so it is
   in sight while she types in a box far from the button, and says in words what
   it shows in colour. role=progressbar carries the figure to a screen reader. */
function ReadyBar({ reading: r }) {
  const pct = Math.round(r.progress * 100);
  const word = r.remaining === 1 ? "word" : "words";
  return (
    <div
      data-ready-bar
      data-ready={r.ready ? "true" : "false"}
      style={{
        position: "sticky", bottom: 0, zIndex: 5, margin: "0 -2px 14px", padding: "8px 2px 6px",
        background: "linear-gradient(to bottom, rgba(255,255,255,0), #fff 40%)",
      }}
    >
      <div
        role="progressbar"
        aria-label="Words entered toward the minimum"
        aria-valuemin={0}
        aria-valuemax={r.total}
        aria-valuenow={r.filled}
        style={{ height: 6, borderRadius: 999, background: "#e3e9da", overflow: "hidden" }}
      >
        <div
          data-ready-fill
          style={{ width: pct + "%", height: "100%", background: r.color, borderRadius: 999, transition: "width .25s ease, background .25s ease" }}
        />
      </div>
      <p aria-live="polite" style={{ fontSize: 12, color: "#5a6b4a", marginTop: 5, display: "flex", justifyContent: "space-between", gap: 8 }}>
        <span style={{ fontWeight: 600 }}>
          {r.ready ? "Ready to generate" : r.remaining + " more " + word + " to go"}
        </span>
        <span>{r.filled} / {r.total} words</span>
      </p>
    </div>
  );
}

/* ── House rules ──────────────────────────────────────────────────────────
   Documentation standards that hold for every clinician regardless of personal
   style. They are shown, not hidden, because the point is that staff can see
   what the tool is holding them to - and because most of them are things the
   author is responsible for whether or not a tool is involved.

   Rules 2-5 are also written into each tool's system prompt; rule 1 is about
   what the technician types in, which no prompt can enforce. */
const ADMIN_STYLE_RULES = [
  { rule: "Removes PHI and PII from non-secure communications.", authorOnly: true },
  { rule: "Avoids interpretation and causal attribution, and prefers objective, observable statements." },
  { rule: "Limits unnecessary ABA jargon." },
  { rule: "Explains all acronyms on first use - e.g. Augmentative and Alternative Communication (AAC), Functional Communication Training (FCT)." },
  { rule: "Attributes reinforcement to a behavior and not an individual - e.g. “Functional requests were reinforced during session.”" },
];

function HouseRules() {
  const [open, setOpen] = React.useState(false);
  return (
    <div style={{ marginBottom: 20, borderRadius: 10, border: "1px solid #c0d4a8", background: "#f7fbf3", overflow: "hidden" }}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        style={{
          width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between",
          gap: 12, padding: "11px 16px", border: "none", background: "transparent", cursor: "pointer",
          fontFamily: "inherit", fontSize: 13.5, fontWeight: 700, color: "#374528", textAlign: "left",
        }}
      >
        <span>Documentation standards this tool writes to</span>
        <span aria-hidden="true" style={{ color: "#7a9460", fontSize: 12 }}>{open ? "▴" : "▾"}</span>
      </button>
      {open && (
        <ul style={{ margin: 0, padding: "0 16px 14px 34px", display: "grid", gap: 6 }}>
          {ADMIN_STYLE_RULES.map((r, i) => (
            <li key={i} style={{ fontSize: 12.8, color: "#41502c", lineHeight: 1.55 }}>
              {r.rule}
              {r.authorOnly ? <span style={{ color: "#7a9460" }}> (yours to enforce - the tool scrubs what it can, but it only sees what you type)</span> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* The learned style card lives on the profile page, not here.
 *
 * This is a clinical surface: a technician is on it to file a note, and a panel
 * inviting them to inspect and tune how the tool writes is a distraction from
 * that. The learning still happens here -- every revision and manual edit is
 * measured -- and the card is still fetched, because the block it produces goes
 * into the prompt. Only the viewing and tuning UI moves.
 *
 * That UI belongs on a separate, password-gated profile page, built next phase.
 * The component written for it is in git at c3fc75be if it is useful there;
 * NotesGate.styleCard.mute() is already wired and tested for it. */

// Read-only rows echoing quick-pick answers the model must not infer, so the BT
// can tick the matching EHR boxes without scrolling back up to the form.
function FactRows({ rows, output, values }) {
  return (
    <div style={{ fontSize: 13.5, color: "#2d3a1f", lineHeight: 1.8 }}>
      {(rows || []).map((r) => (
        <div key={r.id}>{r.label}: <strong>{factRowValue(r, output, values)}</strong></div>
      ))}
    </div>
  );
}

// Floating note-freshness countdown. Fixed top-right, out of the way; shows the
// warm-window remaining (mm:ss) after a note is generated and resets on each turn.
// Hover (desktop) or tap (mobile) reveals why prompt edits are best made in time.
// "Nothing happens" at zero - it just rests muted; revisions still work.
function CacheTimer({ remaining }) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef(null);

  React.useEffect(() => {
    if (!open) return;
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const expired = remaining <= 0;
  const low = !expired && remaining <= CACHE_LOW_S;
  const state = expired ? "expired" : (low ? "low" : "ok");
  const mmss = Math.floor(remaining / 60) + ":" + String(remaining % 60).padStart(2, "0");

  return (
    <div ref={ref} className={"cache-timer state-" + state + (open ? " open" : "")}>
      <button
        type="button"
        className="cache-timer-pill"
        aria-label={"Revision timer: " + (expired ? "expired" : mmss + " remaining")}
        aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}
      >
        <span className="cache-timer-dot" aria-hidden="true" />
        <span className="cache-timer-time">{expired ? "0:00" : mmss}</span>
      </button>
      <span className="cache-timer-bubble" role="tooltip">
        {expired
          ? <React.Fragment>Quick-revision window expired.<br />The next revision is slower.</React.Fragment>
          : <React.Fragment>Revisions are fastest within 5 minutes of the last generation.<br />Each revision resets the timer.</React.Fragment>}
      </span>
    </div>
  );
}

// Read-only checklist mirroring a real-form checkbox group: full option list with
// AI-suggested options ticked (and bolded). single=true renders radio-style.
/* A suggested set of EHR ticks.
 *
 * `single` sections show ONLY the suggested answer, not the alternatives. The
 * tool is guessing one value from free text, and listing the two it rejected at
 * equal weight invites the technician to read them as a menu the tool is
 * offering rather than as a hypothesis it formed. The line underneath says
 * plainly that it is a guess and theirs to overrule. Multi-select sections still
 * show the whole list, because there "not ticked" is itself information they
 * need to check against the session. */
function Checklist({ options, selected, single = false, sectionId: sid }) {
  const sel = single ? (selected ? [selected] : []) : (Array.isArray(selected) ? selected : []);

  if (single) {
    const answer = sel[0];
    if (!answer) {
      return <p style={{ fontSize: 13, color: "#9aab86", fontStyle: "italic", margin: 0 }}>Nothing suggested - choose from your EHR form.</p>;
    }
    // The wrapper and the note carry class names so a compact section can lay
    // the answer and its caveat on one line instead of stacking them.
    return (
      <div className="compact-body">
        <div style={{ display: "flex", alignItems: "flex-start", gap: 9 }}>
          <span aria-hidden="true" style={{
            flexShrink: 0, marginTop: 2, width: 16, height: 16, borderRadius: "50%",
            border: "1.5px solid #374528", background: "#374528", color: "white",
            fontSize: 11, fontWeight: 700, lineHeight: "14px", textAlign: "center",
          }}>✓</span>
          {/* data-single-answer is how the note bench (scripts/bench) reads the
              pick back off the card without depending on its styling. */}
          <span data-single-answer={answer} style={{ fontSize: 13.5, lineHeight: 1.45, color: "#2d3a1f", fontWeight: 600 }}>{answer}</span>
        </div>
        <p className="section-note" style={{ fontSize: 11.5, color: "#8a9678", margin: "7px 0 0", lineHeight: 1.5 }}>
          Suggested from the intake.<br />
          Verify against the session before selecting on the form.
        </p>
      </div>
    );
  }

  return (
    <div data-section-id={sid} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", columnGap: 14, rowGap: 4 }}>
      {options.map((label) => {
        const on = sel.includes(label);
        return (
          <div key={label} data-option={sid ? label : undefined} data-on={sid ? (on ? "1" : "0") : undefined}
            style={{ display: "flex", alignItems: "flex-start", gap: 7 }}>
            <span aria-hidden="true" style={{
              flexShrink: 0, marginTop: 1, width: 15, height: 15, borderRadius: 4,
              border: on ? "1.5px solid #374528" : "1.5px solid #c0d4a8",
              background: on ? "#374528" : "white", color: "white",
              fontSize: 11, fontWeight: 700, lineHeight: "13px", textAlign: "center",
            }}>{on ? "✓" : ""}</span>
            <span style={{ fontSize: 12.5, lineHeight: 1.4, color: on ? "#2d3a1f" : "#9aab86", fontWeight: on ? 600 : 400 }}>{label}</span>
          </div>
        );
      })}
    </div>
  );
}

// Editable Goal/Progress/Next-Steps rows matching the EHR's 3-column grid.
// Each cell has its own copy affordance because the EHR has separate boxes.
/* `flagged` holds the rows whose name in `checkColumn` the intake never named
   (see goalFlags in the engine). Such a row is edged in the claim-warning tone
   and carries one line under it saying so, with a Confirm button. The name
   itself is never touched here: correcting it is an edit to the cell, and an
   edit re-checks it. */
const GOAL_FLAG = { fg: "#9b1c1c", bg: "#fdf0ef", edge: "#eec4c0" };

// How long the live goal swap waits after the last toggle, how long a leaving
// row fades, and how long a new row keeps its entrance class.
const GOAL_SWAP_PAUSE_MS = 1200;
const GOAL_FADE_MS = 200;
const GOAL_ENTER_MS = 600;

/* The element to hold still across a goal swap: the grid top while it is on
   screen; otherwise, of the rows that are staying and the sections below the
   grid, the one with the most of itself on screen (the first, on a tie). That
   keeps a technician reading the sections below the grid where they were even
   when the tail of a row peeks in at the top edge. Returns null when nothing
   on screen can move. */
function pickGoalAnchor(leavingKeys) {
  const vh = window.innerHeight || 0;
  const strip = document.querySelector("[data-testid='goal-picker']");
  if (strip) {
    const top = strip.getBoundingClientRect().top;
    if (top >= 0 && top < vh) return { el: strip, top };
  }
  const rows = Array.from(document.querySelectorAll("[data-goal-key]"))
    .filter((el) => leavingKeys.indexOf(el.getAttribute("data-goal-key")) === -1);
  const card = document.querySelector("[data-section-key='goalsAnalyzed']");
  const below = card
    ? Array.from(document.querySelectorAll("[data-section-key]"))
      .filter((c) => !card.contains(c) && (card.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING))
    : [];
  let best = null;
  rows.concat(below).forEach((el) => {
    const r = el.getBoundingClientRect();
    const shown = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    if (shown > 0 && (!best || shown > best.shown)) best = { el, top: r.top, shown };
  });
  return best ? { el: best.el, top: best.top } : null;
}

function GoalsTable({ columns, rows, onChange, onCopyCell, copiedId, idPrefix, checkColumn, flagged, onConfirm, rowKeys, leaving, entering, onReorder, orderLearned, onResetOrder }) {
  const list = Array.isArray(rows) ? rows : [];
  const keys = rowKeys || list.map((_, i) => String(i));
  const canMove = !!onReorder && list.length > 1;
  /* A drag in progress: { key, order, origin, kbd, mids }. The ref mirrors the
     state so the pointer handlers, which fire faster than renders, never read a
     stale copy and so a release reported twice (pointerup, then lostpointercapture)
     only counts once. */
  const [drag, setDrag] = React.useState(null);
  const dragRef = React.useRef(null);
  const [say, setSay] = React.useState("");
  const wrapRef = React.useRef(null);
  const put = (d) => { dragRef.current = d; setDrag(d); };

  const shownKeys = drag && drag.order.length === keys.length ? drag.order : keys;
  const view = shownKeys.map((k) => keys.indexOf(k)).filter((i) => i !== -1);
  const place = view.length === list.length ? view : list.map((_, i) => i);

  // After a keyboard move React may have re-inserted the handle, which drops
  // focus; put it back so the next arrow press lands.
  React.useLayoutEffect(() => {
    if (!drag || !drag.kbd || !wrapRef.current) return;
    const el = Array.from(wrapRef.current.querySelectorAll("[data-goal-handle]"))
      .find((h) => h.getAttribute("data-goal-handle") === drag.key);
    if (el && document.activeElement !== el) el.focus();
  }, [drag && drag.order.join("|")]);

  const labelOf = (k) => {
    const r = list[keys.indexOf(k)];
    return (r && r.goal) || "this goal";
  };
  const finish = (commit) => {
    const d = dragRef.current;
    if (!d) return;
    put(null);
    const at = d.order.indexOf(d.key) + 1;
    if (!commit) {
      setSay(`Cancelled. ${labelOf(d.key)} is back at position ${d.origin.indexOf(d.key) + 1} of ${d.order.length}.`);
      return;
    }
    if (d.order.join("|") !== d.origin.join("|")) onReorder(d.order, d.key);
    setSay(`Dropped ${labelOf(d.key)} at position ${at} of ${d.order.length}.`);
  };
  const begin = (k, kbd) => {
    const mids = kbd || !wrapRef.current ? [] : Array.from(wrapRef.current.querySelectorAll("[data-goal-key]"))
      .filter((el) => el.getAttribute("data-goal-key") !== k)
      .map((el) => { const r = el.getBoundingClientRect(); return r.top + window.scrollY + r.height / 2; });
    put({ key: k, order: keys.slice(), origin: keys.slice(), kbd, mids });
    if (kbd) setSay(`Picked up ${labelOf(k)}, position ${keys.indexOf(k) + 1} of ${keys.length}. Arrow keys move it, Space drops it, Escape cancels.`);
  };
  const moveTo = (d, at) => {
    const rest = d.order.filter((x) => x !== d.key);
    const order = [...rest.slice(0, at), d.key, ...rest.slice(at)];
    if (order.join("|") === d.order.join("|")) return;
    put({ ...d, order });
    if (d.kbd) setSay(`${labelOf(d.key)}, position ${order.indexOf(d.key) + 1} of ${order.length}.`);
  };
  /* A pointer drag listens on the window rather than capturing the pointer:
     reordering moves the handle's own DOM node, and a captured pointer is
     released when its element is re-inserted. */
  const latest = React.useRef(null);
  latest.current = { finish, moveTo };
  React.useEffect(() => {
    if (!drag || drag.kbd) return undefined;
    const move = (e) => {
      const d = dragRef.current;
      if (!d || d.kbd) return;
      const y = e.clientY + window.scrollY;
      latest.current.moveTo(d, d.mids.filter((m) => m < y).length);
    };
    const up = () => latest.current.finish(true);
    const cancel = () => latest.current.finish(false);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
    };
  }, [drag && drag.key, drag && drag.kbd]);
  const onHandleKey = (e, k) => {
    const d = dragRef.current;
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      if (!d) begin(k, true);
      else if (d.kbd) finish(true);
      return;
    }
    if (!d || !d.kbd) return;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      moveTo(d, Math.max(0, Math.min(d.order.length - 1, d.order.indexOf(d.key) + (e.key === "ArrowUp" ? -1 : 1))));
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    }
  };

  if (!list.length) {
    return <p style={{ fontSize: 13, color: "#9aab86", fontStyle: "italic" }}>No goals identified in the notes.</p>;
  }
  const flags = new Set(Array.isArray(flagged) ? flagged : []);
  const setCell = (ri, cid, val) => {
    const next = list.map((r, i) => (i === ri ? { ...r, [cid]: val } : r));
    onChange(next);
  };
  return (
    <div ref={wrapRef} style={{ display: "grid", gap: 10 }}>
      {place.map((ri) => {
        const row = list[ri];
        const k = keys[ri];
        return (
          <div
            key={k}
            data-goal-row={ri}
            data-goal-key={rowKeys ? k : undefined}
            className={(leaving && leaving.indexOf(rowKeys && k) !== -1 ? "gs-leaving" : "") + (entering && entering.indexOf(rowKeys && k) !== -1 ? " gs-entering" : "") + (drag && drag.key === k ? " gs-dragging" : "")}
            style={{ display: "flex", gap: 6, alignItems: "stretch" }}>
            {canMove && (
              <button
                type="button"
                data-goal-handle={k}
                className="gs-handle"
                aria-label={`Move ${(row && row.goal) || "goal"}. Press Space to pick up, arrow keys to move, Space to drop, Escape to cancel.`}
                title="Drag to reorder"
                onPointerDown={(e) => {
                  if (e.button) return;
                  e.preventDefault();
                  begin(k, false);
                }}
                onKeyDown={(e) => onHandleKey(e, k)}
              >
                <span aria-hidden="true">⋮⋮</span>
              </button>
            )}
            <div style={{ flex: 1, minWidth: 0, display: "grid", gap: 8, padding: 10, borderRadius: 8, border: `1px solid ${flags.has(ri) ? GOAL_FLAG.edge : "#ddecd0"}`, background: "white" }}>
              <div className="gs-cells">
                {columns.map((c) => {
                  const cellId = `${idPrefix}-r${ri}-${c.id}`;
                  return (
                    <div key={c.id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span style={{ fontSize: 11, fontWeight: 700, color: "#7a9460", textTransform: "uppercase", letterSpacing: "0.03em" }}>{c.label}</span>
                        {onCopyCell && (
                          <button onClick={() => onCopyCell(cellId, row[c.id] || "")} style={{ ...smallBtn, padding: "1px 8px", fontSize: 11 }}>
                            {copiedId === cellId ? "✓" : "Copy"}
                          </button>
                        )}
                      </div>
                      <textarea
                        value={row[c.id] || ""}
                        onChange={(e) => setCell(ri, c.id, e.target.value)}
                        aria-invalid={flags.has(ri) && c.id === checkColumn ? true : undefined}
                        style={{ width: "100%", minHeight: 66, padding: 8, borderRadius: 6, border: `1px solid ${flags.has(ri) && c.id === checkColumn ? GOAL_FLAG.edge : "#c0d4a8"}`, fontSize: 13, color: "#2d3a1f", lineHeight: 1.5, resize: "vertical", background: "#fafcf8" }}
                      />
                    </div>
                  );
                })}
              </div>
              {flags.has(ri) && (
                <p data-goal-unmatched={ri} role="status" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, margin: 0, fontSize: 12.5, color: GOAL_FLAG.fg, background: GOAL_FLAG.bg, border: `1px solid ${GOAL_FLAG.edge}`, borderRadius: 7, padding: "6px 10px", lineHeight: 1.5 }}>
                  <span style={{ flex: "1 1 220px" }}>⚠ This goal name is not in your notes. Correct it above, or confirm it if it is right.</span>
                  {onConfirm && (
                    <button data-goal-confirm={ri} onClick={() => onConfirm(row[checkColumn] || "")} style={{ ...smallBtn, padding: "2px 10px", fontSize: 12 }}>
                      Confirm
                    </button>
                  )}
                </p>
              )}
            </div>
          </div>
        );
      })}
      {canMove && (
        <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8, minHeight: 0 }}>
          <span data-goal-order-say="true" role="status" aria-live="polite" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" }}>{say}</span>
          {orderLearned && onResetOrder && (
            <button type="button" data-goal-order-reset="true" onClick={onResetOrder} style={{ ...smallBtn, padding: "2px 10px", fontSize: 11 }}>
              Reset order
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// One-line improvement note under a section - canonical wording from the tool's
// client-side catalog; the model only picked the code (plus a short specifier).
//
// THE CAP IS THREE, AND IT DESTROYS NOTHING. A section with nine findings used
// to render nine identical yellow boxes, which reaches a technician at the end
// of a shift the same way rendering none does: nobody reads to the bottom of
// that. The top three by the model's own rank are shown and the rest sit behind
// a disclosure, so the list is short enough to act on and nothing is lost.
//
// normalizeHints has already sorted the array by rank, so array order IS rank
// order here and this deliberately does not re-sort. One place decides the
// ordering.
const HINT_CAP = 3;

// kind decides how loudly a hint is drawn. blocks-claim is the only one that
// changes colour, because a funder rejecting the claim is a different kind of
// problem from the note reading thin, and a technician skimming should be able
// to tell those apart without reading either.
const HINT_TONE = {
  "blocks-claim": { fg: "#9b1c1c", bg: "#fdf0ef", edge: "#eec4c0", mark: "⚠" },
  thin: { fg: "#8a6d1a", bg: "#fdf6e0", edge: "#ecd9a0", mark: "💡" },
  register: { fg: "#4b5563", bg: "#f3f4f6", edge: "#e5e7eb", mark: "✎" },
};

function hintText(hint, catalog) {
  if (hint.code === "other") return hint.detail || "";
  const base = catalog[hint.code] || "";
  return base + (hint.detail ? ` - ${hint.detail}` : "");
}

function HintRow({ hint, catalog }) {
  const text = hintText(hint, catalog);
  if (!text) return null;
  const tone = HINT_TONE[hint.kind] || HINT_TONE.thin;
  return (
    <p
      data-hint-kind={hint.kind || "thin"}
      data-hint-rank={hint.rank === null || hint.rank === undefined ? undefined : String(hint.rank)}
      style={{ fontSize: 12.5, color: tone.fg, background: tone.bg, border: `1px solid ${tone.edge}`, borderRadius: 7, padding: "6px 10px", marginBottom: 4, lineHeight: 1.5 }}
    >
      {tone.mark} {text}
    </p>
  );
}

// Shared by the per-section notes and the whole-note block, so the cap and the
// disclosure behave identically in both rather than being written twice.
function HintList({ hints, catalog, testid }) {
  const [open, setOpen] = React.useState(false);
  // A hint whose catalog entry is empty renders nothing, so it must not count
  // against the cap or the disclosure would offer to reveal blank rows.
  const shown = (hints || []).filter((h) => hintText(h, catalog));
  if (!shown.length) return null;
  const top = shown.slice(0, HINT_CAP);
  const rest = shown.slice(HINT_CAP);
  return (
    <div style={{ marginTop: 8 }} data-testid={testid}>
      {top.map((h, i) => <HintRow key={`t${i}`} hint={h} catalog={catalog} />)}
      {open && rest.map((h, i) => <HintRow key={`r${i}`} hint={h} catalog={catalog} />)}
      {rest.length > 0 && (
        <button
          type="button"
          data-testid="hint-disclosure"
          onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
          style={{ fontSize: 11.5, color: "#5d6a4d", background: "none", border: "none", padding: "2px 2px 0", cursor: "pointer", textDecoration: "underline" }}
        >
          {open ? "Show fewer" : `${rest.length} more ${rest.length === 1 ? "note" : "notes"}`}
        </button>
      )}
    </div>
  );
}

function HintNotes({ hints, section, catalog }) {
  const id = sectionId(section);
  return <HintList hints={(hints || []).filter((h) => h.section === id)} catalog={catalog} testid={`hints-${id}`} />;
}

/* ── The design channel ───────────────────────────────────────────────────
   A hint says a block is thin. A design note says the opposite: the block is
   finished, and here is the call that was made in it. The two are different
   enough to look different, and they stack under the same card.

   Every proposal is ACCEPTED ALREADY. There is no tick to take it and nothing
   is pending, which is his ruling and the generous reading: the plan is
   complete the moment it is drafted, and a clinician who disagrees with a
   choice presses "another way" or simply types over it. Marking a block as the
   tool's work is a disclosure, never a request. */
function designFor(design, section) {
  const id = sectionId(section);
  return (design || []).find((d) => d.section === id) || null;
}

function DesignNote({ design, section, onAnotherWay, busy }) {
  const d = designFor(design, section);
  if (!d) return null;
  const id = sectionId(section);
  return (
    <div
      data-testid={`design-${id}`}
      style={{
        marginTop: 10, padding: "8px 11px", borderRadius: 7,
        background: "#fdf8ec", border: "1px solid #ecdcb8",
        fontSize: 12.5, color: "#6b5a2e", lineHeight: 1.55,
      }}
    >
      {d.choice && <div><strong style={{ color: "#7a5510" }}>Chose:</strong> {d.choice}</div>}
      {/* The lever is the whole reason a design note beats a silent block: it
          is written so a BCBA can tell at a glance whether it applies to their
          learner, which is the one thing the tool cannot know. */}
      {d.lever && <div style={{ marginTop: 3 }}><strong style={{ color: "#7a5510" }}>Change it if:</strong> {d.lever}</div>}
      {onAnotherWay && (
        <button
          data-testid={`another-way-${id}`}
          disabled={busy}
          onClick={(e) => { e.stopPropagation(); onAnotherWay(section, d); }}
          style={{
            ...smallBtn, marginTop: 7, borderColor: "#ecdcb8", color: "#7a5510",
            background: "white", opacity: busy ? 0.5 : 1, cursor: busy ? "default" : "pointer",
          }}
        >
          Another way
        </button>
      )}
    </div>
  );
}

/* WHERE THE PLAN DISAGREES WITH ITSELF, and the shape of it is the argument.
 *
 * This is not a validation error and it must never read as one. The commonest
 * real inconsistency in a program plan is a procedure NAMED one thing and
 * DESCRIBED as another, and when that happens there is frequently no wrong
 * side: "Most-to-Least" over a trial that starts independent is either a
 * mistyped direction or a prompt delay described correctly, and those are
 * different procedures a technician would run differently. Only the person who
 * wrote it knows which.
 *
 * So the readings are named as the real procedures they are, with what a
 * technician would actually do under each, and the clinician answers. Nothing
 * is picked for them and nothing is corrected behind them. */
const CONFLICT_LABEL = {
  label_vs_description: "Named one thing, described another",
  description_vs_description: "Two blocks describe different arrangements",
  undefined_level: "Used but never defined",
  figures: "Two figures disagree",
};

function ConflictPanel({ conflicts, onAnswer, busy }) {
  const list = conflicts || [];
  if (!list.length) return null;
  return (
    <div data-testid="conflicts" style={{ marginBottom: 18 }}>
      <div style={{ fontSize: 11, letterSpacing: ".07em", textTransform: "uppercase", color: "#7a5510", fontWeight: 700, marginBottom: 6 }}>
        Conflicts in the plan
      </div>
      {list.map((c) => (
        <div
          key={c.id}
          data-testid={`conflict-${c.id}`}
          style={{
            padding: "11px 13px", borderRadius: 8, marginBottom: 8,
            background: "#fdf8ec", border: "1px solid #ecdcb8",
          }}
        >
          <div style={{ fontSize: 11.5, fontWeight: 700, color: "#a3803a", marginBottom: 4 }}>
            {CONFLICT_LABEL[c.kind] || CONFLICT_LABEL.label_vs_description}
          </div>
          <div style={{ fontSize: 13.5, color: "#4a3f22", lineHeight: 1.6, marginBottom: 8 }}>{c.question}</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {c.readings.map((r, i) => (
              <button
                key={i}
                data-testid={`conflict-${c.id}-reading-${i}`}
                disabled={busy}
                onClick={() => onAnswer && onAnswer(c, r)}
                title={r.consequence}
                style={{
                  ...smallBtn, borderColor: "#ecdcb8", color: "#5a4a1e", background: "white",
                  textAlign: "left", whiteSpace: "normal", maxWidth: 300,
                  opacity: busy ? 0.5 : 1, cursor: busy ? "default" : "pointer",
                }}
              >
                <span style={{ fontWeight: 700 }}>{r.name}</span>
                {r.consequence && (
                  <span style={{ display: "block", fontWeight: 400, color: "#7a6b45", marginTop: 2 }}>{r.consequence}</span>
                )}
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// Findings about the note as a whole. These have nowhere to live under a
// section heading, and filing them under the nearest one puts them somewhere
// they are not about, so they sit above the grid where the note starts.
function NoteHints({ hints, catalog }) {
  const whole = window.NoteToolsUtil ? window.NoteToolsUtil.HINT_WHOLE_NOTE : "note";
  const mine = (hints || []).filter((h) => h.section === whole);
  if (!mine.length) return null;
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ fontSize: 11, letterSpacing: ".07em", textTransform: "uppercase", color: "#7a9460", fontWeight: 700, marginBottom: 2 }}>
        About the whole note
      </div>
      <HintList hints={mine} catalog={catalog} testid="hints-note" />
    </div>
  );
}


/* THE REGISTER FINDINGS ARE THE POINT, and they are the thing the catalog has
   no code for. Each one quotes the clinician's own sentence back and says what
   it claims that nobody watched happen, then offers the replacement. That is
   why the quote is drawn rather than summarised: "you wrote X" is checkable
   where "watch your mentalism" is advice.

   THREE THINGS HE RULED ON 2026-09-02, reading five of these stacked above his
   own note. Take them together or the row grows back.

   NO KEEPS. They were drawn on the reasoning that a sentence the expert passed
   is information about the reading. His verdict: "'Fine as written' is not
   helpful." A list that mixes what to change with what not to change is read
   twice to find the first thing to do, and the prompt no longer asks for them
   either, so this filter is the second of two doors.

   ONE LINE, NOT A BOX. Each finding was a bordered card carrying the quote, the
   reason and the replacement on three separate rows. It is now the quote and
   the replacement on one flowing line with a left rule, and the reason behind a
   word. His rule for it: "reduce the friction from deficit to remedy."

   COLLAPSED BY DEFAULT, which is the only thing that actually bounds the cost.
   "This is almost a full page of corrections before they see any note ... does
   not minimize the vertical space the expert injects into the tool. Opposite."
   Five compact rows are still five rows, so what sits above the note now is one
   line carrying the count, and the stack opens on a click. */
const REGISTER_ACTION_LABEL = {
  reframe: "rewrite",
  ask: "ask",
  remove: "cut",
};

// A keep is dropped here and not asked for upstream. An empty quote never had a
// finding in it: the row is built entirely out of the clinician's own words.
function registerShown(register) {
  return (register || []).filter(
    (r) => r && String(r.quote || "").trim() && (r.action || "ask") !== "keep",
  );
}

/* ONE CLICK WHERE A REWRITE USED TO BE.
 *
 * His idea on 2026-09-02, reading a finding that told him "he wanted attention"
 * is a function claim: the tool could ask whether he wrote it because attention
 * came after the behavior, or because attention was missing before it, or both,
 * or something else he types. Four answers, and each one settles which section
 * the resulting sentence belongs in.
 *
 * function-claim.js decides whether a finding gets this and what the chips say.
 * A finding it does not recognise renders exactly as it did before, which is
 * the whole reason the detection sits behind a mentalistic frame rather than
 * firing on every finding.
 *
 * The row grows by ONE line and only while it is unanswered. He read five
 * stacked findings and called them "almost a full page of corrections before
 * they see any note", so a control that adds a paragraph here would cost more
 * than the retyping it saves. */
function ClaimQuestion({ quote, answer, onAnswer, busy }) {
  const [pencil, setPencil] = React.useState(false);
  const [detail, setDetail] = React.useState("");
  const claim = window.FunctionClaim ? FunctionClaim.read(quote) : null;
  if (!claim) return null;

  if (answer) {
    return (
      <div data-testid="claim-answered" data-claim-answer={answer} style={{ marginTop: 3, fontSize: 12, color: "#5d6a4d" }}>
        Answered: {FunctionClaim.saidFor(claim, answer, "") || "in your own words."}
      </div>
    );
  }

  const chip = {
    fontSize: 11.5, borderRadius: 999, padding: "2px 9px", marginRight: 5,
    border: "1px solid #ddecd0", background: "white", color: "#374528",
    cursor: busy ? "default" : "pointer", opacity: busy ? 0.5 : 1,
  };

  return (
    <div data-testid="claim-question" data-claim-kind={claim.kind} style={{ marginTop: 4, fontSize: 12 }}>
      <span style={{ color: "#7a9460", marginRight: 6 }}>Observed/Observable behavior:</span>
      {FunctionClaim.optionsFor(claim).map((o) => (
        <button
          key={o.id}
          type="button"
          disabled={busy}
          data-testid={`claim-option-${o.id}`}
          onClick={(e) => {
            e.stopPropagation();
            if (o.pencil) { setPencil(true); return; }
            onAnswer(quote, o.id, "");
          }}
          style={chip}
        >
          {o.label}
        </button>
      ))}
      {pencil && (
        <div style={{ marginTop: 5, display: "flex", gap: 6 }}>
          <input
            data-testid="claim-detail"
            value={detail}
            autoFocus
            placeholder="Observed/Observable behavior:"
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setDetail(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && detail.trim()) { e.preventDefault(); onAnswer(quote, "other", detail.trim()); } }}
            style={{ flex: 1, fontSize: 12, padding: "4px 8px", borderRadius: 6, border: "1px solid #ddecd0" }}
          />
          <button
            type="button"
            disabled={busy || !detail.trim()}
            data-testid="claim-detail-send"
            onClick={(e) => { e.stopPropagation(); onAnswer(quote, "other", detail.trim()); }}
            style={{ ...chip, marginRight: 0, opacity: busy || !detail.trim() ? 0.5 : 1 }}
          >
            Send
          </button>
        </div>
      )}
    </div>
  );
}
// The panel asks a claim with these same one-click answers (expert-questions.js).
window.ClaimQuestion = ClaimQuestion;

function RegisterFinding({ finding, answer, onAnswer, busy }) {
  const [showWhy, setShowWhy] = React.useState(false);
  const quote = String(finding.quote || "").trim();
  if (!quote) return null;
  const action = finding.action || "ask";
  const move = String(finding.move || "").trim();
  const why = String(finding.why || "").trim();
  return (
    <div
      data-testid="expert-register-row"
      data-register-action={action}
      style={{ fontSize: 12.5, borderLeft: "2px solid #d9ded1", paddingLeft: 9, marginBottom: 6, lineHeight: 1.5, color: "#374151" }}
    >
      <span style={{ fontSize: 10, letterSpacing: ".08em", textTransform: "uppercase", fontWeight: 700, opacity: 0.6, marginRight: 6 }}>
        {REGISTER_ACTION_LABEL[action] || action}
      </span>
      <span style={{ fontStyle: "italic", opacity: 0.78 }}>“{quote}”</span>
      {move ? <span style={{ color: "#374528", fontWeight: 600 }}> → {move}</span> : null}
      {/* Shown, never applied (the pass on #337): the move takes a stop as
          given that the notes deny. */}
      {finding.assumes ? <span className="expert-assumes" data-expert-assumes="1">{finding.assumes}</span> : null}
      {why ? (
        <button
          type="button"
          data-testid="expert-register-why"
          onClick={(e) => { e.stopPropagation(); setShowWhy(!showWhy); }}
          style={{ marginLeft: 6, fontSize: 11.5, color: "#6b7280", background: "none", border: "none", padding: 0, cursor: "pointer", textDecoration: "underline" }}
        >
          {showWhy ? "less" : "why"}
        </button>
      ) : null}
      {showWhy ? <div style={{ marginTop: 2, opacity: 0.85 }}>{why}</div> : null}
      {/* THE WIRE QUOTE, not the one above it. The row displays the clinician's
          own word and the model is answered with the token, which is the whole
          reason expertForReader carries both. */}
      {onAnswer ? <ClaimQuestion quote={finding.quoteForModel || quote} answer={answer} onAnswer={onAnswer} busy={busy} /> : null}
    </div>
  );
}

/* One line above the note whatever the expert found, and the stack behind it. */
function RegisterStack({ findings, answers, onAnswer, busy }) {
  const [open, setOpen] = React.useState(false);
  const n = findings.length;
  return (
    <div style={{ marginBottom: 8 }} data-testid="expert-register" data-register-open={open ? "1" : "0"}>
      <button
        type="button"
        data-testid="expert-register-toggle"
        onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
        style={{ fontSize: 12, color: "#5d6a4d", background: "none", border: "none", padding: "0 0 4px", cursor: "pointer", textDecoration: "underline" }}
      >
        {n} phrase{n === 1 ? "" : "s"} to reword{open ? " - hide" : " - show"}
      </button>
      {open && findings.map((r, i) => (
        <RegisterFinding
          key={i}
          finding={r}
          answer={(answers || {})[String(r.quoteForModel || r.quote || "").trim()]}
          onAnswer={onAnswer}
          busy={busy}
        />
      ))}
    </div>
  );
}

/* Abbreviations, and what the expert took each one to mean. A resolved reading
   is a reading aid; an ambiguous or unknown one is a warning, because the whole
   draft downstream was written on that guess. */
const TERM_STATUS_LABEL = { resolved: "read as", ambiguous: "ambiguous", unknown: "not recognized" };

function TermFinding({ finding }) {
  const token = String(finding.token || "").trim();
  if (!token) return null;
  const status = finding.status || "unknown";
  const warn = status !== "resolved";
  return (
    <span
      data-testid="expert-term"
      data-term-status={status}
      title={finding.why || ""}
      style={{ display: "inline-block", fontSize: 12, borderRadius: 6, padding: "3px 8px", marginRight: 6, marginBottom: 5, border: `1px solid ${warn ? "#ecd9a0" : "#ddecd0"}`, background: warn ? "#fdf6e0" : "#f7fbf3", color: warn ? "#8a6d1a" : "#3f5130" }}
    >
      <strong>{token}</strong>
      {finding.reading ? ` ${TERM_STATUS_LABEL[status] || status} ${finding.reading}` : ` - ${TERM_STATUS_LABEL[status] || status}`}
    </span>
  );
}

/* GIVING THE CLINICIAN THEIR OWN WORD BACK IN THEIR OWN QUOTE.
 *
 * A register finding's `quote` is the clinician's own sentence by contract, and
 * the expert read a de-identified intake, so the sentence comes back with
 * whatever the scrub put in it. He read one on 2026-09-02: he typed "Happy at
 * session start", the name dictionary took Happy for a first name, and the
 * finding quoted back "Client at session start", about a swap nothing on the
 * page mentioned.
 *
 * The quote carries their word again. This row used to print a caption naming
 * the swap instead, which was the best that could be done while a role token was
 * the bare word "Client"; NotesScrub.rehydrate sets out at length why the
 * substitution is safe now and was not then, and the short version is that the
 * token is [CLIENT] (or, in a draft saved before 2026-09-28, "Client--1") and
 * no model writes that on its own account.
 *
 * Opaque tokens need nothing here - restoreOutput already round-trips them, and
 * that runs before this does.
 *
 * `move` IS LEFT ALONE. It is a replacement sentence for the note, so it has to
 * agree with the note rather than with the intake.
 *
 * AND THE DE-IDENTIFIED QUOTE IS KEPT, under `quoteForModel`, because the
 * rehydrated one must never leave the browser. Answering a function-claim
 * question sends the quote back to the model in the prompt, deliberately
 * unscrubbed, on the standing premise that a quote of the intake has already
 * been through the scrub. Rehydrating in place would have quietly falsified that
 * premise and put a real client's name on the wire on the first click. So the
 * row displays one string and sends the other, and every caller that reaches the
 * model takes `quoteForModel`. */
function expertForReader(found, map) {
  if (!found || !window.NotesScrub || !NotesScrub.rehydrate) return found;
  return {
    ...found,
    register: (found.register || []).map((r) => {
      const wire = String(r.quote || "");
      return { ...r, quote: NotesScrub.rehydrate(wire, map), quoteForModel: wire };
    }),
  };
}

/* The expert's "nothing here": one small mark, named for a screen reader and
   on hover, in the expert's own green. */
function ExpertCheck({ testid, label }) {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-testid={testid}
      style={{ display: "inline-block", fontSize: 14, fontWeight: 700, color: "#7a9460", lineHeight: 1 }}
    >
      {"\u2713"}
    </span>
  );
}

/* Everything the expert found that is not about one section: the abbreviations
   it resolved, the sentences it read as claims, and its whole-note asks. It
   sits above the grid for the same reason NoteHints does - filing a whole-note
   finding under the nearest heading puts it somewhere it is not about.

   IT ALSO DRAWS ITS OWN FAILURES, which is the difference between a second
   opinion and a decoration. A pass that was asked for and did not arrive says
   so, because an empty panel and a broken call look identical from the outside
   and only one of them means "nothing to report". */
function ExpertReading({ expert, claimAnswers, onClaimAnswer, busy }) {
  if (!expert) return null;

  const head = (
    <div style={{ fontSize: 11, letterSpacing: ".07em", textTransform: "uppercase", color: "#7a9460", fontWeight: 700, marginBottom: 4 }}>
      Expert review of intake
    </div>
  );

  if (expert.status === "running") {
    return (
      <div style={{ marginBottom: 16 }} data-testid="expert-reading">
        {head}
        <p style={{ fontSize: 12.5, color: "#7a9460", lineHeight: 1.5 }} data-testid="expert-running">
          Expert review in progress.<br />
          The note is complete without it.
        </p>
      </div>
    );
  }

  /* A reading without its findings list is a broken call, never a clean
     pass (the late hold on #328, finding 3). NotesGate.expertPass already
     returns null for one; this keeps the mark from ever standing in for it. */
  if (expert.status === "failed" || (expert.status === "done" && !Array.isArray(expert.hints))) {
    return (
      <div style={{ marginBottom: 16 }} data-testid="expert-reading">
        {head}
        <p style={{ fontSize: 12.5, color: "#8a6d1a", lineHeight: 1.5 }} data-testid="expert-failed">
          Expert review failed.<br />
          The note is unchanged.
        </p>
      </div>
    );
  }

  /* NOTHING TO FIX IS A CHECK MARK (issue #119, his ruling of 2026-10-09):
     "what is the use in the expert saying 'this is good' to me? It just
     wastes space." The rule is ExpertPraise.nothingToChange. The mark still
     answers the question the failed state exists for: a pass that ran and
     found nothing reads differently from one that broke. */
  if (window.ExpertPraise && ExpertPraise.nothingToChange(expert)) {
    return (
      <div style={{ marginBottom: 8, lineHeight: 1 }} data-testid="expert-reading">
        <ExpertCheck testid="expert-clear" label="Expert: nothing to change" />
      </div>
    );
  }

  // The expert's asks and its claim questions are asked in the NoMe panel
  // (expert-questions.js, his ruling of 2026-10-04), so this block keeps what
  // is not a question: the abbreviation readings and the phrases to reword.
  const register = registerShown(expert.register);
  const terms = expert.terms || [];

  return (
    <div style={{ marginBottom: 16 }} data-testid="expert-reading">
      {head}
      {terms.length > 0 && (
        <div style={{ marginBottom: 8 }} data-testid="expert-terms">
          {terms.map((t, i) => <TermFinding key={i} finding={t} />)}
        </div>
      )}
      {register.length > 0 ? (
        <RegisterStack findings={register} answers={claimAnswers} onAnswer={null} busy={busy} />
      ) : (
        /* Finding nothing is a result, and the panel has to agree or a clean
           note reads as a broken call. A mark rather than a sentence since
           issue #119: the sentence was the expert saying "this is good". */
        <div style={{ marginBottom: 8, lineHeight: 1 }}>
          <ExpertCheck testid="expert-register-empty" label="Expert: no unobserved claims" />
        </div>
      )}
      {expert.hintsDropped ? (
        <p style={{ fontSize: 11.5, color: "#7a9460", marginTop: 6 }} data-testid="expert-dropped">
          {expert.hintsDropped} lower-ranked finding{expert.hintsDropped === 1 ? "" : "s"} not shown.
        </p>
      ) : null}
      {/* Pollux's hold on #328, finding 3: what the #118 check tagged is
          counted here too, so it is seen even with the phrases folded. */}
      {expert.unresolvedTagged ? (
        <p style={{ fontSize: 11.5, color: "#8a6d1a", marginTop: 6 }} data-testid="expert-unresolved-tagged">
          {expert.unresolvedTagged} finding{expert.unresolvedTagged === 1 ? "" : "s"} {expert.unresolvedTagged === 1 ? "assumes" : "assume"} a behavior stopped that the notes say did not, and {expert.unresolvedTagged === 1 ? "is" : "are"} tagged.
        </p>
      ) : null}
    </div>
  );
}

/* ── App ──────────────────────────────────────────────────────────────── */

/* WHERE A TOKEN'S MEANING LIVES.
 *
 * [[T3]] is a number, not a word. What makes it restorable is the ledger that
 * says 3 was "Play-Doh", and until now that ledger lived in one React ref and
 * died with the page - so a reload, a crash, or a closed tab turned every
 * opaque token in the note into a permanent [T3]. That is what put fourteen of
 * them in a signed sup note on 2026-09-09 with no way back.
 *
 * The ledger now rides the draft's own storage under a sibling key. It inherits
 * every protection the draft already has, which is the point of putting it
 * there rather than inventing a second store: the same non-extractable AES-GCM
 * key, the same 12-hour hard TTL, the same wipe on logout.
 *
 * AND NO MORE THAN THE DRAFT. The ledger holds the clinician's original words,
 * which is the same class of data as the draft itself, so it gets the draft's
 * lifetime exactly. Keeping it longer to make an older note recoverable would
 * be extending PHI retention to buy convenience, and that trade is not ours.
 *
 * The token stays SHORT on the wire. Carrying the word inside the token - a
 * cipher payload the page could decode without any ledger - fails on the bug
 * this system just shipped a fix for: the model rewrote [[T3]] as [T3], and a
 * long payload gets mangled more than a short one, not less. It also puts a
 * reversible copy of a possibly-real name in front of the model, which is the
 * one thing the scrub exists to prevent. So the tag goes on the wire and the
 * meaning stays on the device.
 */
function scrubMapKey(toolId) { return toolId + "::map"; }

/* Where an earlier build of the put-back table saved its words. Nothing writes
   here now (his ruling of 2026-10-02, see the table below); the key is kept so
   the page can delete any record that build left behind. */
function putBackKey(toolId) { return toolId + "::putback"; }

// One shared empty table, so a tool with no words keeps a stable identity and
// the memo that reads it does not recompute on every render.
const NO_WORDS = Object.freeze({});

/* Copy marks live under their own sibling key for the same reason the scrub
   ledger does: they belong to the note, they have to survive a reload, and they
   must not ride inside the values object that every tool's migrateDraft touches.

   A mark is {h, at}: a 32-bit hash of the text that went to the clipboard, and
   when it went. Never the text. The strip only ever asks whether the section
   still matches what was pasted, so the prose itself buys nothing and storing it
   would put a second copy of the note in local storage beside the draft. */
function copyMarksKey(toolId) { return toolId + "::copied"; }

function freshSession(tool) {
  const saved = (window.NotesGate && NotesGate.draft.load(tool.id)) || {};
  const savedMap = (window.NotesGate && NotesGate.draft.load(scrubMapKey(tool.id))) || [];
  const migrated = tool.migrateDraft ? tool.migrateDraft(saved) : saved;
  const values = {};
  tool.inputs.forEach((f) => {
    // defaultValue lets a toggle start on the common answer rather than unset -
    // BT's place-of-service is "Home" for most sessions, and making every
    // technician pick it every time is friction for no information gain.
    const fallback = f.defaultValue !== undefined ? f.defaultValue : null;
    if (f.type === "toggle") values[f.id] = migrated[f.id] !== undefined && migrated[f.id] !== null ? migrated[f.id] : fallback;
    else values[f.id] = migrated[f.id] || "";
  });
  return {
    values,
    output: null,
    conversation: [],     // [{role, content}] - replayed each turn; prefix is server-cached
    promptText: "",
    scrubMap: Array.isArray(savedMap) ? savedMap : [], // [{name, token, identifier?}] - survives a reload
    wordsRevealed: false, // Generate was pressed while a box was short: show every outline
    error: "",
    lastCallAt: 0,
    proposal: null,        // pending revision, rendered as an inline diff
    expanded: [],
    /* The expert's second reading of the same intake, or null when it was never
       asked. {status:"running"} while the call is out, {status:"failed"} when
       it did not come back, and the findings themselves once it did. Held per
       session beside `output` and cleared with it, because a reading of the
       previous intake sitting next to a new note is worse than no reading. */
    expert: null,

    /* The corrections pass, and what the technician has done about it.
       `corrections` is what the pass changed, aligned against the draft it
       changed - null before it has run and after the marks are dismissed.
       `markState` is per-mark, keyed section:index, and holds only the
       decisions: everything not in it is accepted, which is the default and
       the reason a fresh note ships corrected without a click. */
    corrections: null,
    markState: {},
    /* What the technician has asked NoMe to change, not yet sent. Keyed the
       same way `markState` is, so an ask survives a re-render and dies with the
       note it was about.

       NEVER PERSISTED. It holds the technician's own words about a passage of a
       note, and raw note text is not stored anywhere in this tool.

       His ruling, 2026-09-20: the asks are queued in line under the section
       they are about, and the one Send lives in the Ask NoMe panel, so a note
       with three of them costs one turn rather than three. */
    askQueue: {},
    /* Wording the technician has taken out, across every pass on this note.
       His third ruling, 2026-09-20: a removal they took out stays out, and the
       next pass is told so. It has to outlive `markState`, because a send
       rebuilds the marks from scratch and the decision would otherwise be
       forgotten exactly when it is needed. */
    heldOut: [],
    /* The note as NoMe last wrote it, before the technician typed a word: the
       draft with the corrections pass applied, then whatever an accepted
       revision or an answered ask put in. Only NoMe writes it, so the retyped
       count can measure the technician's own typing against it and nothing
       else. A section still under marks is read off the marks instead, because
       an undo changes it without a keystroke. See retypeBaseline. */
    nomeText: null,
    /* The goal picker (sup only): candidates scored from the masked intake,
       the picks state from GoalPicks, the rows of dropped goals held with a
       stamp of the notes they were written from. Null until a draft lands. */
    goalPicker: null,

    // ── Assistant panel ──────────────────────────────────────────────────
    // What the clinician sees, which is not what the model sees: `conversation`
    // carries raw JSON both ways, `thread` carries the readable exchange.
    thread: [],            // [{role, kind, text}]
    annotation: null,      // {kind:"section"|"span", id, heading, text?}
    // What the technician answered on a function-claim finding, keyed by the
    // expert's own quote. Held so the control can show the answer back instead
    // of asking twice, and cleared with the rest of the session.
    claimAnswers: {},      // {"<quote>": "after"|"before"|"both"|"other"}
    /* The expert's questions in the panel (expert-questions.js): what is typed
       under each, by the row's key, and which keys were already sent, so an
       answered question leaves the panel. Cleared with the reading. */
    expertAnswers: {},
    expertSent: {},
    panelDraft: "",
    // One answer per question, keyed by its index, for the questions drawn on
    // the page beside the box they ask about. The panel's single draft is still
    // here and still works; this is what the floor plan collects into, and both
    // are spent by the same send.
    answerDrafts: {},      // {"<question index>": "what they typed"}
    // What the current draft was written from, scrubbed, and the goal names the
    // clinician has confirmed against it. Never persisted; see draftNote.
    draftIntake: "",
    goalConfirmed: {},     // {"<normalised goal name>": true}
    questions: null,       // triage questions awaiting an answer, or null
    readiness: null,       // 0-100 from triage; sets how long the skip stays locked
    pendingValues: null,   // scrubbed values held while triage runs
    // Answering two of three questions used to send the note to drafting with
    // the third still open. These carry the exchange across rounds so the next
    // pass can ask about what is genuinely still missing.
    bcbaOffer: "",         // a question for the BCBA the tool has offered to add
    ticketOffer: null,     // {note, target} feedback about the tool, offered as a stub
    ticketFiling: false,
    triageAnswers: "",     // everything they have answered so far, scrubbed
    triageRound: 0,        // rounds asked; capped so this cannot become an interrogation
    // Earlier rounds as the technician saw them, for the "N answered earlier"
    // chip: [{ round, pairs: [{ question, answers }] }]. Display only. The
    // model reads triageAnswers, the scrubbed copy; this one never leaves the
    // page and, like the questions it sits above, is never persisted.
    answeredRounds: [],
    // True once a Generate on this page load has landed a round or a draft.
    // The main button then reads Regenerate. Never persisted, and Clear builds
    // a fresh session, so a reload or a Clear puts it back to Generate Note.
    generated: false,
    // Candidate answers offered alongside this round's questions. Absent from
    // the map means accepted, which is the resting state: a technician who
    // reads them and generates keeps all of them.
    suggestState: {},      // {"<question>:<suggestion>": {reverted, text}}
    // Changes a revision made OUTSIDE the section that was clicked, which the
    // model was not confident belonged there. Held here rather than applied, so
    // nothing is lost and nothing lands where it was not asked for.
    routingAsks: null,     // [{id, heading, value, prev, why, ...}] or null

    /* ── The design channel ───────────────────────────────────────────────
       Only a tool that designs rather than transcribes fills these, which today
       is the SAP tool alone. Both are replaced whole on every turn rather than
       accumulated: a revision can settle a conflict as easily as it can raise
       one, and re-asking a question the clinician already answered is the
       failure that teaches somebody to stop reading the panel. */
    // One line per block the tool made a real choice about: what it chose, the
    // lever that would change it, and whether it was the tool's design or the
    // clinician's own specification restated.
    design: null,          // [{section, choice, lever, proposed}] or null
    // Where the plan disagrees with itself. Reported with the readings named,
    // never resolved: two coherent procedures are the clinician's call.
    conflicts: null,       // [{id, sections, kind, question, readings}] or null

    // ── Learned voice ────────────────────────────────────────────────────
    // styleCard is the live card, refreshed for display. convStyleBlock is the
    // snapshot the open conversation was drafted with, and must not track it -
    // it is part of the cached prompt prefix every revision replays.
    styleCard: null,       // {rules, block, available} | null while unknown
    convStyleBlock: "",
  };
}

function App() {
  const [activeId, setActiveId] = React.useState(urlToolParam);
  const [sessions, setSessions] = React.useState(() => {
    const map = {};
    TOOLS.forEach((t) => { map[t.id] = freshSession(t); });
    return map;
  });
  const [loading, setLoading] = React.useState(false);
  /* The scrubbed intake the corrections pass was given. A later queue send has
     to ask against the SAME text, and re-deriving it would mean running the PHI
     gate again over a value that has already been through it. */
  const passIntakeRef = React.useRef("");
  /* The draft's intake, the same text as S.draftIntake, held where finalize()
     can read it in the same tick it is set: finalize runs inside draftNote,
     before the state update lands. A tool's normalizeOutput gets it as
     ctx.intake for defaults that depend on what the notes say. */
  const draftIntakeRef = React.useRef("");
  const [copied, setCopied] = React.useState(null);
  const [copiedPrompt, setCopiedPrompt] = React.useState(false);
  const [loggedIn, setLoggedIn] = React.useState(() => !!(window.NotesGate && NotesGate.isLoggedIn()));
  const [nowTick, setNowTick] = React.useState(Date.now());
  const [panelOpen, setPanelOpen] = React.useState(false);

  /* Copy marks, per tool, seeded from the draft store so a reload does not tell
     a technician they still have to paste six sections they already pasted.
     Keyed by tool exactly like sessions, because a technician moves between the
     BT note and the SAP in one sitting and their EHR progress does not. */
  const [copyMarks, setCopyMarks] = React.useState(() => {
    const map = {};
    TOOLS.forEach((t) => {
      map[t.id] = (window.NotesGate && NotesGate.draft.load(copyMarksKey(t.id))) || {};
    });
    return map;
  });

  const tool = toolById(activeId) || TOOLS[0];
  const S = sessions[tool.id];
  /* The intake's word floor, for a tool that declares one. Null for every other
     tool, which is what keeps their intake byte for byte what it was. */
  const wordPlan = React.useMemo(
    () => (window.MinWords && tool.minWords ? MinWords.plan(tool.minWords) : null),
    [tool.id],
  );
  const words = wordPlan ? MinWords.read(wordPlan, S.values) : null;
  const canUse = loggedIn && !!(window.NotesGate && NotesGate.canUseTool(tool.id));

  /* Preview or raw text, per tool. Seeded from storage the first time a tool is
     shown, then held in state so a switch redraws at once. */
  const [noteViews, setNoteViews] = React.useState({});
  const noteView = noteViews[tool.id] || readNoteView(tool.id);
  const chooseNoteView = (view) => {
    if (!NOTE_VIEWS.includes(view)) return;
    writeNoteView(tool.id, view);
    setNoteViews((v) => ({ ...v, [tool.id]: view }));
  };

  React.useEffect(() => (window.NotesGate ? NotesGate.subscribe(setLoggedIn) : undefined), []);

  // Back/forward navigation restores the tool that URL names.
  React.useEffect(() => {
    const onPop = () => setActiveId(urlToolParam());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // The crumb and tab title follow the active tool, however it changed.
  React.useEffect(() => {
    if (window.NoteToolNav) NoteToolNav.show(activeId);
  }, [activeId]);

  // 1s tick drives the cache-expiry banner countdown.
  React.useEffect(() => {
    const iv = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);

  // A docked panel insets the page rather than covering it; the class is on
  // <body> because #root is what gets the padding and the panel is a sibling.
  React.useEffect(() => {
    document.body.classList.toggle("revision-open", panelOpen);
    return () => document.body.classList.remove("revision-open");
  }, [panelOpen]);

  /* Persist the copy marks beside the draft, on the sibling key. Same shape and
     same reason as the scrub ledger below: the draft has always survived a
     reload and what the technician had already pasted did not. */
  React.useEffect(() => {
    if (window.NotesGate) NotesGate.draft.save(copyMarksKey(tool.id), copyMarks[tool.id] || {});
  }, [tool.id, copyMarks]);

  // Persist the active tool's typed inputs on every change (per-tool draft key).
  React.useEffect(() => {
    if (window.NotesGate) NotesGate.draft.save(tool.id, S.values);
  }, [S.values, tool.id]);

  const patchS = (patch) =>
    setSessions((prev) => ({ ...prev, [tool.id]: { ...prev[tool.id], ...(typeof patch === "function" ? patch(prev[tool.id]) : patch) } }));

  // Load the technician's learned voice once they are logged in - the card is
  // keyed on the login code, so there is nothing to ask for before that. Not
  // awaited by anything: an unreachable profile store leaves the card null and
  // every downstream path treats that as "no learned style", which is the same
  // prompt this tool used before any of this existed.
  React.useEffect(() => {
    if (!loggedIn || !window.NotesGate || !NotesGate.styleCard) return;
    let live = true;
    NotesGate.styleCard.get().then((card) => {
      if (live) patchS({ styleCard: card });
    });
    return () => { live = false; };
  }, [loggedIn, tool.id]);

  const setValue = (fid, val) => patchS((s) => ({ values: { ...s.values, [fid]: val } }));

  const switchTool = (id) => {
    if (id === activeId) return;
    if (window.NoteToolNav) {
      NoteToolNav.go(id, true);
    } else {
      const u = new URL(location.href);
      u.searchParams.set("tool", id);
      history.pushState({}, "", u);
    }
    setActiveId(id);
    setCopied(null);
    setCopiedPrompt(false);
    setCopyMarks((prev) => Object.assign({}, prev, { [tool.id]: {} }));
    /* Nothing to do for the put-back table: it is kept per tool, because
       [CLIENT] means a different person on the next tool, and carrying one
       tool's words across would paste one client's name into another's note. */
  };

  const collectFreeText = () =>
    tool.inputs.filter((f) => f.type === "textarea").map((f) => S.values[f.id] || "").join("\n");

  /* THE INTAKE, FIELD BY FIELD, for the page clears (DEV-110 Rev 2). A clear
     is anchored to the field it was tapped in, so a scrub of the intake hands
     each field over on its own rather than the joined text. */
  const intakeFields = () => {
    const out = {};
    tool.inputs.filter((f) => f.type === "textarea").forEach((f) => { out[f.id] = S.values[f.id] || ""; });
    return out;
  };

  /* THE DOCUMENT a clear belongs to: one note of one tool. The number steps on
     Clear, so a clear never reaches the next client's note, and a tool switch
     reads another tool's document. Regenerate keeps it: same intake. */
  const [noteNos, setNoteNos] = React.useState({});
  const clearDoc = tool.id + "#" + (noteNos[tool.id] || 0);
  React.useEffect(() => { if (window.NotesClears) NotesClears.setDoc(clearDoc); }, [clearDoc]);

  /* What notes-clears.js asks the page: which textarea is intake, what the
     intake says (a role cue in any field beats a clear), and whether the
     conversation already carries a word. Read through a ref so the answers are
     this render's, not the render that registered them. */
  const clearCtxRef = React.useRef(null);
  clearCtxRef.current = {
    fieldKeyOf: (ta) => {
      const f = tool.inputs.find((x) => x.type === "textarea" && ta && ta.id === "field-" + x.id);
      return f ? f.id : (window.NotesClears ? NotesClears.BOX : "box");
    },
    intakeTexts: intakeFields,
    conversationHas: (word) => {
      let re;
      try { re = new RegExp("\\b" + String(word).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b"); } catch (e) { return false; }
      return re.test(JSON.stringify(S.conversation || []));
    },
  };
  React.useEffect(() => {
    if (!window.NotesClears) return;
    NotesClears.setContext({
      fieldKeyOf: (ta) => clearCtxRef.current.fieldKeyOf(ta),
      intakeTexts: () => clearCtxRef.current.intakeTexts(),
      conversationHas: (w) => clearCtxRef.current.conversationHas(w),
    });
  }, []);

  /* A TICK AFTER GENERATE. The held intake (pendingValues) was scrubbed with
     the clears as they stood, so a word ticked back to a name since then would
     still go out as typed in the draft call or the next triage round. A tick
     marks it stale and freshPending() scrubs it again from the typed values.
     So does every clear being dropped at once (a different sign-in, a page
     restored from the back-forward cache). */
  const pendingStaleRef = React.useRef(false);
  React.useEffect(() => {
    const onClear = (e) => { if (e && e.detail && e.detail.name) pendingStaleRef.current = true; };
    const onReset = () => { pendingStaleRef.current = true; };
    window.addEventListener("notes-page-clear", onClear);
    window.addEventListener("notes-clears-reset", onReset);
    return () => {
      window.removeEventListener("notes-page-clear", onClear);
      window.removeEventListener("notes-clears-reset", onReset);
    };
  }, []);

  /* ONE NOTE TEACHES ONCE, however many Copy buttons get pressed.
     His ruling on 2026-09-03: "one note should teach the style store once, not
     once per Copy."

     The note is copied into the EHR a section at a time, so a finished note
     costs six or seven presses of a Copy button, and every one of them used to
     run the whole measurement again: the same note_copied reading, and the same
     full-note style comparison sent to the corrections store as fresh evidence.
     A style card counts evidence and derives confidence from how many events
     agree, so one note that happened to be copied section by section outvoted
     six notes copied whole. The rule it taught was not more true, only pressed
     more often.

     It resets in draftNote, which is where a new note begins - not on a
     revision, because revising is the same note being finished. A technician
     who copies, edits more, then copies again therefore teaches from the first
     copy and not the second. That undercounts the last few edits of a session,
     which is a far smaller error than counting one note six times, and it is
     the only moment available: nothing in the tool marks a note as done. */
  const taughtRef = React.useRef(false);
  /* WHAT THE NOTE TEACHES IS SPENT ONLY WHEN IT HAD SOMETHING TO TEACH.
     taughtRef above counts the copy. These two count the lessons, and they are
     separate because the first Copy is often pressed before the technician has
     done anything to the note: a section copied with the corrections still
     standing as offered carries no pair of theirs. Spending the note's one
     teaching on that copy threw away every edit made after it, which is how an
     assess note copied on 2026-10-02, then worked by hand and copied again,
     reached the voice store as nothing (voice-teach-after-copy.spec.js).

     Still once per note: each is set the first time it actually emits, and a
     later Copy finds it set and sends nothing. */
  const styleTaughtRef = React.useRef(false);
  const voiceTaughtRef = React.useRef(false);

  /* What each corrected section was offered as, what was undone and how the
     marks read, kept after "Edit by hand" puts a section's marks away. See
     specimens.js: it is what lets the note teach a rejection, a rewording and
     hand typing as three acts instead of one. */
  const specimenBook = React.useRef(null);
  React.useEffect(() => {
    if (window.NoteSpecimens) specimenBook.current = NoteSpecimens.observe(specimenBook.current, S.corrections, S.markState);
  }, [S.corrections, S.markState]);

  /* Copying is the moment the note leaves for the EHR - the right place to
     record how long it was looked at and how much of it was rewritten. Both
     copy paths call this, and it runs at most once, on whichever press comes
     first. Copy All used to record nothing at all, so the same finished note
     taught six times or none depending only on which button the technician
     reached for. */
  const recordNoteLeft = () => {
    if (!S.output || !S.lastCallAt) return;
    if (!taughtRef.current) {
      taughtRef.current = true;
      recordCopyOnce();
    }
    learnFromNote();
  };

  const recordCopyOnce = () => {
    const retyped = manualEditBySection();
    audit("note_copied", {
      seconds: Math.round((Date.now() - S.lastCallAt) / 1000),
      edited: Object.values(retyped).reduce((a, b) => a + b, 0),
      revisions: S.conversation.filter((m) => m.role === "user").length - 1,
    });
    /* The same figure, split by the section it was spent in, and its own event
       rather than three more keys on the one above. The client sanitiser keeps
       the first twelve keys of a payload and drops the rest without saying so;
       note_copied already spends three, bt and sup have five narrative sections
       each, and a shared budget would work today and start losing whichever
       section sorted last the first time a tool grew one. note_postpass,
       note_hints and note_register are separate for the same reason.

       Nothing is sent for a note that was copied as written. The absence is the
       reading: note_copied's `edited` is 0 on the same note and says so. */
    if (Object.keys(retyped).length) audit("note_retyped", retyped);
  };

  // Typing over the draft is the strongest signal there is - it is the
  // technician's own prose rather than something they approved. Measured at
  // copy time because that is when they are finished with it, and on every
  // Copy until each lesson has been sent once (see styleTaughtRef).
  const learnFromNote = () => {
    if (styleTaughtRef.current && voiceTaughtRef.current) return;
    // The section the book has no marks for starts from what NoMe last wrote
    // there, not from the last model reply, which can be a revision the
    // technician discarded. See retypeBaseline.
    if (!S.nomeText) return;
    if (!window.NoteSpecimens) return;
    const leaving = NoteSpecimens.pairs({ ids: narrativeIds(), draft: S.nomeText, book: specimenBook.current, shipped: S.output });
    if (!styleTaughtRef.current && leaving.length) {
      styleTaughtRef.current = true;
      leaving.forEach((p) => emitStyle(p.before, p.after, p.source, p.own));
    }
    // The note's voice levels, read only when the technician's own hand changed it. See voice-note.js.
    if (!voiceTaughtRef.current && window.NoteVoice) {
      const entry = NoteVoice.entry({ tool: tool.id, ids: narrativeIds(), shipped: S.output, pairs: leaving });
      if (entry) {
        voiceTaughtRef.current = true;
        NotesGate.audit.voice(entry);
      }
    }
  };

  /* Remember what went to the clipboard, so the section map can tell "already in
     the EHR" from "still only here" an hour later.

     The mark is taken from the SAME string that was written to the clipboard,
     not re-derived from state afterwards. Re-deriving would race the render that
     a revision lands in, and a section would read "changed" the instant it was
     copied. The id carries the "sec-" prefix the one call site gives it; nothing
     else is a section and nothing else is marked. */
  const markCopied = (secIds) => {
    if (!authorAidEnabled() || !secIds.length) return;
    const at = Date.now();
    setCopyMarks((prev) => {
      const forTool = Object.assign({}, prev[tool.id] || {});
      secIds.forEach(({ id, text }) => { forTool[id] = { h: window.SectionMap.hashText(text), at }; });
      return Object.assign({}, prev, { [tool.id]: forTool });
    });
  };

  /* ── The put-back table: his words on the page, tokens on the wire ──
   *
   * WHAT EXISTED. From 2026-09-19 a checkbox-gated table under the note,
   * pre-filled with the scrubbed word, substituted on the CLIPBOARD only. It
   * was not saved, and the note on the page kept its tokens.
   *
   * WHAT HE ASKED FOR, 2026-09-28: "key in a word in a field in the generated
   * area (not visible on initial entry) that simply maps [CLIENT] or
   * [CAREGIVER-1] etc. tokens to that matching token ... It dehydrates for any
   * review on a section of course, and maintains the rehydrations selected
   * within that page load. When the tab or window is opened again ... anything
   * in there saved in the fields from prior calendar days is axed."
   *
   * So the rules are:
   *   - S.output stays in TOKENS. Only what is drawn is hydrated, and what he
   *     edits by hand is dehydrated before it is stored, so every call that
   *     quotes the note quotes tokens.
   *   - The table lists every role token this note carries: a name the scrub
   *     took, a role word he typed, or a tag the model wrote. A blank field
   *     keeps the token. The field's placeholder is the word that was taken.
   *   - Copy takes what is drawn, less two brackets: a role token left blank
   *     reaches the clipboard as CLIENT, not [CLIENT] (his ruling on DEV-38,
   *     F-P6 C, 2026-12-07). See forClipboard below.
   *   - NotesGate.setOutboundWords is the second lock: the three model doors
   *     take each word back to its token even if something here missed it.
   *
   * HIS RULING, 2026-10-02, option (a): "agreed, new generate, new tokens".
   * [CLIENT] is whoever the CURRENT note is about, so a word typed for it
   * belongs to one note. The first cut kept the words all day per tool and drew
   * them into the next note for a different client. Now:
   *   - Every Generate (and Regenerate) and every Clear empties this tool's
   *     table, through forgetPutBack(). A revision does not, because a revision
   *     is the same note being finished.
   *   - Nothing typed here is written to storage. S.output is never saved, so
   *     after a reload the note is gone, and a saved word could only ever be
   *     drawn into a different note. The words live in memory, per tool, so a
   *     tool switch inside one page load still finds each note's own words.
   *   - Any record an earlier build saved under `<tool>::putback` is deleted
   *     when the page mounts. */
  const [putBackByTool, setPutBackByTool] = React.useState({});
  const putBack = putBackByTool[tool.id] || NO_WORDS;
  const setPutBack = (update) => setPutBackByTool((prev) => {
    const current = prev[tool.id] || NO_WORDS;
    const next = typeof update === "function" ? update(current) : update;
    return { ...prev, [tool.id]: next };
  });

  const typedWords = React.useMemo(() => Object.keys(putBack)
    .map((token) => ({ token, word: String(putBack[token] || "").trim() }))
    .filter((e) => e.word), [putBack]);

  // Set during render: a call made in the same tick as a keystroke must
  // already see the word.
  if (window.NotesGate && NotesGate.setOutboundWords) NotesGate.setOutboundWords(typedWords);

  /* A new note starts with an empty table. The outbound list is emptied here
     too, not left for the next render, so the old note's words are in no copy
     the page holds by the time the new note's first call goes out. */
  const forgetPutBack = () => {
    setPutBack(NO_WORDS);
    if (window.NotesGate && NotesGate.setOutboundWords) NotesGate.setOutboundWords([]);
  };

  React.useEffect(() => {
    if (!window.NotesGate || !NotesGate.draft) return;
    TOOLS.forEach((t) => NotesGate.draft.clear(putBackKey(t.id)));
  }, []);

  const hydrate = (text) => {
    if (!typedWords.length || typeof text !== "string") return text;
    let t = text;
    typedWords.slice().sort((a, b) => b.token.length - a.token.length)
      .forEach((e) => { t = t.split(e.token).join(e.word); });
    return t;
  };
  const dehydrate = (text) => (typedWords.length && typeof text === "string"
    ? NotesGate._scrub.dehydrateWords(text, typedWords)
    : text);
  const mapCells = (rows, fn) => (Array.isArray(rows) && typedWords.length
    ? rows.map((r) => { const o = {}; Object.keys(r || {}).forEach((k) => { o[k] = fn(r[k]); }); return o; })
    : rows);

  // Every role token the note carries, with the word it replaced where the map
  // knows one. Identifiers restore themselves, and opaque tokens were already
  // round-tripped before the draft reached the page.
  const roleTokens = React.useMemo(() => {
    const rows = NotesScrub.roleTokenRows(S.scrubMap || []);
    const seen = {};
    rows.forEach((r) => { seen[r.token] = true; });
    NotesScrub.roleTagsIn(S.output).forEach((token) => {
      if (!seen[token]) { seen[token] = true; rows.push({ token, name: "", roleWord: false }); }
    });
    return rows;
  }, [S.scrubMap, S.output]);

  /* Copy takes what is drawn and drops the brackets of a role token, so a
     blank [CLIENT] reaches the EHR as CLIENT and [CAREGIVER-2] as CAREGIVER2.
     His ruling on DEV-38 (#220), F-P6 C, 2026-12-07: "C and I will accept any
     lingering pain of it." The box keeps the brackets he audits by; the two
     brackets are the only difference between the box and the clipboard. */
  const forClipboard = (text) => NotesScrub.unbracketRoleTags(hydrate(text));

  /* THE READER'S COPY OF A SECTION IS NOT THE MODEL'S COPY.
   *
   * S.output holds the RESTORED draft - that is what finalize() is for. A
   * revision prompt quotes the current section back so the model can edit it,
   * and from 2026-09-19 that copy contains the clinician's real dates, phone
   * numbers and addresses, because identifiers now restore. Quoting it verbatim
   * would put them on the wire, which is the one thing the scrub exists to stop,
   * and it would do it silently: the note would look right and the request body
   * would carry the DOB.
   *
   * So the quote is re-tokenised on the way out. Restore for the reader,
   * re-scrub for the model, from the same map.
   *
   * IDENTIFIERS ONLY, DELIBERATELY. Role tokens were never restored into the
   * note, so they are already tokens here and the pass is a no-op on them.
   * Opaque words were restored before this change and have always travelled this
   * way, so re-tokenising them would alter a wire this change has no business
   * altering. */
  const sectionBodyForModel = (section) => {
    const text = sectionBody(section, S.output, S.values);
    const ids = (scrubMapRef.current || []).filter((e) => e.identifier);
    return ids.length ? NotesScrub.applyMap(text, ids) : text;
  };

  const handleCopy = (id, text) => {
    navigator.clipboard.writeText(forClipboard(text));
    setCopied(id);
    setTimeout(() => setCopied(null), 1800);
    /* Marked against the STATE's text, never the rehydrated one. The mark is a
       hash used to tell "already pasted" from "changed since", and hashing the
       substituted string would make every copied section read as changed the
       instant it was copied. */
    if (String(id).indexOf("sec-") === 0) markCopied([{ id: String(id).slice(4), text }]);
    recordNoteLeft();
  };

  /* ── LLM turns ─────────────────────────────────────────────────────── */

  // Every free-text send (initial notes, revisions, corrections) passes the same
  // scrub gate. Neither half of it opens a dialog any more, and both still return
  // promises, which is why this function did not have to change shape when they
  // stopped asking.
  //
  // scrubMap rather than a rendered string, because the notice lists the
  // entries themselves, one chip per substituted word. noticeText() is still
  // exported for callers that only want the sentence.
  /* The map, in a ref as well as in state.

     finalize() needs it to put the round-trippable words back, and finalize()
     runs inside the same async turn that scrubGate() started. State set by
     patchS() is not visible to that closure until the next render, so reading
     S.scrubMap there would restore against the PREVIOUS note's map, or against
     an empty one on the first draft. The ref is what the model answer is
     measured against; the state copy stays because the notice renders from it. */
  const scrubMapRef = React.useRef(S.scrubMap || []);

  /* ONE REF, SEVERAL TOOLS, AND A LEDGER THAT NOW OUTLIVES THE PAGE.

     The ref is what a model answer is measured against, and there is exactly one
     of it for an app holding a session per tool. Re-seed it whenever the tool
     changes: a note reopened after a reload has to restore against its OWN
     ledger, not against an empty ref and not against whichever tool was on
     screen when the page last rendered.

     Keyed on tool.id alone. scrubGate() sets the ref itself and then patches the
     state copy, so keying this on S.scrubMap as well would only overwrite the
     ref with the value it already holds, one render late. */
  React.useEffect(() => { scrubMapRef.current = S.scrubMap || []; }, [tool.id]);

  /* Persist the ledger beside the draft on every change, under the sibling key.
     This is the half that makes a token restorable at all: the draft has always
     survived a reload, and the words its tokens stand for did not. */
  React.useEffect(() => {
    if (window.NotesGate) NotesGate.draft.save(scrubMapKey(tool.id), S.scrubMap || []);
  }, [S.scrubMap, tool.id]);
  /* carryOver decides whether this scrub JOINS the note's map or replaces it,
     and getting it wrong is what put [[T3]] in a signed sup note on 2026-08-31.

     A revision scrubs only the newly typed instruction, because the section body
     is model output already in the conversation. That is right. What was wrong
     is that the map it produced then REPLACED the draft's map, taking the
     draft's opaque tokens with it. The model still had them: the revision
     replays the earlier turns verbatim for the prefix cache, so it copies
     [[T3]] out of its own history, and by then nothing knows [[T3]] was
     "Play-Doh".

     So: a fresh draft replaces, because it starts a new conversation and must
     not inherit the last note's words. Every later turn on the same note carries
     over. NotesScrub.review is given what is already issued so its numbering
     continues rather than minting a second [[T1]] for a different word. */
  /* `input` is the intake as fields (intakeFields()), or the text of a box
     that is not the intake: a revision, an answer, an ask. Either way the page
     clears are swapped out before the review reads it, so a cleared word mints
     no token and is not counted as masked (NotesScrub.keepingClears). */
  const scrubGate = async (input, opts) => {
    const carryOver = !!(opts && opts.carryOver);
    if (!(await NotesScrub.acknowledge())) return null;
    const prior = carryOver ? scrubMapRef.current : [];
    const isBox = typeof input === "string";
    const fields = isBox ? { box: input } : (input || {});
    const review = await NotesScrub.keepingClears(fields, (swapped) => NotesScrub.review({
      freeText: Object.keys(swapped).map((k) => swapped[k]).join("\n"),
      seen: prior,
      tool: tool.id,
      doc: clearDoc,
    }), { box: isBox });
    if (review.cancelled) return null;
    const carried = carryOver ? NotesScrub.mergeMaps(prior, review.map) : review.map;
    scrubMapRef.current = carried;
    /* The BANNER gets the carried map too, not just this scrub's share of it.
       It tells the clinician what to substitute back in their EHR, and a note is
       one document however many turns built it: replacing the list on a revision
       took "Jacob → Client" off the screen while Client was still in the note
       they were about to copy. */
    patchS({ scrubMap: carried });
    return review;
  };

  /* THE CORRECTIONS PASS SPEAKS TOKENS BOTH WAYS, like every other model turn.

     What he read on 2026-09-23: "Minimal Redirect (Request [[T6]])" in a
     parent-training note, where he had typed "Request Attn". finalize() had put
     Attn back into the draft. The pass was then handed that restored draft
     beside the SCRUBBED intake, copied [[T6]] out of the intake, and its answer
     went into S.output with nothing restoring it. It was the one writer of the
     note that skipped the restore, and it also sent every word the scrubber had
     held back from the drafting call out in clear.

     So the note goes out under the note's map and the answer comes back through
     restoreOutput, whole: `why` and each reason's `quote` too, because
     corrections.js finds a mark by its quote in the restored text. */
  const correctionsRound = async (opts) => {
    const map = scrubMapRef.current || [];
    /* The draft is the MODEL's prose, and the pass's answer is diffed against
       it as it stands on the page. A role word he typed ("Client" to [CLIENT])
       is his, not the model's: turning the model's own "Client" into [CLIENT]
       on the way out would come back as a mark on every one of them. Names and
       identifiers still go out tokenised. */
    const noteMap = NotesScrub.withoutRoleWords(map);
    const out = (text) => NotesScrub.applyMap(String(text || ""), noteMap);
    const pass = await NotesGate.correctionsPass({
      ...opts,
      draft: (opts.draft || []).map((d) => ({ ...d, text: out(d.text) })),
      heldOut: (opts.heldOut || []).map((h) => ({ ...h, text: out(h.text) })),
      // `about` quotes the note, so it goes out under the map with the note.
      // `text` is what they typed. sendAsks has already run it through the
      // scrub gate, so any new name in it is in the map by now.
      asks: (opts.asks || []).map((a) => ({ ...a, about: out(a.about), text: boxApply(a.text, map) })),
    });
    if (!pass) return pass;
    return { ...pass, corrections: NotesScrub.restoreOutput(pass.corrections, scrubMapRef.current || []) };
  };

  // Scrub the typed inputs only, then build prompts from the scrubbed values -
  // applying the map to a fully-composed prompt would also rewrite scaffolding
  // (headers, JSON key references) whenever a replacement collides with a
  // template word.
  const scrubValues = (map) => {
    const out = { ...S.values };
    NotesScrub.keepingClears(intakeFields(), (swapped, restore) => {
      Object.keys(swapped).forEach((id) => { out[id] = restore(NotesScrub.applyMap(swapped[id], map)); });
    });
    return out;
  };

  /* The map applied to text typed in a box that is not the intake, keeping the
     clears made in such a box. */
  const boxApply = (text, map) => NotesScrub.keepingClears(
    { box: String(text || "") },
    (swapped, restore) => restore(NotesScrub.applyMap(swapped.box, map)),
    { box: true },
  );

  /* The held intake, scrubbed again if a word was ticked back to a name since
     Generate (see pendingStaleRef). FALSE when that re-scrub was refused: the
     held values still carry the word as typed, so the caller sends nothing
     rather than falling back to them. */
  const freshPending = async () => {
    if (!pendingStaleRef.current || !S.pendingValues) return S.pendingValues;
    const review = await scrubGate(intakeFields(), { carryOver: true });
    if (!review) return false;
    pendingStaleRef.current = false;
    const values = scrubValues(scrubMapRef.current || []);
    patchS({ pendingValues: values });
    return values;
  };

  /* The learned style block is passed in rather than read from state, and is
     fixed for the life of a conversation.

     The system prompt is the cached prefix every revision replays. If the block
     changed between the first draft and a revision -- because the technician
     muted a rule in the panel while the note was open -- the prefix would no
     longer match and every subsequent turn would pay full price. So the card is
     snapshotted when the note is drafted, and a mute takes effect on the next
     note. The card UI says so. */
  /* ONE place decides how the system prompt is assembled, because two call paths
     build one - drafting and "what would you do here" - and they must agree byte
     for byte. If they disagree, the advice turn misses the prefix cache the note
     just warmed and pays full price for the whole conversation.

     A tool with serverPrompt set sends only the per-note block. Its own prompt is
     fetched inside the Worker from a service-bound Worker with no public URL, so
     it is neither downloadable nor forgeable. Everything else behaves exactly as
     it did. */
  /* A DRAFTING KIND, and it exists for deploy order rather than for tidiness.
     One prompt store serves both the production and the dev Pages projects, so
     a tool whose stored prompt is being replaced would hand the new prompt to
     whichever client deployed second. A tool that names draftKind asks for a
     prompt of its own name instead, which lets the old and new clients run side
     by side while one of them catches up. Everything else is unchanged: the
     per-note style block still rides along, because a drafting call writes
     prose and triage does not. */
  const systemFor = (block) =>
    tool.serverPrompt
      ? (tool.draftKind
          ? { promptKind: tool.draftKind, systemSuffix: block || "" }
          : { systemSuffix: block || "" })
      : { system: tool.buildSystem() + (block ? "\n\n" + block : "") };

  /* TRIAGE IS A CALL TOO, and the sup migration forgot it. This branch is the
     fix and triage-server-prompt.spec.js is the pin.

     A migrated tool sends no prompt text on ANY call, so triage asks for its
     prompt by kind and the Worker fetches the same text from the same store.
     Before this, triage sent its system prompt unconditionally, the Worker
     refused it with a 400 because the tool was migrated, and the catch below
     swallowed it: the note still drafted, and the technician silently lost the
     gap questions and the readiness reading.

     There is still one branch, not two. What changed on 2026-08-20 is which key
     the migrated side asks for: a tool with a triage prompt of its own names it
     with triageKind, and everything else gets "triage". sap is the only tool
     that overrides, and its override is a different prompt rather than a
     reworded one, so falling back would have asked a clinician about behavior
     counts instead of prompt hierarchies without erroring anywhere.

     The overrides themselves live in the prompt store now (card DEV-111), so
     server-prompt.spec.js pins each tool's triageKind by value. That test is
     the only thing standing between this ternary and a silently wrong prompt. */
  const triageSystemFor = () =>
    tool.serverPrompt
      ? { promptKind: tool.triageKind || "triage" }
      : { system: (tool.triageSystem || TRIAGE_SYSTEM) + TRIAGE_SUGGESTIONS + TRIAGE_READINESS };

  /* EVERY DRAFT PASSES THROUGH HERE BEFORE ANYONE SEES IT.

     A note records what was done, never what was not done. That has been in the
     prompt in three separate places since 2026-08-15 and a note still came back
     saying "no recent session information was provided for comparison", so the
     rule is now enforced rather than asked for. absence.js cuts the sentence
     after the model returns, and what it will not cut it counts.

     It fails OPEN. If absence.js did not load, a note without the strip is worth
     more than no note, and the counts go out as zero rather than as a lie. */
  /* `normalizer` is how a revision turn gets through here rather than around
     here. Under the edits contract the model returns changed blocks, not a
     note, so the caller passes a merge that folds them onto the note as it
     stands. Everything either side of that call is the same work in the same
     order - restore, inject, strip, recast - which is the point of threading a
     function through instead of adding a second pipeline. */
  /* The goal picker's reduction targets, as the technician reads them, so the
     six-row cap classifies a row by its name and kind and never by its prose.
     Before the first draft there is no picker; draftNote parks the names here. */
  const draftReductionRef = React.useRef([]);
  const reductionGoalNames = () => {
    const gp = S.goalPicker;
    const names = (gp ? gp.candidates.filter((c) => c.kind === "reduction").map((c) => c.name) : [])
      .concat(draftReductionRef.current);
    return names.map((n) => String(NotesScrub.restoreOutput(String(n || ""), scrubMapRef.current || [])));
  };
  /* THE LEARNED CATEGORY ORDER. Dragging a row teaches the order of the four
     categories (see goal-order.js); only that order is stored. The ref is what
     the swap code reads, because its timers outlive the render that made them. */
  const [goalOrder, setGoalOrder] = React.useState(() => (window.GoalOrder ? window.GoalOrder.load() : []));
  const goalOrderRef = React.useRef(goalOrder);
  const goalCategoryOf = (row, reductionNames) =>
    window.GoalOrder.categoryOf(row && row.goal, reductionNames.some((n) => rowForGoal([row], n) !== -1));
  // learnedOnly: a fresh draft keeps the model's order until the supervisor has
  // taught one; a swap, which assembles rows itself, always applies the order.
  const orderGoalRows = (rows, learnedOnly) => {
    if (!window.GoalOrder || !Array.isArray(rows) || rows.length < 2) return rows;
    if (learnedOnly && window.GoalOrder.isDefault(goalOrderRef.current)) return rows;
    const names = reductionGoalNames();
    return window.GoalOrder.sortRows(rows, goalOrderRef.current, (r) => goalCategoryOf(r, names));
  };
  /* THE PARTICULARS CHECK (DEV-3, particulars.js), and the only caller that
     asks for it is the first draft. A revision can drop a number on purpose
     ("take out the 8 of 10"), and putting it back would undo the writer.

     It runs FIRST, on the model's draft and the scrubbed intake, before the
     restore below: draftIntakeRef holds tokens, so the two are compared token
     to token, and a token inside a restored quote then restores like any
     other. It only inserts. With particulars.js missing, or on a tool that
     takes no kinds (sap), the draft is unchanged.

     The before text for the green marks (his D1 b) is the same draft taken
     through the same passes without the insertions, so the marks show the
     insertions and nothing else. */
  const PARTICULAR_WHY = "From your notes";
  const particularCounts = (found) => {
    const zero = { restored: 0, unplaced: 0, number: 0, duration: 0, quote: 0, promptCode: 0, time: 0 };
    const counts = (found && found.counts) || {};
    const out = {};
    Object.keys(zero).forEach((k) => { out[k] = Number(counts[k]) || 0; });
    return out;
  };
  // The panel's rows, shown with the scrub's restorable words put back, since
  // the writer reads them. A click sends the row through the scrub gate again.
  const particularRows = (found) => {
    if (!found) return null;
    const map = scrubMapRef.current || [];
    return {
      restored: found.restored.length,
      unplaced: found.unplaced.map((u, i) => ({ key: "p" + i, kind: u.kind, text: NotesScrub.restoreOutput(u.text, map) })),
    };
  };
  /* The first draft's marks: the corrections pass and the restored
     particulars, in one NoteCorrections.build call (his D1 b). The before text
     is the draft without the insertions; a section the pass did not touch
     still goes in, with the restored text as its after text. A mark whose
     whole text is an insertion carries the reason "From your notes" and the
     flag `particular`; the pass's marks keep the pass's reasons. */
  const draftMarks = (finalDraft, pass) => {
    if (!window.NoteCorrections) return null;
    const restored = (finalDraft.particulars && finalDraft.particulars.restored) || [];
    const passList = pass && Array.isArray(pass.corrections) ? pass.corrections : [];
    if (!restored.length && !passList.length) return null;
    const beforeOut = finalDraft.beforeParticulars || finalDraft.output;
    const before = {};
    tool.formSections
      .filter((sec) => sec.kind === "narrative" && sec.key)
      .forEach((sec) => {
        const text = String(beforeOut[sec.key] || "");
        if (text.trim()) before[sec.key] = text;
      });
    const map = scrubMapRef.current || [];
    const inserts = restored.map((r) => ({ section: r.section, text: NotesScrub.restoreOutput(r.insert, map) }));
    const list = passList.slice();
    Array.from(new Set(inserts.map((i) => i.section))).forEach((section) => {
      if (passList.some((c) => c && c.section === section)) return;
      list.push({ section, text: String(finalDraft.output[section] || ""), why: PARTICULAR_WHY });
    });
    const built = NoteCorrections.build({ before, corrections: list });
    const label = window.NoteParticulars && NoteParticulars.labelMarks;
    return label ? { ...built, marks: label(built.marks, inserts, PARTICULAR_WHY) } : built;
  };
  const passTouched = (pass, section) =>
    !!(pass && Array.isArray(pass.corrections) && pass.corrections.some((c) => c && c.section === section));
  const particularKeys = (kind) =>
    tool.formSections.filter((s) => s.key && s.kind === kind).map((s) => s.key);
  const findParticulars = (parsed) => {
    const kinds = Array.isArray(tool.particularKinds) ? tool.particularKinds : [];
    if (!kinds.length) return null;
    const none = { output: parsed, restored: [], unplaced: [], counts: null };
    if (!window.NoteParticulars || !parsed || typeof parsed !== "object") return none;
    try {
      return window.NoteParticulars.restore(parsed, draftIntakeRef.current, {
        kinds,
        sections: narrativeIds(),
        keptKeys: particularKeys("table"),
        skipPromptDurations: !!tool.particularSkipPromptDurations,
      });
    } catch (e) {
      return none;
    }
  };
  const finalize = (parsed, normalizer, opts = {}) => {
    const found = opts.particulars ? findParticulars(parsed) : null;
    if (!found || !found.restored.length) return { ...finalizeCore(parsed, normalizer), particulars: found };
    const base = finalizeCore(parsed, normalizer);
    return { ...finalizeCore(found.output, normalizer), particulars: found, beforeParticulars: base.output };
  };
  const finalizeCore = (parsed, normalizer) => {
    /* RESTORE FIRST, before normalising and before the absence strip reads a
       word of it. A word with no evidence of being a person went out as an
       opaque token, and this is where it comes back. Doing it here rather than
       at the call site is deliberate: this function already claims every draft
       passes through it, so nothing can reach a clinician having skipped it.

       Role tokens are NOT touched. Client stays Client. */
    const restored = NotesScrub.restoreOutput(parsed, scrubMapRef.current);

    /* THE MEMBERSHIP CHECK RUNS BEFORE normalizeOutput, ON PURPOSE. Its result
       is a list of hints in the model's own shape, concatenated onto the ones
       the model sent, so the tool's normalizeHints validates all of them
       together. A hint injected after normalization would be the one hint on
       the note that skipped the check for a code the tool declares and a
       section the note has, which is exactly the check worth not skipping. */
    const misplaced = window.NoteHollow && tool.strategyOwnership
      ? window.NoteHollow.misplaced(restored, tool.strategyOwnership)
      : [];
    /* THE SECOND INJECTED HINT, and it reads `restored` for the same reason the
       first does: its dedupe looks at the model's own hints, so it has to see
       them before normalizeHints has touched them. It goes in the same
       concatenation so both take the tool's validation together. */
    const effectGaps = window.NoteHollow && window.NoteHollow.effectUnstated && tool.strategyOwnership
      ? window.NoteHollow.effectUnstated(restored, tool.strategyOwnership)
      : [];
    /* THE THIRD, the repeat check: one fact in one section. It only ever adds
       a hint, so a repeat the technician means to keep stays theirs to keep. */
    const repeats = window.RepeatedFacts && tool.repeatSections
      ? window.RepeatedFacts.check(restored, {
          order: tool.repeatSections,
          labels: Object.fromEntries(
            (tool.formSections || []).filter((f) => f.key).map((f) => [f.key, f.heading])
          ),
        })
      : [];
    /* THE FOURTH (issue #118): a clause saying a behavior stopped when the
       notes say it did not. His reading: "if the vocalizations didn't
       resolve, then the client kept making the vocalizations." It reads the
       intake this draft was written from, and it only ever adds a hint; the
       sentence stays the clinician's to correct. There is no rewrite: the
       review of #337 (10 Oct) found "did not resolve" -> "continued" flipped
       correct sentences ("did not resolve once" became "continued once"),
       and his rule is that an automatic check never rewrites one. */
    const stoppedClaims = window.NoteUnresolved
      ? window.NoteUnresolved.hints(restored, draftIntakeRef.current, narrativeIds())
      : [];
    const injected = misplaced.concat(effectGaps, repeats, stoppedClaims);
    const withHints = injected.length
      ? { ...restored, hints: (Array.isArray(restored.hints) ? restored.hints : []).concat(injected) }
      : restored;

    const unordered = (normalizer || tool.normalizeOutput)(withHints, { intake: draftIntakeRef.current, reductionGoals: reductionGoalNames() });
    const normalized = Array.isArray(unordered && unordered.goalsAnalyzed)
      ? { ...unordered, goalsAnalyzed: orderGoalRows(unordered.goalsAnalyzed, true) }
      : unordered;
    const stripped = window.NoteAbsence
      ? window.NoteAbsence.scrubNote(normalized)
      : { output: normalized, cut: 0, flagged: 0 };

    /* AFTER THE STRIP, never before. absence.js was written and tuned against
       what the model returns, and the recast writes new sentences into the
       note ("No behaviors of concern occurred."). Running the recast first
       would hand the strip prose no model wrote, and the one thing absence.js
       must never do is cut a zero. */
    const filled = window.NoteHollow
      ? window.NoteHollow.passNote(stripped.output, narrativeIds())
      : { output: stripped.output, recast: 0, hollow: 0 };

    return {
      output: filled.output,
      cut: stripped.cut,
      flagged: stripped.flagged,
      recast: filled.recast,
      hollow: filled.hollow,
      misplaced: misplaced.length,
      effectUnstated: effectGaps.length,
      stoppedClaims: stoppedClaims.length,
    };
  };
  const finalOutput = (parsed) => finalize(parsed).output;

  /* `shape` is "edits" on a revision turn for a tool that has the edits
     contract, and undefined everywhere else. It swaps two things and nothing
     more: which schema constrains the answer, and which key the shape gate
     insists on. A reply carrying only changed blocks has none of the section
     keys, so checking for all thirteen would reject every correct answer. */
  const runTurn = async (messages, styleBlock, wantOpinions, shape) => {
    const editsTurn = shape === "edits" && !!tool.editsOnly && !!tool.revisionSchema;
    const r = await NotesGate.generateConversation({
      ...systemFor(styleBlock),
      messages,
      tool: tool.id,
      maxTokens: tool.maxTokens || 3000,
      // Only ever true when the clinician pressed "What would you do here?".
      // Drafting and ordinary revision leave it undefined, so the owning
      // clinician's stored judgement stays out of every note that did not ask.
      wantOpinions: wantOpinions === true,
      // The sections this tool renders are exactly the top-level keys its prompt
      // contracts for, so they double as the shape the response must satisfy.
      // Derived rather than declared, so the check cannot drift from the UI.
      expectKeys: editsTurn ? ["edits"] : tool.formSections.filter(isModelSection).map(sectionId),
      // Constrains the answer to the tool's schema so the API serializes the
      // note. Tools without one keep the plain-text path and the recovery
      // ladder beneath it, so this rolls out a tool at a time.
      responseSchema: schemaDisabled()
        ? null
        : ((editsTurn ? tool.revisionSchema : tool.responseSchema) || null),
    });
    return r; // {parsed, rawText, usage, stopReason}
  };

  const pushThread = (role, kind, text) =>
    patchS((s) => ({ thread: [...s.thread, { role, kind, text }] }));

  /* ── Goal picker (sup) ────────────────────────────────────────────────
     Scored on the masked intake with no model call. The rules are in
     goal-picks.js; this is the state and the one Update turn. */
  // Equality key for a goal name: case, a trailing "goal", a parenthetical and
  // punctuation do not make a different goal ("Elopement (reduction)" is
  // "Elopement"). Equality only, never contains: "Mand" is not "Demand".
  const goalKey = (n) => String(n || "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s+goal$/, "")
    .trim();
  // One unique key per table row, from the goal name. A repeated name gets a
  // suffix, so a row keeps its key when its neighbours come and go.
  const goalRowKeys = (rows) => {
    const seen = {};
    return (rows || []).map((r) => {
      const base = goalKey(r && r.goal) || "row";
      seen[base] = (seen[base] || 0) + 1;
      return seen[base] > 1 ? base + "#" + seen[base] : base;
    });
  };
  // Same text, same stamp. Held rows are only handed back on an equal stamp, and
  // the stamp is a hash so no note text is kept beside the row.
  const notesStamp = (text) => {
    let h = 5381;
    const t = String(text || "");
    for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
    return t.length + ":" + h;
  };
  // The picker is a convenience over a draft the technician has already paid
  // for, so a throw here (an old browser, an odd line of notes) returns null
  // and never reaches the draft.
  const buildGoalPicker = (maskedIntake) => {
    try {
      if (tool.id !== "sup" || !window.GoalCandidates || !window.GoalPicks) return null;
      const candidates = window.GoalCandidates.score(maskedIntake);
      if (!candidates.length) return null;
      const pre = window.GoalCandidates.preselect(candidates).map((c) => c.name);
      return {
        candidates,
        picks: window.GoalPicks.init({ order: candidates.map((c) => c.name), preselected: pre }),
        held: {},
        // The notes this draft was written from. A dropped row is stamped with
        // this, so it is handed back only while the notes still match it.
        stamp: notesStamp(maskedIntake),
      };
    } catch (e) {
      return null;
    }
  };
  // The grid row a candidate name is already shown as, by equal or contained
  // wording, so a reworded row is not read as a missing goal.
  // A candidate name is masked like the text it came from; the grid holds what
  // the technician reads, so the name is restored before the two are compared.
  const shownGoal = (name) =>
    String(NotesScrub.restoreOutput(String(name || ""), scrubMapRef.current || []));
  const rowForGoal = (rows, name) => {
    const k = goalKey(shownGoal(name));
    return (rows || []).findIndex((r) => {
      const g = goalKey(r && r.goal);
      return g && g === k;
    });
  };
  const goalGridNames = (gp, rows) =>
    gp.candidates.map((c) => c.name).filter((n) => rowForGoal(rows, n) !== -1);
  /* ── Live goal swaps ──────────────────────────────────────────────────
     Toggling a chip applies by itself. The pause (GOAL_SWAP_PAUSE_MS after the
     last toggle) folds rapid toggles into one net change, and one revision turn
     carries it: new goals get a row, removed ones drop, every other row stays
     byte-identical. A held row comes back at once with no model call. Never two
     turns at once: a toggle during a turn waits for it to land and then runs
     once more.

     Only goals the technician toggled are acted on (swapRef.touched), so a
     candidate the draft simply did not write a row for never triggers a call
     by itself.

     THE PAGE MUST NOT JUMP. A leaving row fades in place and keeps its height
     until the commit. At the commit one element the technician is looking at
     (the grid top, else the nearest visible row, else the section below the
     grid) is measured before and after, and the scroll position takes up the
     difference in the same frame. */
  const swapRef = React.useRef({ busy: false, lastToggleAt: 0, touched: new Map() });
  const anchorRef = React.useRef(null);
  const latestRef = React.useRef(null);
  const [swap, setSwap] = React.useState({ names: [], leaving: [], entering: [] });

  const touchGoals = (names) => {
    const touched = new Map(swapRef.current.touched);
    names.forEach((n) => touched.set(n, (touched.get(n) || 0) + 1));
    swapRef.current = { ...swapRef.current, touched, lastToggleAt: Date.now() };
  };
  // Forget the names a swap has dealt with, unless they were toggled again since.
  const settleGoals = (versions, names) => {
    const touched = new Map(swapRef.current.touched);
    names.forEach((n) => { if (touched.get(n) === versions.get(n)) touched.delete(n); });
    swapRef.current = { ...swapRef.current, touched };
  };
  const swapPlan = (gp, rows) => {
    const plan = window.GoalPicks.plan(gp.picks, goalGridNames(gp, rows));
    const touched = swapRef.current.touched;
    return {
      added: plan.added.filter((n) => touched.has(n)),
      removed: plan.removed.filter((n) => touched.has(n)),
    };
  };
  const gridRows = (st) => (st.output && Array.isArray(st.output.goalsAnalyzed) ? st.output.goalsAnalyzed : []);
  const currentNotesStamp = () => notesStamp(intakeBody(scrubValues(scrubMapRef.current || [])));
  const heldStamp = (gp, name) => (gp.born && gp.born[goalKey(shownGoal(name))]) || gp.stamp;
  const prefersReducedMotion = () => !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /* The rows after a plan: removed goals leave (their text is held), held goals
     come back, and any rows the model made are appended. Pure over its inputs. */
  const planRows = (rows, gp, plan, nowStamp, made) => {
    let held = gp.held;
    const dropAt = new Set();
    plan.removed.forEach((n) => {
      const at = rowForGoal(rows, n);
      if (at === -1) return;
      held = window.GoalPicks.hold(held, n, rows[at], heldStamp(gp, n));
      dropAt.add(at);
    });
    const recalled = [];
    const fresh = [];
    plan.added.forEach((n) => {
      const row = window.GoalPicks.recall(held, n, nowStamp);
      if (row) recalled.push(row); else fresh.push(n);
    });
    const kept = rows.filter((_, i) => !dropAt.has(i));
    return { held, kept, recalled, fresh, merged: [...kept, ...recalled, ...made] };
  };

  const reductionNameList = (gp) => gp.candidates.filter((c) => c.kind === "reduction").map((c) => c.name);
  const fitGoalRows = (gp, rows) => {
    const reductionNames = reductionNameList(gp);
    return window.GoalPicks.capRows(rows, (r) => reductionNames.some((n) => rowForGoal([r], n) !== -1));
  };
  const rowKeyOf = (rows, name) => {
    const at = rowForGoal(rows, name);
    return at === -1 ? null : goalRowKeys(rows)[at];
  };

  /* One commit for every way the table changes through the picker. The anchor
     is captured here, before the state change, and the layout effect below
     takes it up after the render. */
  const commitGoalRows = ({ gp, rows, next, held, picksAfter, born, conversation, calledModel, addedKeys, leavingKeys }) => {
    anchorRef.current = pickGoalAnchor(leavingKeys);
    const ordered = orderGoalRows(next, false);
    patchS((s) => ({
      output: { ...s.output, goalsAnalyzed: ordered },
      conversation: conversation || s.conversation,
      lastCallAt: calledModel ? Date.now() : s.lastCallAt,
      goalPicker: s.goalPicker ? { ...s.goalPicker, held, born, picks: picksAfter(s.goalPicker.picks) } : null,
    }));
    setSwap({ names: [], leaving: [], entering: addedKeys });
    if (addedKeys.length) setTimeout(() => setSwap((w) => ({ ...w, entering: [] })), GOAL_ENTER_MS);
  };

  // A drag or a keyboard move ended with the rows in `keys` order. The table
  // takes that order, and the moved row's category is taught its new place.
  const reorderGoalRows = (keys, movedKey) => {
    const cur = latestRef.current.S;
    const rows = gridRows(cur);
    const have = goalRowKeys(rows);
    const next = keys.map((k) => rows[have.indexOf(k)]).filter(Boolean);
    if (next.length !== rows.length || !window.GoalOrder) return;
    patchS((s) => ({ output: { ...s.output, goalsAnalyzed: next } }));
    const names = reductionGoalNames();
    const learned = window.GoalOrder.learn(goalOrderRef.current, next, keys.indexOf(movedKey), (r) => goalCategoryOf(r, names));
    goalOrderRef.current = learned;
    setGoalOrder(learned);
    window.GoalOrder.save(learned);
  };
  const resetGoalOrder = () => {
    if (!window.GoalOrder) return;
    const fresh = window.GoalOrder.reset();
    goalOrderRef.current = fresh;
    setGoalOrder(fresh);
    const rows = gridRows(latestRef.current.S);
    const names = reductionGoalNames();
    patchS((s) => ({ output: { ...s.output, goalsAnalyzed: window.GoalOrder.sortRows(rows, fresh, (r) => goalCategoryOf(r, names)) } }));
  };

  const toggleGoalPick = (name) => {
    const gp = S.goalPicker;
    if (!gp) return;
    const picks = window.GoalPicks.toggle(gp.picks, name);
    const gone = window.GoalPicks.evicted(gp.picks, picks, name);
    touchGoals([name, ...gone]);
    patchS((s) => (s.goalPicker ? { goalPicker: { ...s.goalPicker, picks } } : {}));
    // The cap unchecks a chip on its own; the thread says which one went.
    if (gone.length) pushThread("assistant", "status", `Six goals at most, skills and behavior reduction together. Unchecked: ${gone.map(shownGoal).join(", ")}.`);
    // A held row needs no model, so it is back before the pause is over.
    const rows = gridRows(S);
    const comes = window.GoalPicks.checked(picks).indexOf(name) !== -1 && rowForGoal(rows, name) === -1;
    if (comes && window.GoalPicks.recall(gp.held, name, currentNotesStamp()) && !swapRef.current.busy) {
      restoreHeldGoals({ ...gp, picks }, rows);
    }
  };

  // The no-model part of a plan: removals and held restores, applied now.
  const restoreHeldGoals = (gp, rows) => {
    const plan = swapPlan(gp, rows);
    const nowStamp = currentNotesStamp();
    const done = planRows(rows, gp, plan, nowStamp, []);
    const restoredNames = plan.added.filter((n) => window.GoalPicks.recall(done.held, n, nowStamp));
    const fit = fitGoalRows(gp, done.merged);
    const handled = [...restoredNames, ...plan.removed];
    const versions = new Map(swapRef.current.touched);
    commitGoalRows({
      gp, rows, next: fit.rows, held: done.held, born: gp.born,
      picksAfter: (p) => window.GoalPicks.sync(p, goalGridNames(gp, fit.rows), fit.dropped.map((r) => gp.candidates.map((c) => c.name).find((n) => rowForGoal([r], n) !== -1)).filter(Boolean)),
      calledModel: false,
      addedKeys: restoredNames.map((n) => rowKeyOf(fit.rows, n)).filter(Boolean),
      leavingKeys: plan.removed.map((n) => rowKeyOf(rows, n)).filter(Boolean),
    });
    settleGoals(versions, handled);
    pushThread("assistant", "status", `Goals updated. Restored: ${restoredNames.map(shownGoal).join(", ") || "none"}.`);
  };

  const applyGoalSwap = async () => {
    const cur = latestRef.current.S;
    const gp = cur.goalPicker;
    if (!gp || !cur.output || swapRef.current.busy) return;
    const rows = gridRows(cur);
    const plan = swapPlan(gp, rows);
    if (!plan.added.length && !plan.removed.length) return;
    const versions = new Map(swapRef.current.touched);
    const names = [...plan.added, ...plan.removed];
    const nowStamp = currentNotesStamp();
    swapRef.current = { ...swapRef.current, busy: true };
    const leavingKeys = plan.removed.map((n) => rowKeyOf(rows, n)).filter(Boolean);
    setSwap({ names, leaving: leavingKeys, entering: [] });
    setLoading(true);
    try {
      const probe = planRows(rows, gp, plan, nowStamp, []);
      let made = [];
      let conversation = cur.conversation;
      const fade = wait(prefersReducedMotion() || !leavingKeys.length ? 0 : GOAL_FADE_MS);
      if (probe.fresh.length) {
        const userMsg = [
          `GOAL UPDATE`,
          `Add one row to goalsAnalyzed for each of these goals, using the goal name verbatim: ${probe.fresh.map((n) => JSON.stringify(n)).join(", ")}.`,
          `Write each new row from the notes only. Do not add rows for any other goal.`,
          returnRule(`Never fabricate beyond what is stated.`),
        ].join("\n");
        conversation = [...cur.conversation, { role: "user", content: userMsg }];
        const r = await runTurn(conversation, cur.convStyleBlock || "", false);
        conversation = [...conversation, { role: "assistant", content: r.rawText }];
        const got = (finalOutput(r.parsed).goalsAnalyzed || []);
        // Only rows for the goals asked about are taken. Every other row in the
        // model's reply is ignored, so the rows already shown stay byte-identical.
        made = probe.fresh
          .map((n) => ({ n, row: got[rowForGoal(got, n)] }))
          .filter((x) => x.row)
          .map((x) => ({ ...x.row, goal: x.row.goal || x.n }));
      }
      await fade;
      // Edits made to the table during the turn are kept: the plan is applied to
      // the table as it stands now.
      const live = latestRef.current.S;
      const liveGp = live.goalPicker || gp;
      const liveRows = gridRows(live);
      const done = planRows(liveRows, liveGp, plan, nowStamp, made);
      const missing = done.fresh.filter((n) => rowForGoal(made, n) === -1);
      const fit = fitGoalRows(liveGp, done.merged);
      const nameOf = (r) => liveGp.candidates.map((c) => c.name).find((n) => rowForGoal([r], n) !== -1);
      const born = { ...(liveGp.born || {}) };
      made.forEach((r) => { born[goalKey(r.goal)] = nowStamp; });
      const unmet = [...missing, ...fit.dropped.map(nameOf).filter(Boolean)];
      commitGoalRows({
        gp: liveGp, rows: liveRows, next: fit.rows, held: done.held, born,
        picksAfter: (p) => window.GoalPicks.sync(p, goalGridNames(liveGp, fit.rows), unmet),
        conversation, calledModel: probe.fresh.length > 0,
        addedKeys: [...done.recalled, ...made].map((r) => goalRowKeys(fit.rows)[fit.rows.indexOf(r)]).filter(Boolean),
        leavingKeys,
      });
      const notes = [];
      if (missing.length) notes.push(`No row came back for: ${missing.map(shownGoal).join(", ")}. Unchecked.`);
      if (fit.dropped.length) notes.push(`Not kept (six rows at most, reduction targets first): ${fit.dropped.map((r) => r.goal).join(", ")}.`);
      pushThread("assistant", "status", notes.length ? `Goals updated, with gaps.\n${notes.join("\n")}` : "Goals updated.");
    } catch (e) {
      // Nothing was committed. The chips go back to what the table shows.
      const live = latestRef.current.S;
      const liveGp = live.goalPicker || gp;
      patchS((s) => (s.goalPicker ? { goalPicker: { ...s.goalPicker, picks: window.GoalPicks.sync(s.goalPicker.picks, goalGridNames(liveGp, gridRows(live)), names) } } : {}));
      setSwap({ names: [], leaving: [], entering: [] });
      pushThread("assistant", "status", "Goal swap failed.\nNothing changed in the table, and the goal chips are back to match it. Check them again to retry.");
    } finally {
      settleGoals(versions, names);
      swapRef.current = { ...swapRef.current, busy: false };
      setLoading(false);
      setSwap((w) => ({ ...w, names: [], leaving: [] }));
    }
  };

  latestRef.current = { S, applyGoalSwap };

  // The pause, then the swap. Re-armed by every toggle; the wait is measured
  // from the last toggle, so a turn that lands late runs its follow-up at once.
  React.useEffect(() => {
    const gp = S.goalPicker;
    if (!gp || !S.output || swap.names.length || loading) return undefined;
    const plan = swapPlan(gp, gridRows(S));
    if (!plan.added.length && !plan.removed.length) return undefined;
    const left = Math.max(0, GOAL_SWAP_PAUSE_MS - (Date.now() - swapRef.current.lastToggleAt));
    const timer = setTimeout(() => latestRef.current.applyGoalSwap(), left);
    return () => clearTimeout(timer);
  }, [S.goalPicker && S.goalPicker.picks, S.output && S.output.goalsAnalyzed, swap.names.length, loading]);

  // A new draft starts with nothing toggled.
  React.useEffect(() => {
    swapRef.current = { ...swapRef.current, touched: new Map(), lastToggleAt: 0 };
  }, [S.goalPicker && S.goalPicker.candidates]);

  // Take up the scroll difference the commit made, before the browser paints.
  React.useLayoutEffect(() => {
    const a = anchorRef.current;
    if (!a) return;
    anchorRef.current = null;
    if (!a.el.isConnected) return;
    const shift = a.el.getBoundingClientRect().top - a.top;
    if (Math.abs(shift) >= 1) window.scrollBy({ top: shift, left: 0, behavior: "instant" });
  });

  /* ── Usage signal ─────────────────────────────────────────────────────
     Counts only, never a word of the note. What a supervisor needs to answer
     is not "what did this technician write" but "is the tool being worked with
     or pasted past" - and that question is answerable from lengths and counts
     alone, which is the only reason it is safe to keep a durable record here.
     Fire-and-forget: a metric must never cost someone their note. */

  const audit = (type, data) => {
    try {
      if (window.NotesGate && NotesGate.audit) NotesGate.audit.emit(type, { tool: tool.id, ...data });
    } catch (e) {}
  };

  // Characters typed per free-text input - a thinness signal that needs no text.
  const inputSizes = (values) => {
    const out = {};
    tool.inputs.filter((f) => f.type === "textarea").forEach((f) => {
      out["len_" + f.id.replace(/[^a-z0-9_]/gi, "")] = (values[f.id] || "").trim().length;
    });
    return out;
  };

  /* WHICH ADVISORY CODES ACTUALLY FIRED ON A DRAFT, as one key per code.
     The prompt names a code and asks the model to raise it when the note has
     that gap. Nothing has ever recorded whether it does, so "the model drops
     that hint" has been an anecdote off a single note rather than a rate, and
     an anecdote is not enough to justify enforcing a judgement in a regular
     expression. This makes the answer a byproduct of ordinary use.

     ONE KEY PER CODE, AND NEVER THE CODE AS A VALUE. sanitizeAuditData accepts
     a string value only up to 24 characters, so a payload shaped
     { code: "antecedent_effect_unstated" } would be dropped in silence - that
     code is 26 characters and strategy_in_wrong_section is 25, which is to say
     the two that would go missing include the one this exists to watch. Keys
     carry no length rule, so the code goes in the key and the count in the
     value.

     Sparse on purpose. Only codes actually raised appear, the prompt caps the
     model at four, and the post-pass adds at most one, so this sits well under
     the twelve keys the sanitiser keeps. A code name and a count leave the
     page; no sentence ever does. */
  const hintCodeCounts = (hints) => {
    const out = {};
    (Array.isArray(hints) ? hints : []).forEach((h) => {
      if (!h || typeof h.code !== "string") return;
      out[h.code] = (out[h.code] || 0) + 1;
    });
    return out;
  };

  /* WHAT THE TECHNICIAN'S OWN TYPING IS MEASURED AGAINST, fixed 2026-10-03.

     Both manual-edit measures below used to compare against the last thing the
     model returned in the conversation. The corrections pass runs after that
     and rewrites the draft before anyone reads it, so every correction left
     standing was counted as characters the technician retyped: a note copied
     without a keystroke reported the length of NoMe's own changes. The same
     reading went wrong two other ways. A revision the technician discarded
     still sat last in the conversation and became the draft, and a queued ask
     rewrote sections with nothing to say the new words were NoMe's.

     So the baseline is the note as NoMe last left it, per section. A section
     still under marks reads off the marks with the undos applied and the
     rewordings not: an undo is a click that puts NoMe's draft back, and a
     rewording is typed. Every other section reads off `nomeText`, which only
     NoMe's writes move (the draft, an accepted revision, an answered ask, and
     the marks' last reading when they are put away). */
  const undoneReading = (st, id) => {
    const sections = st.corrections && st.corrections.sections;
    if (!sections || !sections[id] || !window.NoteCorrections) return null;
    return NoteCorrections.textFor(sections, id, NoteCorrections.undosOnly(st.markState));
  };

  // `nomeText` with each of `ids` that still has marks set to how the marks
  // read without the rewordings. Called just before those marks go away.
  const settledNomeText = (st, ids) => {
    const out = { ...(st.nomeText || {}) };
    ids.forEach((id) => {
      const text = undoneReading(st, id);
      if (text !== null) out[id] = text;
    });
    return out;
  };

  const retypeBaseline = (id) => {
    const marked = undoneReading(S, id);
    return marked !== null ? marked : String((S.nomeText || {})[id] || "");
  };

  const narrativeIds = () =>
    tool.formSections.filter((s) => s.kind === "narrative").map(sectionId);

  // Section id to heading, so a move's dot can name where the sentence came
  // from rather than saying "somewhere else".
  const correctionHeadings = React.useMemo(() => {
    const map = {};
    tool.formSections.forEach((sec) => { map[sectionId(sec)] = sec.heading || ""; });
    return map;
  }, [tool.id]);

  /* How the note is doing, for the collapsed assistant pill.
   *
   * Built from the hints the model already returns rather than from a second
   * call: it has just read the note and said what is thin about it, so asking
   * again would cost a round trip to learn something we were already told.
   *
   * It reports a rubric rather than a tally. "2 spots could use more detail"
   * says work remains and nothing about what the work is, so the only way to
   * act on it is to open the panel and read both. The dimensions and the
   * grading live in note-rubric.js, and a tool brings its own because the hint
   * codes are per tool. Deliberately conservative either way: a green tick that
   * turns out to be wrong is worse than an amber one the technician glances at
   * and dismisses. */
  const noteQuality = () =>
    NoteRubric.grade({
      output: S.output,
      narrativeIds: narrativeIds(),
      rubric: tool.qualityRubric || null,
      hintCatalog: tool.hintCatalog || {},
    });

  /* How much of the generated prose the clinician rewrote by hand, SECTION BY
     SECTION.

     This used to return the note's one total, which is the number that says
     effort was spent and not where. A section the model gets wrong on every
     note reads identically to five it gets slightly wrong, and those are the
     only two readings anyone could act on differently.

     ONE ARITHMETIC, so the parts cannot disagree with the whole:
     manualEditChars is now this summed rather than a second walk over the same
     text. Two measurements of one thing, computed twice, drift, and the store
     would carry both with nothing to say which had gone wrong.

     Sections the technician left alone are absent rather than zero. A zero
     would be true and would also spend one of the twelve keys the client
     sanitiser keeps, on the reading that teaches least. */
  const manualEditBySection = () => {
    const out = {};
    if (!S.output || !S.nomeText) return out;
    narrativeIds().forEach((id) => {
      const before = retypeBaseline(id);
      const after = String(S.output[id] || "");
      if (before === after) return;
      out[id] = Math.abs(after.length - before.length) || after.length;
    });
    return out;
  };

  const manualEditChars = () =>
    Object.values(manualEditBySection()).reduce((a, b) => a + b, 0);

  /* Turn a rewrite into a measurement of how this technician writes, and send
     only the measurement. The words never leave the page - style-features.js
     returns a feature name, a direction and a magnitude, nothing else.

     Both callers pass whole passages rather than individual sections: these are
     means and rates, and a two-sentence section produces a mean too unstable to
     learn anything from. */
  const emitStyle = (before, after, source, own = true) => {
    if (!before || !after || before === after) return;

    // Two consumers of the same difference, and they take different things.
    //
    // The shared style store takes NUMBERS: a feature, a direction, a magnitude,
    // and never a word. That is what makes it safe to keep for every technician.
    //
    // His voice profile takes the PAIR, because a pair holds topic and length
    // constant so every difference is a decision, and numbers cannot carry that.
    // It runs only for him, only after both halves pass an identifier check, and
    // it never leaves his browser. See assets/voice-capture.js.
    if (window.NoteStyleFeatures && window.NotesGate?.audit?.corrections) {
      const features = window.NoteStyleFeatures.compare(before, after, source);
      // The tool goes with the correction, not with whatever flush carries it.
      if (features.length) window.NotesGate.audit.corrections(features, tool.id);
    }
    // `own` is false for a rejection, whose after side is the model's draft put
    // back rather than anything he wrote.
    if (window.VoiceCapture && own) {
      const why = window.VoiceCapture.capture(before, after, {
        tool: tool.id,
        register: tool.voiceRegister || null,
        source,
      });
      /* WHY THIS IS AUDITED, when the pair itself never leaves the browser.
         Because otherwise nobody can answer "is capture actually working". It
         already failed silently once - the gate refused every note naming a
         clinical technique, kept nothing, and the only way to find out was to
         ask him to read a button. A refusal reason is a short fixed string from
         a closed set, in the same counts-only trail as everything else here, so
         this carries no note content and cannot. */
      if (window.VoiceCapture.enabled()) {
        audit("capture", { outcome: why || "kept", pending: window.VoiceCapture.stats().pending });
      }
    }
  };

  /* ── Triage: ask before drafting ──────────────────────────────────────
     A note is only as good as what went into it, and the commonest failure is
     not a bad draft but a thin one - a behavior with no count, a program with
     no prompt level. Asking costs one cheap call and is the only moment the
     technician still has the session in their head.

     Triage is its own call with its own system prompt. The note conversation's
     prefix is what the 5-minute cache is keyed on and every revision replays
     it, so that prefix has to stay byte-identical from the first draft on. */

  const TRIAGE_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["sufficient", "readiness", "questions"],
    properties: {
      sufficient: { type: "boolean" },
      /* The bound lives in the prompt and in clampReadiness, never in the
         schema. The API refuses an integer carrying minimum or maximum, and it
         refuses the whole call, which is how all five tools lost their triage
         for a fortnight without any of them looking broken. */
      readiness: { type: "integer", description: "0 to 100." },
      questions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["field", "question", "suggestions", "bar"],
          properties: {
            field: { type: "string" },
            question: { type: "string" },
            /* Required, holding [] when there are none, rather than optional.
               The schema is shared by every tool and the model is constrained
               to it whether or not that tool's prompt mentions suggestions, so
               a key it must always emit is one it can never half-emit. */
            suggestions: { type: "array", items: { type: "string" } },
            /* Required and empty for the same reason, and the id alone rather
               than the rule it names. A tool whose prompt supplies no bar
               returns "", and the string that comes back is checked against a
               shape before anything reads it. */
            bar: { type: "string" },
          },
        },
      },
    },
  };

  const clampReadiness = (n) => Math.min(100, Math.max(0, Math.round(n)));

  /* These read window.NoteTriagePrompt, which no page loads since every tool
     moved its triage prompt into the prompt store (card DEV-111). They stay
     empty, and only a tool without serverPrompt would read them. */
  const TRIAGE_SYSTEM = (window.NoteTriagePrompt || {}).system || "";
  /* Between the tool's own prompt and the readiness block, so a tool that
     overrides the first still gets the candidate-answer mechanism. What a tool
     suggests ABOUT is its own prompt's business; how a suggestion is shaped and
     what makes one safe to accept by default is the same for all of them. */
  const TRIAGE_SUGGESTIONS = (window.NoteTriagePrompt || {}).suggestions || "";
  const TRIAGE_READINESS = (window.NoteTriagePrompt || {}).readiness || "";

  // The default above is written for session notes. A tool whose input is not a
  // session (a SAP is a program plan, with no counts and no "this session")
  // overrides both halves, because asking a plan how many times a behavior
  // occurred is worse than asking nothing.
  /* Up to three rounds. His note: the model need not give up after one,
     because a technician often answers two of three and the third only becomes
     answerable once the first two are on the table. The cap exists so this
     cannot turn into an interrogation, and the skip button is on screen the
     whole time. */
  const MAX_TRIAGE_ROUNDS = 3;

  /* The clinician's own words, labelled by the field they typed them into, and
     nothing else. Extracted from runTriage rather than written twice: the
     expert pass reads this too, and the two must be reading the SAME intake or
     a disagreement between them is a disagreement about the input rather than
     about the note. */
  const intakeBody = (scrubbed) =>
    tool.inputs
      .filter((f) => f.type === "textarea")
      .map((f) => `[${f.label}]${f.required ? " (required)" : ""}\n${(scrubbed[f.id] || "").trim() || "(empty)"}`)
      .join("\n\n");

  /* At most two, non-blank, and never longer than a sentence the technician
     would have typed themselves.

     The cap is a hard bound rather than a prompt request. Two is the number he
     asked for, and a question wearing five pre-accepted answers is no longer a
     question - it is a paragraph the tool wrote and dared them to read. */
  const MAX_SUGGESTIONS = 2;
  const MAX_SUGGESTION_CHARS = 220;

  /* The id of the standard a question came from, where the prompt gave the
     model one. It is not shown; it is what the audit trail carries, and it is
     the only way to find out which parts of the bar a technician's notes
     actually fail.

     Held to a shape rather than trusted, because this is a model-written string
     on its way into the one durable per-technician record the system keeps.
     "B4" is content-free. A sentence about a session is not, and the difference
     between them here is one regex. */
  const BAR_ID = /^[A-Z][0-9]{1,2}$/;
  const barId = (raw) => {
    const t = typeof raw === "string" ? raw.trim().toUpperCase() : "";
    return BAR_ID.test(t) ? t : "";
  };

  const normalizeQuestion = (q) => ({
    ...q,
    suggestions: (Array.isArray(q.suggestions) ? q.suggestions : [])
      .filter((t) => typeof t === "string" && t.trim())
      .map((t) => t.trim().slice(0, MAX_SUGGESTION_CHARS))
      .slice(0, MAX_SUGGESTIONS),
    bar: barId(q.bar),
  });

  /* How many questions the reading buys, his ruling of 2026-08-31: "Minimize
     them but a truly bad note may need more than 3 clarifications."

     The prompt states the same bands and this is the bound, because a prompt
     asked for two can still return five and the technician is the one who pays
     for the extra three. A missing reading keeps the three the tool asked for
     before there was a reading at all. */
  const QUESTION_CEILINGS = [
    { from: 85, ask: 1 },
    { from: 60, ask: 2 },
    { from: 30, ask: 3 },
    { from: 0, ask: 5 },
  ];
  const DEFAULT_QUESTION_CEILING = 3;
  const questionCeilingFor = (readiness) => {
    if (!Number.isFinite(readiness)) return DEFAULT_QUESTION_CEILING;
    const band = QUESTION_CEILINGS.find((b) => readiness >= b.from);
    return band ? band.ask : DEFAULT_QUESTION_CEILING;
  };

  /* One hyphen-joined token rather than an array, because the audit sanitiser
     keeps a short token and drops everything else, an array included. Deduped
     and cut to what the sanitiser accepts, and the key is left off entirely
     when there is nothing to say, so a key that arrives is a key that was
     meant rather than one dropped quietly on the way. */
  const AUDIT_TOKEN_MAX = 24;
  const barsFor = (questions) => {
    const seen = [];
    (questions || []).forEach((q) => {
      const id = q && q.bar;
      if (id && seen.indexOf(id) === -1) seen.push(id);
    });
    let token = "";
    seen.forEach((id) => {
      const next = token ? token + "-" + id : id;
      if (next.length <= AUDIT_TOKEN_MAX) token = next;
    });
    return token ? { bars: token } : {};
  };

  /* THE ROUND RIDES IN THE MESSAGE, AND NOT IN THE PROMPT.
   *
   * The page has counted rounds since triage was built and caps them at
   * MAX_TRIAGE_ROUNDS. It audited the number and then dropped it, so every round
   * read identically to the model and a technician on their third pass met the
   * same opening stance as on their first. bt_triage takes a stance per round
   * now, and this is the line that tells it which one it is on.
   *
   * IN THE USER MESSAGE ON PURPOSE. The system prompt is the cached prefix and
   * is replayed verbatim on every turn to keep it warm. A number that changes
   * every round would throw that cache away each time, which is the one cost
   * this feature must not carry.
   *
   * THE LINE EXPLAINS ITSELF, because runTriage is shared by every tool and only
   * bt's triage prompt has rungs. A bare "[ROUND 2 OF 3]" reaching sup, assess,
   * parent or sap would be a marker they were never taught to read, which is the
   * same shape of fault as a prompt promising a capability the runtime lacks. A
   * sentence saying what the round means is true for all five and needs no
   * prompt to have been changed first.
   *
   * The cap is stated rather than implied for the same reason "Round 3" alone
   * does not tell the model it is the last one, and the whole point of the third
   * rung is that it knows the note is written straight after it either way. */
  const runTriage = async (scrubbed, priorAnswers, round) => {
    let body = intakeBody(scrubbed);
    const n = Number.isFinite(round) && round > 0 ? Math.min(round, MAX_TRIAGE_ROUNDS) : 1;
    body += `\n\n[ROUND ${n} OF ${MAX_TRIAGE_ROUNDS}] This is question round ${n}, and there are at most ` +
      `${MAX_TRIAGE_ROUNDS}. After the last one the note is written from whatever has been answered by then.`;
    if (priorAnswers && priorAnswers.trim()) {
      body += "\n\n[ALREADY ANSWERED BY THE CLINICIAN]\n" + priorAnswers.trim() +
        "\n\nTreat everything above as part of their notes. Ask ONLY about what is still genuinely missing. " +
        "Never re-ask something they have answered, and never rephrase an answered question. " +
        "If nothing important is still missing, return sufficient: true.";
    }
    const r = await NotesGate.generateConversation({
      ...triageSystemFor(),
      messages: [{ role: "user", content: (tool.triageIntro || "CLINICIAN'S RAW NOTES:") + "\n\n" + body }],
      tool: tool.id,
      maxTokens: 600,
      expectKeys: ["sufficient", "questions"],
      responseSchema: TRIAGE_SCHEMA,
    });
    // The clinician reads these, so they get the same restore the draft gets.
    // An opaque token in a gap question is worse than useless: it asks about a
    // word the person cannot see.
    const parsed = NotesScrub.restoreOutput(r.parsed || {}, scrubMapRef.current);
    const questions = Array.isArray(parsed.questions) ? parsed.questions : [];
    // Absent or unparseable stays null rather than becoming a number, so the
    // Send lock falls back to the full minute and the ceiling to three. A
    // missing reading must not hand out the shortcut a ready note earns.
    //
    // Clamped here rather than trusted, because the schema cannot carry the
    // bound. One clamp at the boundary means every consumer reads the same
    // number - the audit trail included, which the clamp inside the old skip
    // cooldown never covered.
    const readiness = Number.isFinite(parsed.readiness) ? clampReadiness(parsed.readiness) : null;
    return {
      questions: parsed.sufficient
        ? []
        : questions.filter((q) => q && q.question)
            .slice(0, questionCeilingFor(readiness))
            .map(normalizeQuestion),
      readiness,
    };
  };

  // Draft the note. `extra` is the technician's answers to the triage questions,
  // already scrubbed; it rides along in the same first user message so the
  // conversation stays a single linear prefix.
  /* Ask the model to look again at its own draft.
   *
   * It names one measurable failure: a draft whose sentences all come out the
   * same length. That is the strongest machine signal there is, and the ask
   * quotes the draft's own numbers back, because "your last draft ran at N
   * words a sentence" is a fact where "vary your sentence length" is a
   * preference with nothing to check it against.
   *
   * Returns null when there is nothing worth a second call, so a note that
   * already varies costs one API call rather than two.
   */
  /* The gate is the WITHIN-SECTION figure, because the whole-note one mixes
     variation inside a section with movement between sections and a note can
     pass it while every section reads flat.

     WHERE THE NUMBER COMES FROM. It is the human 10th percentile across 108
     documents, which is the same rule the old whole-note floor followed: fire
     only on prose in the bottom decile of human-shaped writing. In absolute
     terms 0.383 is lower than the 0.45 it replaces, but the two measure
     different quantities and 0.45 sat below the whole-note 10th percentile of
     0.506, so this is if anything the more willing of the two to fire.

     A false fire costs one extra API call; a miss ships a flat note.
     REVISE_SPREAD_FLOOR stays as the fallback for a note whose sections are
     each too short to measure. */
  const REVISE_WITHIN_FLOOR = 0.383;
  const REVISE_SPREAD_FLOOR = 0.45;
  /* Below this there is nothing to judge. A coefficient of variation over four
     or five short sentences is noise, not a register signal, and spending a
     second API call to "fix" it would be acting on a number that means nothing.
     A real note runs 250 words and up; this only filters out the genuinely
     tiny ones. */
  const REVISE_MIN_SENTENCES = 8;
  const REVISE_MIN_WORDS = 120;

  /* THE SECOND PASS NOW HAS A SECOND REASON TO RUN, and it is the one the
     technician would otherwise have to fix by hand.

     Everything above measures how the draft is SHAPED. These two measure what
     it SAYS, and both numbers already exist by the time the draft is finalized:
     note-metrics counts the banned constructions, and hollow.js counts the
     sentences that name a category and a vague verb with nothing observable in
     them. Until now both were counted, audited, and acted on by nobody.

     WHY A FLOOR OF TWO RATHER THAN ONE. A single "supported" in a 300 word note
     is a word choice; three of them is the register. Firing on one would spend a
     call on almost every draft, and the cost of the call is latency the
     technician waits through. One hollow sentence is enough on its own, because
     a sentence with nothing in it is a whole sentence of nothing rather than a
     word inside a good one.

     These are cost controls and not measured thresholds, and they are written
     here as plain numbers so nobody has to go looking for the study that is not
     behind them. */
  const REVISE_CONSTRUCTION_FLOOR = 3;
  const REVISE_HOLLOW_FLOOR = 1;

  /* The two rules that hold whether or not a section was pointed at.
   *
   * Both come from faults he hit on the live tool. He asked whether something
   * belonged in the BCBA summary and the note was REWRITTEN rather than
   * answered. And on a move, content left the source section and never arrived
   * at the destination, so a move silently became a delete. */
  /* HOW A REVISION IS ALLOWED TO ANSWER, and the whole reason SAP plans were
     coming back gutted.
   *
   * The old contract - the one every tool still uses - asks for the COMPLETE
   * updated object with every unaffected section copied verbatim. On a session
   * note that is a few hundred tokens and models manage it. On a SAP it is
   * about 2,500 tokens of clinical prose that has to survive re-typing on every
   * single turn, and models do not re-type 2,500 tokens: they paraphrase. Every
   * paraphrase then diffs as a real change, so the clinician was shown whole
   * company-required sections struck through in red for a clarification they
   * asked about one figure.
   *
   * A tool with editsOnly names what it is changing instead. A section it does
   * not name is carried across byte-identical, so it produces no diff, so it
   * cannot shrink. `never` is the branch's own fabrication clause, kept
   * per-branch because each one is about a different kind of input. */
  const returnRule = (never) =>
    tool.editsOnly
      ? `Return ONLY the blocks you are changing, in "edits", each carrying that block's COMPLETE new text. A block you do not name is left exactly as it stands, so never name one in order to say it is unchanged, and never re-type the plan. Put any block that YOUR edit just made stale or self-contradictory into "dependents" - you changed the figure, so you are the one who knows which blocks quote it. Re-evaluate "hints", "design" and "conflicts". ${never}`
      : `Return the COMPLETE updated JSON object with ALL keys, copying every unaffected section verbatim. Re-evaluate "hints". ${never}`;

  const REVISION_RULES = [
    `IF THE CLINICIAN SAYS THEY ARE UNSURE about something clinical - whether a behaviour counts, whether a program should change, whether something is worth reporting - do not guess and do not decide for them. Put a short question for the supervising BCBA in "bcbaQuestion", phrased the way the technician would ask it. Leave it empty otherwise. This is not for uncertainty about wording or formatting, only about clinical judgement.`,
    `IF THE MESSAGE IS A QUESTION rather than an instruction to change something, answer it in "answer" and return every other key EXACTLY as it currently stands. Do not edit the note to answer a question. "Should this go in the summary?" is a question. "Move this to the summary" is an instruction.`,
    `A MOVE HAS TWO HALVES AND YOU MUST DO BOTH. If content should move from one section to another, remove it from the source AND write it into the destination in the same reply, and list the destination in "crossSection". Never take content out of a section without putting it somewhere, unless the clinician explicitly asked for it to be deleted.`,
  ].join("\n");

  const selfRevise = async (conversation, block, first) => {
    if (!window.NoteMetrics) return null;

    /* NARRATIVE SECTIONS ONLY, and that carries more weight now than it did.
       The register measurement in the audit reads every keyed section, which
       means it reads the tool's own option labels; "Not effective at addressing
       behaviors within session, additional support needed" contributes a
       vagueVerb hit on every note that selects it. An ask built off that number
       would name a word the model cannot change and did not write. Here the
       count comes off the prose the model is being asked to fix. */
    const draft = finalize(first.parsed);
    const prose = tool.formSections
      .filter((sec) => sec.kind === "narrative" && sec.key)
      .map((sec) => String(draft.output[sec.key] || ""))
      .filter(Boolean)
      .join("\n\n");

    const m = window.NoteMetrics.measure(prose);
    // Nothing to measure, or too little to judge: leave it.
    if (!m) return null;
    if (m.sentences < REVISE_MIN_SENTENCES || m.words < REVISE_MIN_WORDS) return null;

    // Judge the sections when they can be judged, and the whole note only when
    // they cannot. Quoting the figure that was actually tested keeps the ask
    // honest: "your sections vary by 36%" is checkable, and it is the number
    // this call was made on.
    const scoped = m.sectionCv !== null && m.sectionCv !== undefined && m.sections >= 1;
    const spread = scoped ? m.sectionCv : m.burstiness;
    const flat = spread < (scoped ? REVISE_WITHIN_FLOOR : REVISE_SPREAD_FLOOR);

    const banned = window.NoteMetrics.flagged(prose);
    const constructions = m.emptyAdverbs + m.participialCausals + m.abstractStates + m.vagueVerbs;
    const wordy = constructions >= REVISE_CONSTRUCTION_FLOOR && banned.length > 0;
    const hollow = draft.hollow >= REVISE_HOLLOW_FLOOR;

    // Nothing measured is wrong with it. This is the common case and it costs
    // the technician nothing.
    if (!flat && !wordy && !hollow) return null;

    /* ONE CALL, however many faults it carries. A draft that is flat AND wordy
       gets both named in the same ask rather than two rounds of latency, and
       the order runs from the one that changes the most text to the one that
       changes the least. */
    const where = scoped ? "within each section" : "across the note";
    const ask = ["Before I read this, look at your own draft again.", ""];

    if (flat) {
      ask.push(
        "Its narrative sentences average " + Math.round(m.meanLen) + " words, and " + where +
          " they vary by only " + Math.round(spread * 100) +
          "% around that. That is the problem: not the length, the SAMENESS.",
        "Uniform sentence length is the single strongest signal that prose was machine-written,",
        "and it is equally true whether every sentence is short or every sentence is long.",
        "",
        // These lines are joined with a newline, so a phrase split across two of
        // them is not the phrase any more. tests/self-revision.spec.js matches
        // "keep every checkbox" and caught exactly that. Keep each prohibition
        // whole on its own line.
        "Fix it INSIDE each section rather than between them. A note where every section reads at",
        "one flat pace, with all the variety sitting between sections, has the same problem in a",
        "different place. Put a short sentence next to a long one. Let a small fact be a short",
        "sentence. Join two related observations into one longer sentence where they belong together.",
        ""
      );
    }

    if (hollow) {
      ask.push(
        draft.hollow === 1
          ? "One sentence in this draft names a category, uses a vague verb, and reports nothing."
          : draft.hollow + " sentences in this draft name a category, use a vague verb, and report nothing.",
        'A sentence like "These strategies supported the client throughout the session" is a heading',
        "for an observation that never arrived. Replace each one with what was actually done and what",
        "the client actually did. If the notes do not tell you, cut the sentence rather than keeping",
        "the shape of it, and emit the hint that says the detail is missing.",
        ""
      );
    }

    if (wordy) {
      /* NAMING THE WORDS, not the count. "Your note has 4 flagged
         constructions" is a number the model cannot act on, and these strings
         come off the four fixed lists rather than out of the note, so nothing
         clinical is being quoted back. */
      ask.push(
        "It also uses " + banned.map(function (w) { return '"' + w + '"'; }).join(", ") + ".",
        "Each of those is a word standing where an observation should be. Say what happened instead:",
        'what the client did, what the technician did, how many times, how long. Where the notes do',
        "not give you that, cut the phrase rather than rewording it.",
        ""
      );
    }

    ask.push(
      "Change nothing about the clinical content: no new facts, no removed facts, no softened",
      "findings, and keep every checkbox exactly as it is.",
      "",
      "Return the COMPLETE JSON object with ALL keys, as before."
    );

    const next = [...conversation, { role: "user", content: ask.join("\n") }];
    const result = await runTurn(next, block);
    if (!result || !result.parsed) return null;
    return { ask: ask.join("\n"), result };
  };

  /* EVERYTHING A NOTE CARRIES, dropped so the next one starts from the intake.
     draftNote calls it, and so does Regenerate before its first round: a new
     process must not keep the previous note's conversation, marks, asks or
     specimen book while it asks its first questions. The goal-name check's
     intake and confirmations go with it, so a confirmed name on the last note
     never stands on the next one. */
  const forgetNote = () => {
    patchS({ output: null, proposal: null, conversation: [], questions: null, readiness: null, pendingValues: null, expert: null, corrections: null, markState: {}, askQueue: {}, heldOut: [], nomeText: null, draftIntake: null, goalConfirmed: {}, goalPicker: null, particulars: null });
    /* Again here, because the follow-up questions sit between Generate and this
       call with the last note still on screen, and a word typed into its table
       in that gap would otherwise be drawn into this new note. */
    forgetPutBack();
    taughtRef.current = false; // a new note may teach again; a revision may not
    styleTaughtRef.current = false;
    voiceTaughtRef.current = false;
    specimenBook.current = null;
  };

  const draftNote = async (scrubbedValues, extra) => {
    setLoading(true);
    forgetNote();
    /* `draftIntake` is what this draft is written from, as the model is sent it:
       the scrubbed boxes plus the answers to the follow-up questions. The goal
       name check reads it (goalFlags). forgetNote has just cleared the last
       note's confirmations. */
    const draftIntake = [
      ...tool.inputs.filter((f) => f.type === "textarea").map((f) => String(scrubbedValues[f.id] || "")),
      String(extra || ""),
    ].join("\n");
    draftIntakeRef.current = draftIntake;
    patchS({ draftIntake });
    try {
      let userMsg = tool.buildUserPrompt(scrubbedValues);
      if (extra && extra.trim()) {
        userMsg += ANSWERS_HEADER + extra.trim();
      }
      // Snapshot the technician's learned style for this whole conversation.
      // Empty for a new technician, and empty when the profile store is
      // unreachable - both give exactly the prompt that shipped before any of
      // this existed, which is the intended failure mode.
      const styleBlock = (S.styleCard && S.styleCard.block) || "";

      /* The sentence shape target for THIS note, drawn per note rather than per
         session. It carries two numbers: how much sentence length should move
         inside a section, and how far the average should move between sections.
         Two rather than one because the whole-note figure is their mixture and
         does not identify a shape; see profile-api/src/shape.js for the corpus
         that settles it.

         Per note rather than fixed, because a fixed target would fix one note
         while making a hundred notes identically flat, which is its own
         signature. The seed is this note's identity, so a revision redraws the
         same target and the cached prefix survives.

         Best effort by design: an unreachable profile store gives exactly the
         prompt that shipped before any of this existed. */
      const shapeSeed = tool.id + ":" + Date.now() + ":" + Math.random().toString(36).slice(2, 8);
      let shapeBlock = "";
      /* SLICE 6: the author's stored voice, read back with the same fetch.
         Built from ids and numbers in voice-read.js, so the text is the house
         dictionary and fixed sentences and nothing else. Empty for a technician
         with no stored voice, which drafts exactly as before. */
      let storedVoiceBlock = "";
      try {
        const withShape = window.NotesGate && NotesGate.styleCard
          ? await NotesGate.styleCard.get({ tool: tool.id, seed: shapeSeed })
          : null;
        shapeBlock = (withShape && withShape.shapeBlock) || "";
        storedVoiceBlock = window.NoteVoiceRead && withShape ? NoteVoiceRead.block(withShape.voice) : "";
      } catch (e) { shapeBlock = ""; storedVoiceBlock = ""; }

      /* The technician's voice for THIS note, measured from what they just
         typed. Separate from the style card: that is slow, cross-session and
         content-free; this is the energy they brought today and is thrown away
         on reload. Empty string when there is too little to read, which drafts
         exactly as before. */
      const voiceBlock = window.IntakeVoice
        ? window.IntakeVoice.block(
            tool.inputs.map((f) => String(scrubbedValues[f.id] || "")).join("\n") +
            (extra && extra.trim() ? "\n" + extra.trim() : ""),
          )
        : "";

      /* THE EXPERT READS THE SAME INTAKE AT THE SAME MOMENT.
       *
       * Fired here rather than awaited anywhere: the draft's control flow never
       * touches it, so the note arrives exactly when it always did and a slow
       * or broken expert costs nobody a note. It is a Haiku call against a
       * system prefix that is identical on every note and therefore cached, so
       * in practice it finishes inside the drafting turn and the reading is
       * already on screen when the draft lands.
       *
       * It is sent the intake ALREADY SCRUBBED, by the gate the drafting call
       * passed through - NotesScrub.review() replaced every name with the role
       * token before either call was made. The role token is what the clinician
       * wants left in the NOTE, so nothing puts a name back there and the note
       * says "[CLIENT] hit the table". The expert's quote of their own sentence
       * is the one place that is wrong, because a quote is theirs rather than the
       * model's, and expertForReader substitutes their word back for display
       * only. The string that goes anywhere near the model is still the token.
       *
       * runId guards a late arrival. A clinician who regenerates, or switches
       * tool and comes back, must not have the previous intake's reading
       * quietly attach itself to the note in front of them.
       */
      const expertSections = expertEnabled(tool.id) ? expertSectionIds(tool) : null;
      if (expertSections && window.NotesGate && NotesGate.expertPass) {
        const runId = String(Date.now()) + ":" + Math.random().toString(36).slice(2, 8);
        /* A new reading clears the answers with it. They are keyed by the
           expert's quote, so carrying them across would show a question as
           already answered on a reading that has just asked it again, which is
           the one case where a technician has something new to say. */
        patchS({ expert: { status: "running", runId }, claimAnswers: {}, expertAnswers: {}, expertSent: {} });
        const expertIntake = intakeBody(scrubbedValues) +
          (extra && extra.trim() ? "\n\n[ANSWERED FOLLOW-UP QUESTIONS]\n" + extra.trim() : "");
        NotesGate.expertPass({ tool: tool.id, intake: expertIntake, sections: expertSections })
          .then((raw) => {
            /* The expert quotes the clinician's own sentences back at them, so a
               finding reading "you wrote '[[T4]] clinic'" names a word they
               cannot see. Same restore as the draft. Role tokens are left alone
               by restoreOutput here as everywhere - expertForReader is what puts
               them back, in the register quote alone and for display alone. */
            /* Praise goes before anything reads it (issue #119, expert-praise.js):
               "what is the use in the expert saying 'this is good' to me? It
               just wastes space." Dropped here, once, so the panel's questions,
               the phrases to reword and the alert budget all read the same
               list. A finding that praises and also asks for something stays. */
            const read = raw ? expertForReader(NotesScrub.restoreOutput(raw, scrubMapRef.current), scrubMapRef.current) : raw;
            const praised = read && window.ExpertPraise ? ExpertPraise.drop(read) : read;
            /* And a finding that assumes a behavior stopped when the notes say
               it did not (issue #118): "how long until the vocalizations
               stopped?" asks about something that did not happen. It is kept
               and tagged, never dropped and never applied: a check raises a
               hint and does not act on its own (Atlas, the pass on #337). */
            const found = praised && window.NoteUnresolved ? NoteUnresolved.tagExpert(praised, expertIntake) : praised;
            patchS((s) => {
              if (!s.expert || s.expert.runId !== runId) return {};
              return { expert: found ? { status: "done", runId, ...found } : { status: "failed", runId } };
            });
            // Counts and enums only, never a word of a finding. What this
            // answers is the question the phase exists for: how much the expert
            // says on a real note, beside what the catalog said on the same one.
            if (found) {
              audit("expert_pass", {
                hints: (found.hints || []).length,
                register: (found.register || []).length,
                terms: (found.terms || []).length,
                dropped: found.hintsDropped || 0,
                praise: found.praiseDropped || 0,
                unresolved: found.unresolvedTagged || 0,
                inTokens: (found.usage && found.usage.input_tokens) || 0,
                cachedTokens: (found.usage && found.usage.cache_read_input_tokens) || 0,
                outTokens: (found.usage && found.usage.output_tokens) || 0,
              });
            }
          })
          // expertPass resolves rather than rejects on every failure it knows
          // about; this covers the ones it does not.
          .catch(() => patchS((s) => (s.expert && s.expert.runId === runId ? { expert: { status: "failed", runId } } : {})));
      }

      const conversation = [{ role: "user", content: userMsg }];
      patchS({ convStyleBlock: styleBlock + storedVoiceBlock + voiceBlock + shapeBlock });
      let r = await runTurn(conversation, styleBlock + storedVoiceBlock + voiceBlock + shapeBlock);
      conversation.push({ role: "assistant", content: r.rawText });

      /* One self-revision before the technician ever sees it.
         Measured on 2026-08-04: rewriting the prompt moved the uniformity score
         not at all, 26 either way, while two rounds of the technician revising
         by hand took it to 16. Revision is what works, so the tool does the
         first one itself rather than shipping a draft that needs it. His words:
         "It should already be trying for one revision at least."
         Best effort - a failure here keeps the first draft rather than costing
         anyone their note. */
      try {
        const polished = await selfRevise(conversation, styleBlock + storedVoiceBlock + voiceBlock, r);
        if (polished) {
          r = polished.result;
          conversation.push({ role: "user", content: polished.ask });
          conversation.push({ role: "assistant", content: polished.result.rawText });
        }
      } catch (e) { /* keep the first draft */ }

      draftReductionRef.current = (() => {
        try {
          return window.GoalCandidates
            ? window.GoalCandidates.score(intakeBody(scrubbedValues)).filter((c) => c.kind === "reduction").map((c) => c.name)
            : [];
        } catch (e) { return []; }
      })();
      const finalDraft = finalize(r.parsed, undefined, { particulars: true });

      /* THE CORRECTIONS PASS, before the technician ever reads the draft.
       *
       * Awaited rather than fired alongside, which is the opposite of the
       * expert pass above and for a reason: the expert writes a panel beside
       * the note, and this one writes the note. A technician who copied during
       * the gap would take away the uncorrected draft and never know a
       * correction existed, and "doing nothing ships all of it" would be false
       * for exactly the people least likely to wait.
       *
       * Best effort, like every other pass here. A null leaves the draft
       * standing with no marks, which is what shipped before this existed. */
      let corrected = finalDraft.output;
      let marks = null;
      let pass = null;
      if (correctionsEnabled(tool.id) && window.NotesGate && NotesGate.correctionsPass) {
        try {
          const draftSections = tool.formSections
            .filter((sec) => sec.kind === "narrative" && sec.key)
            .map((sec) => ({ id: sec.key, heading: sec.heading, text: String(finalDraft.output[sec.key] || "") }))
            .filter((d) => d.text.trim());
          passIntakeRef.current = intakeBody(scrubbedValues) +
            (extra && extra.trim() ? "\n\n[ANSWERED FOLLOW-UP QUESTIONS]\n" + extra.trim() : "");
          pass = draftSections.length
            ? await correctionsRound({
                tool: tool.id,
                intake: passIntakeRef.current,
                draft: draftSections,
              })
            : null;
        } catch (e) { pass = null; }
      }
      try {
        const built = draftMarks(finalDraft, pass);
        if (built && built.count) {
          marks = built;
          corrected = { ...finalDraft.output, ...NoteCorrections.outputFor(built.sections, {}) };
        }
        // Counts and enums only. Never a word of a correction, and never a
        // word of the note it corrected. `marks` stays the pass's own: a
        // restored particular is counted by the particulars event below.
        if (pass) {
          audit("corrections_pass", {
            sections: (pass.corrections || []).length,
            marks: built ? built.marks.filter((m) => !m.particular && passTouched(pass, m.id)).length : 0,
            dropped: pass.dropped || 0,
            inTokens: (pass.usage && pass.usage.input_tokens) || 0,
            cachedTokens: (pass.usage && pass.usage.cache_read_input_tokens) || 0,
            outTokens: (pass.usage && pass.usage.output_tokens) || 0,
          });
        }
      } catch (e) { /* keep the draft as it was written */ }

      patchS({
        output: corrected,
        // The corrected copy, not the draft: a correction nobody touched is
        // NoMe's work, and measuring from the draft counted it as typing.
        nomeText: corrected,
        conversation,
        generated: true,
        lastCallAt: Date.now(),
        corrections: marks,
        markState: {},
        askQueue: {},
        heldOut: [],
        goalPicker: buildGoalPicker(intakeBody(scrubbedValues)),
        particulars: particularRows(finalDraft.particulars),
        // Read off the draft rather than off `corrected`: the corrections pass
        // rewrites prose and never touches these, and reading the post-pass
        // copy would make a tool that has no design channel clear one it never
        // set.
        design: (finalDraft.output.design || []).length ? finalDraft.output.design : null,
        conflicts: (finalDraft.output.conflicts || []).length ? finalDraft.output.conflicts : null,
      });
      /* The count a technician is told has to be the count they can then go and
         look at. marks.count counts both ends of a move, because the note draws
         the sentence leaving and the sentence arriving; the drawer collapses
         that pair into the one event it was. Reporting the uncollapsed number
         here would have the status line say six and the drawer list five, with
         nothing on screen to explain the missing one. */
      const shownCount = (authorAidEnabled() && marks && window.ChangesDrawer)
        ? window.ChangesDrawer.countOf(marks, {}, correctionHeadings)
        : (marks ? marks.count : 0);
      pushThread("assistant", "status", marks
        ? "Drafted with " + shownCount + (shownCount === 1 ? " change" : " changes") +
          ", marked in the note.\n" +
          (authorAidEnabled()
            ? "Changes are listed under What changed."
            : "Click a check mark to undo or reword a change.")
        : "Drafted.\nClick a section or select a phrase to revise it.");
      // Register signals for the weekly audit. Numbers only, measured on the
      // draft the clinician is about to read, so a drift toward machine-uniform
      // prose shows up in the Friday email rather than in a detector months
      // later. Best effort by design: a measurement failure must never cost
      // somebody their note.
      let register = null;
      try {
        const body = tool.formSections
          .map((s) => (s.key ? finalOutput(r.parsed)[s.key] : ""))
          .filter(Boolean).join("\n\n");
        register = window.NoteMetrics ? window.NoteMetrics.measure(body) : null;
      } catch (e) { register = null; }

      /* absenceCut and absenceFlagged are how we find out whether the prompt
         rule is working, which is the question that started this. Counts only:
         the sentence itself is clinical text and never leaves the page. */
      audit("note_generated", {
        ...inputSizes(scrubbedValues),
        answered: extra && extra.trim() ? 1 : 0,
        absenceCut: finalDraft.cut,
        absenceFlagged: finalDraft.flagged,
      });
      /* The same question, asked of the three rules the post-pass enforces
         rather than requests. zeroRecast counts the participials it moved,
         hollowSaid the contentless sentences it left alone, misplacedStrategy
         the strategies narrated under the wrong heading. All three are how we
         find out whether the prompt wording is landing, and all three are
         counts: a clinical sentence never travels to the audit endpoint
         because a rule fired on it.

         ITS OWN EVENT, for the reason note_register is its own event. The
         sanitiser keeps the first 12 keys and drops the rest in silence, and
         inputSizes is spread in first, so a tool that grows a sixth intake box
         would take these three off the end of note_generated and nothing
         anywhere would say so. bt has five today and the payload would have
         stood at eleven, which is a margin of one. */
      audit("note_postpass", {
        zeroRecast: finalDraft.recast,
        hollowSaid: finalDraft.hollow,
        misplacedStrategy: finalDraft.misplaced,
        /* How often the tool has to say this because the model did not. Read
           beside the antecedent_effect_unstated count on note_hints, which is
           how often the model said it itself: the two together answer whether
           the model drops the hint, which was the open question one live note
           could not settle. */
        effectUnstated: finalDraft.effectUnstated,
        // Issue #118: stopped claims flagged. Nothing is recast.
        stoppedClaims: finalDraft.stoppedClaims,
      });
      /* ITS OWN EVENT, for the same reason note_postpass is. This payload is
         as wide as the number of codes a draft raised, so folding it into
         another event would put both over the sanitiser's twelve-key cap on
         exactly the notes that raised the most gaps, which are the notes worth
         measuring. An empty object is a real reading and is sent as one: it
         says the model found nothing to raise, which is different from the
         tool never having asked. */
      audit("note_hints", hintCodeCounts(finalDraft.output && finalDraft.output.hints));
      /* The particulars check (DEV-3): how many the first draft lost, by kind,
         and how many went back in or to the panel. Its own event, counts only,
         and zeros when particulars.js is missing. Not sent for a tool that
         takes no kinds (sap), which never ran it. */
      if (finalDraft.particulars) audit("particulars", particularCounts(finalDraft.particulars));
      // Its own event, not merged into note_generated: the metric sanitiser
      // caps a payload at 12 numeric keys and silently drops the overflow, so
      // sharing a budget would quietly lose whichever signals sorted last.
      if (register) {
        /* HOW FAR THE NOTE RAN PAST ITS SOURCE, as a ratio, numbers only.
           Two hand measurements on 2026-08-16 landed in opposite directions on
           the same tool: one intake compressed 498 words to 258, another
           expanded 264 to 638 and read as padded. Two points settle nothing,
           which is exactly why this is measured on every note from here rather
           than argued from those two. Nothing but the ratio and the intake size
           leaves the page, and neither can be turned back into what anyone
           wrote. */
        const intakeWords = tool.inputs
          .map((f) => String(scrubbedValues[f.id] || ""))
          .join(" ").split(/\s+/).filter(Boolean).length;
        audit("note_register", {
          intakeWords,
          expansion: intakeWords ? Math.round((register.words / intakeWords) * 1000) / 1000 : 0,
          sentences: register.sentences,
          words: register.words,
          meanLen: register.meanLen,
          burstiness: register.burstiness,
          // The two the shape profile is actually learned from. Sent as their
          // own keys rather than replacing burstiness, which the score and the
          // Friday report both still read.
          sectionCv: register.sectionCv,
          sectionStep: register.sectionStep,
          sections: register.sections,
          openerVariety: register.openerVariety,
          repeatRate: register.repeatRate,
          actorRate: register.actorRate,
          clientRate: register.clientRate,
          imperativeRate: register.imperativeRate,
          topOpener: register.topOpenerRepeat,
          /* THE REGISTER REMEDIATION, WHICH USED TO STOP HERE. note-metrics has
             counted these four constructions since the day the bans shipped and
             the counts never left the browser, so the Friday report could not
             say whether the thing that took a real note from 53% to 0% was
             still holding. Density for the trend, and the four separately so a
             regression can be attributed rather than only noticed. */
          flaggedPer100: register.flaggedPer100,
          emptyAdverbs: register.emptyAdverbs,
          participialCausals: register.participialCausals,
          abstractStates: register.abstractStates,
          vagueVerbs: register.vagueVerbs,
          score: register.score,
        });
      }
    } catch (e) {
      patchS({ error: NotesGate.displayError(e) });
      pushThread("assistant", "status", "Request failed. " + NotesGate.displayError(e));
      reportError(tool.id, e);
    } finally {
      setLoading(false);
    }
  };

  /* At most this many misfiled strategies are raised before a draft. */
  const MAX_MISFILED_ASKS = 2;

  /* A finding, written as something a technician can answer.

     IT NAMES THE BOXES BY THEIR FORM LABELS, which is why this lives here and
     not in hollow.js: hollow.js knows the sections of a note and has never
     known what the intake looks like. A technician is looking at a screen of
     boxes, and "belongs with the consequence strategies" does not say which one
     of them to drag it to.

     IT ENDS IN AN ALTERNATIVE, because his exception is real: "A strategy that
     genuinely ran in both roles in one session is narrated in both, and that is
     not an error." So the second half of the sentence is not politeness. It is
     the case where the tool is wrong and the technician is right, and answering
     it puts their own reason into the note.

     No suggestions. The answer here is a sentence only the technician can
     write, and a pre-accepted one would put the tool's guess in their note. */
  const inputLabel = (id) => {
    const f = tool.inputs.find((x) => x.id === id);
    return f ? f.label : id;
  };

  const misfiledQuestion = (f) => ({
    field: f.input,
    /* THE FLAG THE GATE READS. Below the readiness bar the tool refuses to
       draft until one round is answered, and that refusal is a statement about
       how thin the NOTE is. A misfiled strategy says nothing about that, so a
       row the tool put there itself must never be the thing holding someone at
       the panel. See gateHolds and the skip wait below. */
    injected: true,
    question: `${f.label} is under “${inputLabel(f.input)}”, and it reads as a ${f.homeLabel} strategy. `
      + `Move it to “${inputLabel(f.homeInput)}”, or say how it ran here.`,
    suggestions: [],
    bar: "B9",
  });

  /* A refusal that comes from the word floor shows every short outline at once
     and puts the cursor in the one that is furthest short, because the message
     alone names sections and makes the technician hunt for them. */
  const refuseGenerate = (err) => {
    const short = wordPlan ? MinWords.shortfall(wordPlan, S.values, inputLabel) : [];
    patchS({ error: err, wordsRevealed: short.length > 0 });
    if (short.length > 0) {
      const el = document.getElementById("field-" + short[0].id);
      if (el) { el.focus(); if (el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "smooth" }); }
    }
  };

  const handleGenerate = async () => {
    const err = tool.validate(S.values);
    if (err) { refuseGenerate(err); return; }
    if (!NotesGate.isLoggedIn()) { NotesGate.openLogin(); return; }
    patchS({ error: "", thread: [], annotation: null, panelDraft: "" });
    // New generate, new tokens: the scrub below remints [CLIENT] for this
    // intake, so a word typed for the last note's [CLIENT] goes now.
    forgetPutBack();
    const review = await scrubGate(intakeFields());
    if (!review) return;
    pendingStaleRef.current = false;
    const scrubbed = scrubValues(review.map);
    /* A NEW PROCESS FROM THE RAW INTAKE, his ruling of 2026-10-02: "regenerate
       starts again with the raw input as a new process rather than continuing
       with the previous conversation." Revising is the panel's Send; this
       button is the other decision. So the previous note goes before the first
       round, not only when the next draft lands: its conversation, its marks
       and asks, the half-written answers to its round, and the triage state.
       Answers typed in place are keyed by question index, so left standing
       they would fill the new round's boxes, count toward its 25 characters
       and be sent as answers to questions they were never written for. */
    forgetNote();
    patchS({
      answerDrafts: {}, suggestState: {}, triageAnswers: "", triageRound: 0, answeredRounds: [],
      routingAsks: null, design: null, conflicts: null, bcbaOffer: "", claimAnswers: {}, expertAnswers: {}, expertSent: {},
    });
    setLoading(true);
    setPanelOpen(true);
    let questions = [];
    let readiness = null;
    try {
      const triage = await runTriage(scrubbed, "", 1);
      questions = triage.questions;
      readiness = triage.readiness;
    } catch (e) {
      // Triage is an assist, not a gate. If it fails the note still gets
      // written - losing a question is a far smaller harm than refusing to
      // draft for a technician with eight notes left to file.
      reportError(tool.id, e);
    }
    /* THE WRONG-SECTION CHECK, RUN ON THE INTAKE. It costs no call, so it runs
       whether or not triage answered, and it goes FIRST because it is the one
       finding on the list that is a match against the tool's own published
       table rather than a judgement about a note.

       IT INFORMS AND IT NEVER BLOCKS. It is a row in a panel that was already
       going to open, beside questions that already carry a skip button; nothing
       here touches Generate. His standing rule is that the paperwork barrier
       comes down and the reporting barrier never does, and a technician who
       genuinely ran a strategy in both roles answers in one line and moves on.

       CAPPED, and the cap is the same argument as the question ceiling. Two
       findings is a technician who has something to fix; five is a wall, and a
       wall gets skipped whole. */
    const misfiled = window.NoteHollow && window.NoteHollow.misplacedInput && tool.strategyOwnership
      ? window.NoteHollow.misplacedInput(scrubbed, tool.strategyOwnership).slice(0, MAX_MISFILED_ASKS)
      : [];
    if (misfiled.length) questions = misfiled.map(misfiledQuestion).concat(questions);

    if (questions.length) {
      setLoading(false);
      /* `misfiled` beside `asked` rather than folded into it. The two count
         different things - one is what the model could not tell from the note,
         the other is what the tool knew for certain before it read one - and a
         single total would answer neither question later. */
      audit("gap_questions", { asked: questions.length, misfiled: misfiled.length, round: 1, readiness, ...barsFor(questions) });
      patchS({ questions, readiness, pendingValues: scrubbed, triageAnswers: "", triageRound: 1, answeredRounds: [], suggestState: {}, generated: true });
      return;
    }
    audit("gap_questions", { asked: 0 });
    await draftNote(scrubbed, "");
  };

  /* HOW LONG SEND STAYS LOCKED on a round of revisions nobody has answered.
     His ruling, 2026-09-28, replacing the drain on the old "Use these and
     generate" button: "Just have the send one be the one that times out for a
     minute if the note had revisions and no round of feedback has been provided
     yet. They cannot send until the timer is done, or if they type at least 25
     characters in the large bottom text field."

     Revisions are the candidate answers a model-asked question carries: the
     rows the aid flag heads "Suggested by NoMe:". A round of feedback is
     the technician's Send on that round. A round with no candidates has nothing
     to read first and never locks.

     ONLY UNTIL THE FIRST FEEDBACK, his reading approved 2026-10-02 after #218
     shipped a lock on every round. His words were "no round of feedback has
     been provided yet", so once the technician has sent once in a note's
     rounds, a later round on that note opens straight away. A new note starts
     at round 1 again and locks again. The round counter already carries this:
     only a Send moves it past 1, and Generate puts it back to 1.

     The same wait on every tool, his earlier ruling: "yeah, it should lock my
     drafters as well." And still a wait, NOT a block: a tired technician at 7pm
     with eight notes left must never be trapped, so it ends on its own.

     A READY NOTE WAITS NOT AT ALL, his ruling of 2026-08-06 ("the floor is 0
     for 85% or better"), kept: the price exists because skipping was cheaper
     than reading, and on a note the model calls complete there is nothing to
     read. A missing reading gets the full wait. The wait is 30 seconds, his ruling of
     2026-10-09: "locking for a minute feels offputting. 30 seconds is plenty
     of hangtime." */
  const SEND_LOCK_SECONDS = 30;
  const SKIP_FREE_AT_READINESS = 85;

  /* Below the bar the tool refuses to draft until one round is answered. His
     ruling of 2026-08-31: "It should refuse a draft without an initial revision
     if the bar isn't met", and on what those questions should be like, "Make
     them try again. Try to give them minimal prompts to get the information
     needed across objections."

     THREE THINGS DO NOT GATE, and each is deliberate.

     A missing reading never gates. Triage that failed is an assist that failed,
     and refusing to draft over it would turn a lost question into a lost note.

     The second round never gates. One mandatory round is what he asked for, and
     a gate that could hold someone twice is a gate that could hold them
     forever.

     A chosen suggestion opens it, because a chosen suggestion IS the answer.
     It carries the technician's own words into the note, so a draft built on one
     is not the empty draft this refuses.

     EVERY TOOL, INCLUDING HIS OWN, on the same ruling that put the skip wait on
     all five: "should lock my drafters as well." A thin note is thin whoever
     wrote it. */
  const BAR_READINESS = SKIP_FREE_AT_READINESS;

  /* A FOURTH THING THAT DOES NOT GATE, and I raised this barrier myself
     building the pre-draft wrong-section check.

     That check puts a row in this same list, and the row is not a question
     about the note: it is a regex match against the tool's own strategy table.
     A thin note that also has a strategy in the wrong box could therefore
     arrive with no skip button on screen at all, held there by a finding the
     technician cannot answer by writing a better note. That is the reporting
     barrier being raised by a paperwork check, which is the one trade this tool
     never makes.

     Readiness is a reading of the note and a misfiled strategy does not change
     it, so the gate and the wait both read the questions the MODEL asked and
     ignore the ones the tool injected. A real question beside a finding still
     holds, unchanged. */
  const modelAsked = () => (S.questions || []).some((q) => !q.injected);

  /* AND AN ANSWER TYPED IN PLACE OPENS IT, for the same reason a kept
     suggestion does: it is the answer. The gate exists to refuse an EMPTY
     draft, and a technician who has written two sentences under the question
     that asked for them has not given an empty one.

     This is not a nicety. Once the questions moved onto the page the panel
     stopped carrying its own answer box, so a gate that could only be opened by
     keeping a suggestion would leave a technician who typed a real answer with
     nothing on screen to press. The first version of the floor plan did exactly
     that, and three tests in question-inline.spec.js hold it shut. */
  const gateHolds = () => modelAsked() &&
    (S.triageRound || 1) === 1 &&
    Number.isFinite(S.readiness) &&
    S.readiness < BAR_READINESS &&
    acceptedSuggestions().length === 0 &&
    !answeredInPlace();

  // Injected rows are the tool's own findings, not the model's wording, so they
  // are never revisions to read.
  const hasUnansweredRevisions = () =>
    (S.questions || []).some((q) => !q.injected && (q.suggestions || []).length > 0);

  const feedbackGiven = () => (S.triageRound || 1) > 1;

  const sendLockSeconds = () => {
    if (!hasUnansweredRevisions()) return 0;
    if (feedbackGiven()) return 0;
    if (Number.isFinite(S.readiness) && S.readiness >= SKIP_FREE_AT_READINESS) return 0;
    return SEND_LOCK_SECONDS;
  };

  /* What the technician has written in the answer fields under the questions
     on the page, counted the way the bottom field is counted: each field
     trimmed, so padding is not writing. His reading approved 2026-10-02: an
     answer typed in place counts toward the 25 characters, together with the
     bottom field, and a technician who answered in place does not wait the
     minute. The question text is not counted, which is why this does not read
     the length of answeredInPlace().

     His ruling 2026-10-03: the panel's own-words row counts as well, so the
     lock reads the same with and without ?aid=1. Without the floor plan, that
     row is where a technician answers a question in place. It counts once it
     is saved (Enter or leaving the field), the moment it becomes an answer
     the Send would carry, and only while it is the accepted choice. */
  const inPlaceChars = () => {
    const drafts = S.answerDrafts || {};
    return (S.questions || []).reduce(
      (n, _q, qi) => n
        + String(drafts[qi] == null ? "" : drafts[qi]).trim().length
        + String(ownAnswer(qi) || "").trim().length,
      0,
    );
  };

  /* ── The candidate answers under each question ────────────────────────────
     NOTHING STANDS UNTIL THE TECHNICIAN CHOOSES IT. His ruling, 2 Oct 2026
     (finding 6): "yes stop the prepick." The first suggestion used to be
     accepted by default, so a technician who pressed Send without touching
     anything sent NoMe's words as their own answer. A question left alone now
     goes to the model as NOT_REFINED instead (see answerBlock).

     The prompt rule still holds and still matters: a suggestion rephrases
     something the technician already wrote and never supplies a fact they did
     not report, so choosing one re-surfaces their own observation.

     ONE QUESTION TAKES ONE ANSWER, ruled 2026-09-10. "Doing nothing keeps all
     of them" was written when a question carried a single candidate. The cap is
     two, and two candidate answers to one question are ALTERNATIVES: the SAP
     triage prompt says so outright, telling the model to offer the competing
     readings of a coherence conflict as the suggestions and to never pick one
     for the clinician. Accepting both then sent both, so a note came back
     saying the program ran most-to-least AND ran a prompt delay. He hit it on
     the SAP drafter and ruled it for all five tools: a note carrying two
     accounts of the same event is a worse record than a plan carrying two
     options. So one stands and the rest are struck, and picking a struck one
     moves the pick rather than adding to it. */
  const suggestKey = (qi, si) => qi + ":" + si;

  const suggestionCount = (qi) =>
    (((S.questions || [])[qi] || {}).suggestions || []).length;

  /* An explicit decision wins. With none, nothing stands: no pre-pick, his
     ruling of 2 Oct 2026. */
  const suggestionAccepted = (qi, si) => {
    const st = (S.suggestState || {})[suggestKey(qi, si)];
    /* HIS RULING, 2026-09-22: the own-words field is option N + 1 and selection
       is exclusive and ipso facto. The own slot is accepted when it holds text
       and has not been deselected by a row being checked. It has no default of
       its own: with nothing typed there is nothing to accept. */
    if (si === "own") return !!(st && typeof st.text === "string" && st.text.trim()) && !(st && st.reverted);
    if (st && typeof st.reverted === "boolean") return !st.reverted;
    return false;
  };

  const suggestionText = (qi, si, raw) => {
    if (!suggestionAccepted(qi, si)) return "";
    const st = (S.suggestState || {})[suggestKey(qi, si)];
    return st && typeof st.text === "string" ? st.text : raw;
  };

  /* In the order they were offered, so the answer reads down the questions.

     The `:own` slot is the empty third row his 2026-09-21 ruling added. It
     carries whatever the technician typed in their own words, and it rides out
     with the accepted suggestions rather than on a path of its own, so the
     model reads it in the same turn and can tell for itself whether it is a
     rewording of the question's answer or something for the expert. */
  const ownAnswer = (qi) => {
    if (!suggestionAccepted(qi, "own")) return "";
    const st = (S.suggestState || {})[qi + ":own"];
    return st && typeof st.text === "string" ? st.text : "";
  };

  const acceptedSuggestions = () =>
    (S.questions || [])
      .flatMap((q, qi) => [
        ...(q.suggestions || []).map((raw, si) => suggestionText(qi, si, raw)),
        ownAnswer(qi),
      ])
      .filter((t) => t && t.trim());

  /* EACH ANSWER TRAVELS WITH THE QUESTION IT ANSWERS. Approved 2026-10-02,
     from a production Supervision note with wrong goal names and repeated
     facts. The picks and the own-words rows used to go out as bare lines with
     nothing saying which question each one answered, so the model could not
     attach an answer to a goal and tacked it on at the end of the note.

     `drafts` are the answers typed in place under each question. `free` is the
     panel's own box, which belongs to no single question: it is written under
     every question that has no other answer, because in the panel that box is
     the only way to answer them, and on its own when every question already
     has one. */
  const answerPairs = (drafts) =>
    (S.questions || [])
      .map((q, qi) => {
        const picked = (q.suggestions || []).map((raw, si) => suggestionText(qi, si, raw));
        const typed = (drafts || {})[qi];
        const answers = [...picked, ownAnswer(qi), typed == null ? "" : typed]
          .map((t) => String(t || "").trim())
          .filter(Boolean);
        return { question: q && q.question ? String(q.question).trim() : "", answers };
      });

  /* What goes through the scrub gate: every question and answer on a line of
     its own, the shape answeredInPlace has always sent. The Q: and A: labels
     are added AFTER the scrub, so a label never puts a capitalised word in
     mid-line where the name detector would read it as a name. The open
     questions go through it with or without the panel's box, because with the
     box empty they go out marked NOT_REFINED (see answerBlock). */
  const answerScrubText = (pairs, free) => {
    const open = pairs.filter((p) => !p.answers.length).map((p) => p.question);
    return [
      ...pairs.filter((p) => p.answers.length).flatMap((p) => [p.question, ...p.answers]),
      ...open,
      free,
    ].filter(Boolean).join("\n");
  };

  /* The labelled form the model reads. `out` is the scrub, applied to each
     piece on its own; applyMap is deterministic per string, so a piece comes
     out exactly as it would inside the whole.

     A question with nothing chosen and nothing typed, and no panel box to
     answer it, goes out as its own pair with A: NOT_REFINED. No pre-pick (his
     ruling, 2 Oct 2026) means such a question is now common, and his wording
     of 3 Oct 2026 is "send as 'not refined' so I can have that distinction". */
  const answerBlock = (pairs, free, out) => {
    const qLine = (q) => (q ? ["Q: " + out(q)] : []);
    const answered = pairs
      .filter((p) => p.answers.length)
      .map((p) => [...qLine(p.question), ...p.answers.map((a) => "A: " + out(a))].join("\n"));
    const open = pairs.filter((p) => !p.answers.length && p.question);
    const loose = free
      ? (open.length
        ? [[...open.flatMap((p) => qLine(p.question)), "A: " + out(free)].join("\n")]
        : [out(free)])
      : open.map((p) => [...qLine(p.question), "A: " + NOT_REFINED].join("\n"));
    return [...answered, ...loose].join("\n\n");
  };

  /* The same round as answerBlock sends it, in the words on screen, for the
     earlier-rounds chip. The panel's box answers every open question, as it
     does in what is sent; with no box an open question shows as not refined.
     A box with no open question to answer is its own row. */
  const roundAsShown = (round, pairs, free) => {
    const loose = String(free || "").trim();
    const open = pairs.some((p) => !p.answers.length && p.question);
    const rows = pairs
      .filter((p) => p.question)
      .map((p) => ({ question: p.question, answers: p.answers.length ? p.answers : (loose ? [loose] : []) }));
    return { round, pairs: loose && !open ? [...rows, { question: "", answers: [loose] }] : rows };
  };

  /* THE NOTE'S WHOLE MAP, not this scrub's share of it. The question on screen
     was restored, so it holds words the intake sent as tokens. This scrub mints
     a fresh token for such a word, and sending that would hand the model an
     answer about a goal it was never told about. The carried map holds the
     intake's token first (mergeMaps keeps the earlier entry ahead of a later
     one of the same length), so the word goes back out as the token the intake
     used. It also masks a name the intake carried that this scrub alone would
     have missed. */
  const scrubAnswer = (text) => boxApply(text, scrubMapRef.current || []);

  /* Picking one drops its alternatives. Dropping the one that stands leaves the
     question with NO answer, which is a state they are allowed to be in and is
     the safe one: the drafter then designs that mechanic from the standing
     defaults rather than from a reading nobody chose. */
  const toggleSuggestion = (key) => {
    const parts = String(key).split(":");
    const qi = Number(parts[0]), si = Number(parts[1]);
    const next = { ...(S.suggestState || {}) };
    const setReverted = (k, reverted) => {
      next[k] = { ...(next[k] || {}), reverted: reverted };
    };
    const slot = parts[1] === "own" ? "own" : si;
    const picking = !suggestionAccepted(qi, slot);
    setReverted(key, !picking);
    if (picking) {
      /* Ipso facto: checking one deselects the rest, and the own field is one of
         the rest. Its text is kept, only its standing goes, so a technician who
         changes their mind has not lost what they typed. */
      const n = suggestionCount(qi);
      for (let j = 0; j < n; j++) {
        if (j !== slot) setReverted(suggestKey(qi, j), true);
      }
      if (slot !== "own") setReverted(qi + ":own", true);
    }
    patchS({ suggestState: next });
  };

  /* APPROVE IS A FOURTH ANSWER, and it is the one the old contract had no room
     for. Reverting, rewording and doing nothing were all it could tell apart,
     and doing nothing is the weakest evidence there is: a technician who never
     read the sentence and one who read it and agreed both leave the same trace.

     Approving changes nothing in the note. The sentence was already in. What it
     changes is what the profile is allowed to conclude, which is the whole
     reason it is worth a tap. */
  const approveSuggestion = (key) => {
    const prev = (S.suggestState || {})[key] || {};
    patchS({ suggestState: { ...(S.suggestState || {}), [key]: { ...prev, approved: true, reverted: false } } });
    audit("suggestion_approved", { round: S.triageRound || 1 });
  };

  /* One word for where a suggestion stands, derived rather than stored, so the
     row and the answer that gets sent can never disagree.

     Order matters. A technician who reworded a sentence and then removed it has
     done the strongest thing available and then withdrawn it, and the row has to
     say removed, because that is what the note now does. */
  const suggestionDisposition = (qi, si) => {
    const st = (S.suggestState || {})[suggestKey(qi, si)] || {};
    /* "open" is a row nobody has decided about yet, which with no pre-pick is
       how every row arrives. It is not in the note, and calling it removed
       would report a decision nobody made. */
    if (!suggestionAccepted(qi, si)) return typeof st.reverted === "boolean" ? "reverted" : "open";
    if (typeof st.text === "string") return "edited";
    if (st.approved) return "approved";
    return "default";
  };

  /* SAVING AN EDIT CHOOSES THE ROW. His review of #235: "On save, it selects
     that item if unselected." This used to be the other way round, with the
     wording and the standing kept apart so a row could be reworded and left
     undone. A saved edit is now a decision to use those words, on the panel
     row and on the aid row alike. */
  const editSuggestion = (key, text) => {
    const prev = (S.suggestState || {})[key] || {};
    const next = { ...(S.suggestState || {}), [key]: { ...prev, text: text } };
    /* Keying your own words is how you decline what was offered. His ruling:
       one option given, a second lets them key their own, and that is ipso
       facto the choice. So saving text into the own slot picks it and
       deselects every preloaded row; saving it empty un-picks it, which is
       how the question goes back to having no answer at all. */
    const parts = String(key).split(":");
    // Picking it drops its alternatives and the own row, as a checkmark does.
    if (parts[1] !== "own") {
      const qi = Number(parts[0]);
      const n = suggestionCount(qi);
      for (let j = 0; j < n; j++) {
        const k = suggestKey(qi, j);
        if (k !== key) next[k] = { ...(next[k] || {}), reverted: true };
      }
      next[qi + ":own"] = { ...(next[qi + ":own"] || {}), reverted: true };
      next[key] = { ...next[key], reverted: false };
    }
    if (parts[1] === "own") {
      const qi = Number(parts[0]);
      const has = typeof text === "string" && text.trim().length > 0;
      next[key] = { ...next[key], reverted: !has };
      if (has) {
        const n = suggestionCount(qi);
        for (let j = 0; j < n; j++) next[suggestKey(qi, j)] = { ...(next[suggestKey(qi, j)] || {}), reverted: true };
      }
    }
    patchS({ suggestState: next });
  };

  /* HOW EACH QUESTION GOT ITS ANSWER, one word per question, derived rather
     than stored so the line sent to the model and the count audited below can
     never disagree.

       accepted_as_is   a suggestion chosen and left in NoMe's words
       edited           a suggestion chosen and then reworded
       own_words        the own-words row, or an answer typed in place under
                        the question (`drafts`, the floor plan's boxes)
       not_refined      nothing chosen and nothing typed

     A chosen suggestion wins over an in-place answer beside it, because the
     suggestion is the row the technician decided on. */
  const answerKind = (q, qi, drafts) => {
    const picked = (q.suggestions || [])
      .map((raw, si) => ({ raw: String(raw || "").trim(), said: String(suggestionText(qi, si, raw) || "").trim() }))
      .find((p) => p.said);
    if (picked) return picked.said === picked.raw ? "accepted_as_is" : "edited";
    const typed = String((drafts || {})[qi] == null ? "" : drafts[qi]).trim();
    if (ownAnswer(qi).trim() || typed) return "own_words";
    return "not_refined";
  };

  /* A QUESTION LEFT ALONE IS SAID TO BE LEFT ALONE. With no pre-pick (his
     ruling, 2 Oct 2026), a question the technician did not touch has no answer
     standing, and the model is told so in words rather than by silence:
     answerBlock sends it as Q: <question> then A: NOT_REFINED. His wording, 3
     Oct 2026: "send as 'not refined' so I can have that distinction." Silence
     read as "nothing to add", and a model reading the answers cannot tell a
     skipped question from one it never asked.

     The panel's bottom box answers no single question, so with text in it the
     open questions are written above it instead (answerBlock). */
  const NOT_REFINED = "(not refined)";

  /* TRACKED, NOT REPORTED. His words, 3 Oct 2026: "I do want some reporting on
     BT note tool use so that I can guide their performance. Can't do that
     blind. It is a little oos for now, but let's track accepted-as-is". So
     every Send that finishes a round records how its questions were answered,
     as four counts and the round. Counts only, never a word: the worker keeps
     this event to its integer keys (AUDIT_INTEGER_KEYS in _worker.js), so not
     even a short slug can ride in it. The view that reads it is on his Later
     list. */
  const auditTriageAnswers = (drafts) => {
    const counts = { accepted_as_is: 0, edited: 0, own_words: 0, not_refined: 0 };
    (S.questions || []).forEach((q, qi) => { counts[answerKind(q, qi, drafts)] += 1; });
    audit("triage_answers", { ...counts, round: S.triageRound || 1 });
  };

  /* Whether one of NoMe's own suggestions is chosen, the own-words rows aside.
     A chosen suggestion is an answer, so it opens the Send wait the way 25
     characters do (proposed 2026-10-03, flagged in the PR for his ruling): a
     technician who agrees with what was offered is not made to wait the minute
     to say so. Own words stay on the 25 characters, his 2026-10-03 ruling. */
  const suggestionPicked = () =>
    (S.questions || []).some((q, qi) =>
      (q.suggestions || []).some((_raw, si) => suggestionAccepted(qi, si)));

  /* An empty Send is the ACCEPT path for the suggestions, and that is
     deliberate. It used to be its own button, "Use these and generate"; his
     ruling of 2026-09-28 folded it into the paper airplane (sendFromPanel).

     A technician whose only answer is "yes, those two are right" has nothing to
     type. Dropping their suggestions here would mean the one interaction cheap
     enough to actually get used is the one that throws itself away.

     The gate runs over them rather than around them, because a technician who
     reworded one may have typed a name into it. An untouched suggestion came
     from already-scrubbed input, so it passes through unchanged. */
  const skipQuestions = async () => {
    // Checked here as well as drawn, so a stale render cannot walk past it.
    if (gateHolds()) return;
    const taken = acceptedSuggestions();
    audit("gap_questions", {
      skipped: (S.questions || []).length,
      suggestionsTaken: taken.length,
      round: S.triageRound || 1,
      // Audited on the skip as well as on the ask, because the only way to find
      // out whether this number tracks anything real is to see which readings
      // people walk away from.
      readiness: S.readiness,
    });
    let carried = "";
    // With nothing taken the questions still go, each marked NOT_REFINED, so
    // the block is built whenever there are questions, not only on a pick.
    const pairs = answerPairs({});
    if (pairs.length) {
      const review = await scrubGate(answerScrubText(pairs, ""), { carryOver: true });
      if (!review) return;
      carried = answerBlock(pairs, "", scrubAnswer);
    }
    auditTriageAnswers({});
    pushThread("user", "answer", taken.length ? taken.join("\n") : "(skipped)");
    // Anything they answered in an earlier round still counts. Dropping it
    // because they skipped the last question would throw away work they did.
    const answered = [S.triageAnswers, carried].filter((x) => x && x.trim()).join("\n\n");
    const held = await freshPending();
    if (held === false) return;
    patchS({ triageAnswers: "", triageRound: 0, answeredRounds: [], suggestState: {} });
    draftNote(held || scrubValues([]), answered);
  };

  /* ── Revisions ────────────────────────────────────────────────────────
     The exchange is committed to the conversation immediately (so follow-ups
     keep context and the cache prefix stays linear); Accept/Discard only
     controls what lands in the visible output. */

  /* ── Asking for a recommendation ──────────────────────────────────────
     The owning clinician's stored calls are gated behind an explicit request,
     by his ruling: "The tool has to request it - a 'what would you do here'
     affordance." So this is a separate button rather than something inferred
     from the wording of a revision instruction. Inference would mean the
     judgement sometimes appearing in a note nobody asked to individualise,
     which is the failure the gate exists to prevent.

     It returns advice into the thread and does NOT touch the note. A
     recommendation is something to read and act on, not a silent edit. */
  const askWhatWouldYouDo = async () => {
    if (loading) return;
    // The button is disabled without a note, so this is unreachable from the UI.
    // It stays as a guard for a programmatic caller, and says nothing to the
    // thread: repeating a refusal is what produced four identical lines in it.
    if (!S.output) return;
    const ann = S.annotation;
    const section = ann ? tool.formSections.find((s) => sectionId(s) === ann.id) : null;
    // Who is on the other side of the answer. A BCBA tool is asking a peer; the
    // BT tool is a technician asking the analyst who supervises them.
    const asker = tool.asker || "clinician";
    pushThread("user", "answer", section ? `What would you do here? (${section.heading})` : "What would you do here?");

    const userMsg = [
      `RECOMMENDATION REQUEST`,
      section
        ? `The clinician is asking what to do about "${section.heading}" (JSON key: ${ann.id}).`
        : `The clinician is asking what to do next for this case.`,
      section ? `\nCurrent content of that section:\n${sectionBodyForModel(section)}` : "",
      ``,
      `Answer in prose, as ${asker === "clinician" ? "advice to a supervising clinician" : `a board certified behavior analyst answering a ${asker}`}.`,
      `Do NOT return the note JSON and do not change any section.`,
      ``,
      `WHO IS ANSWERING. The voice, register and stored judgement above belong to one`,
      `analyst. Answer as that person would,`,
      `not as a neutral summary of the field: take a position where the record supports one.`,
      `This is the best resource available when the supervising BCBA is not there to turn`,
      `to, and it does not replace them.`,
      `Where the right answer is that this one is theirs to make, say so and say what to ask them.`,
      ``,
      `ANSWER AT THREE LEVELS, and do not stop at the first.`,
      `1. The immediate thing. What to do about what was asked, concretely.`,
      `2. What follows from it. What this implies for the plan, for the next session, for`,
      `   what the technician needs, for what a supervisor or a payer will read. If it`,
      `   implies nothing beyond itself, say so rather than padding.`,
      `3. What you would want to know. Name what is missing from the record that would`,
      `   change your answer, and say how it would change it.`,
      ``,
      `A clinician asking this has already thought of the obvious move. The value is in`,
      `the second and third levels, so treat a one-line answer as a sign you have not`,
      `finished thinking rather than as brevity.`,
      ``,
      `GROUND EVERY CLAIM in what is already in this conversation. Levels 2 and 3 are`,
      `where fabrication becomes tempting: an implication you cannot trace to something`,
      `stated is a guess, so mark it as a question rather than asserting it. If the input`,
      `does not support a recommendation at all, say what is missing instead of inventing`,
      `one. Where the stored judgement above conflicts with the input, follow the input and`,
      `say plainly which entry you set aside and what overruled it.`,
    ].filter(Boolean).join("\n");

    setLoading(true);
    try {
      const conversation = [...S.conversation, { role: "user", content: userMsg }];
      // No response schema: this turn is advice, not a note, so constraining it
      // to the note's shape would force it back into sections.
      // generateProse, not generateConversation: advice is not the note JSON,
      // and the note path would parse it, fail, and resample the same request.
      const r = await NotesGate.generateProse({
        ...systemFor(S.convStyleBlock),
        messages: conversation,
        tool: tool.id,
        // Three levels do not fit in the old one-paragraph budget, and a reply
        // truncated mid-thought reads as exactly the shallowness this fixes.
        maxTokens: 2000,
        wantOpinions: true,
      });
      /* TWO VERSIONS ON PURPOSE. The conversation keeps the model's own words,
         tokens and all, because it is replayed verbatim on the next turn and a
         restored word would both change the cached prefix and hand the model a
         name it was never given. The clinician reads the restored one. */
      const advice = (r.text || "").trim();
      conversation.push({ role: "assistant", content: advice });
      patchS({ conversation, lastCallAt: Date.now(), annotation: null, error: "" });
      audit("recommendation", { requested: 1, scoped: section ? 1 : 0 });
      const adviceForReader = NotesScrub.restoreOutput(advice, scrubMapRef.current);
      pushThread("assistant", "answer", adviceForReader || "Not enough in the note for a recommendation.");
    } catch (e) {
      patchS({ error: NotesGate.displayError(e) });
      pushThread("assistant", "status", "Request failed. " + NotesGate.displayError(e));
      reportError(tool.id, e);
    } finally {
      setLoading(false);
    }
  };

  /* `annOverride` exists because a caller that sets the annotation and sends in
     the same tick reads its own stale state: patchS is a setState and S is
     derived from it, so the annotation would not be there yet. A click on a
     finding is exactly that case, so it hands the annotation in instead of
     storing it. Everything else passes nothing and keeps reading S.annotation. */
  /* "ANOTHER WAY" REUSES THE REVISION PATH, and that is the whole design.
     No new endpoint, no new call shape, no new UI vocabulary: the button
     composes an instruction and sends it exactly as a typed one, so the
     alternative arrives as an ordinary inline diff where "use this" is Apply
     and Discard is the undo. It inherits the dependents check for free, which
     matters more than it sounds - swapping a prompt hierarchy is precisely the
     kind of change that leaves the error correction block quoting a level that
     no longer exists. */
  const askAnotherWay = (section, design) => {
    if (loading || S.proposal) return;
    const heading = section.heading;
    audit("another_way", { section: sectionId(section) });
    sendRevision(
      [
        `Design a different way of doing "${heading}".`,
        design && design.choice ? `What is there now: ${design.choice}` : "",
        `Give a genuinely different clinical decision, not a rewording of the same one - a BCBA reading the two should be able to say what changed and why they would pick one over the other. Stay inside what this goal and this conversation support, and do not state anything new about the client.`,
        `Say in "why" what is different about it, in one clause.`,
      ].filter(Boolean).join("\n"),
      { kind: "section", id: sectionId(section), heading },
    );
  };

  /* A COHERENCE READING, TAKEN. The clinician picked which of two or three
     procedures they meant, so this is a revision like any other: the plan is
     rewritten to say that procedure consistently everywhere it appears, and the
     question goes away because the next turn re-reads the plan and finds it
     coherent. Nothing is corrected behind them - they chose. */
  const takeReading = (conflict, reading) => {
    if (loading || S.proposal) return;
    audit("coherence_answered", { kind: conflict.kind });
    patchS({ conflicts: (S.conflicts || []).filter((c) => c.id !== conflict.id) });
    pushThread("clinician", "text", `${reading.name} is what I meant.`);
    sendRevision(
      [
        `You asked: ${conflict.question}`,
        `The answer is: ${reading.name}${reading.consequence ? " - " + reading.consequence : ""}.`,
        `Make the plan say that consistently everywhere it appears, including the label and every block that describes the procedure. Change nothing else.`,
      ].join("\n"),
      null,
    );
  };

  /* `opts.scrubbed`: the caller already put the words the clinician TYPED
     through scrubGate and mapped the rest, so the gate does not run again. The
     expert's answers need it: their questions and headings are app text, and a
     second pass reads "What" and "Whole" as names (sendExpertAnswers). */
  const sendRevision = async (instruction, annOverride, opts = {}) => {
    let scrubbedInstruction = instruction;
    if (!opts.scrubbed) {
      const review = await scrubGate(instruction, { carryOver: true });
      if (!review) return;
      scrubbedInstruction = boxApply(instruction, review.map);
    }
    const ann = annOverride === undefined ? S.annotation : annOverride;
    const section = ann ? tool.formSections.find((s) => sectionId(s) === ann.id) : null;

    // Only the typed instruction is NEW free text - scan/scrub that. The section
    // body is AI output already present verbatim in the conversation history (or
    // the clinician's own edit of it), so re-scanning it would flag words in the
    // generated prose ("Analyst", role tokens) on every single revision.
    let userMsg;
    if (ann && ann.kind === "claim") {
      /* A FINDING ANSWERED WHERE IT SITS.
       *
       * The quote is the clinician's own intake sentence, already de-identified
       * by the scrub that ran before the expert read it. It rides in the prompt
       * rather than in the instruction on purpose: the instruction goes through
       * scrubGate above, and putting a sentence full of role tokens through a
       * name detector is how "Client" gets flagged as a person.
       *
       * The instruction itself names the target section, so nothing here has to
       * infer routing. */
      userMsg = [
        `REVISION REQUEST`,
        `The clinician answered a question about this phrase from their own intake:`,
        `"${ann.text}"`,
        ``,
        ...(section
          ? [
              `Section the answer points at: "${section.heading}" (JSON key: ${ann.id})`,
              `Current content of that section as shown to them (may include manual edits):`,
              sectionBodyForModel(section),
              ``,
            ]
          : []),
        `Instruction: ${scrubbedInstruction}`,
        ``,
        REVISION_RULES,
        `The phrase above is a pointer into their intake. It is not content to copy into the note and it is not a section name.`,
        section
          ? `If the answer also requires changing a DIFFERENT section, make that change too and list every such section in "crossSection".`
          : `The answer names the sections it belongs in. Change each one it names and list them in "crossSection".`,
        returnRule(`Never fabricate - write only what the clinician's answer and this conversation already contain.`),
      ].join("\n");
    } else if (section && ann.kind === "span") {
      userMsg = [
        `REVISION REQUEST`,
        `Target section: "${section.heading}" (JSON key: ${ann.id})`,
        `The clinician highlighted this phrase inside that section:`,
        `"${ann.text}"`,
        ``,
        `Current content of that section as shown to them (may include manual edits):`,
        sectionBodyForModel(section),
        ``,
        `Instruction: ${scrubbedInstruction}`,
        ``,
        `Change the highlighted phrase and only what the instruction requires around it; leave the rest of the section as written.`,
        returnRule(`Never fabricate - if the instruction asks for information not present anywhere in this conversation, leave it out and emit the appropriate hint instead.`),
      ].join("\n");
    } else if (section) {
      userMsg = [
        `REVISION REQUEST`,
        `Target section: "${section.heading}" (JSON key: ${ann.id})`,
        `Current content of that section as shown to the clinician (may include their manual edits):`,
        sectionBodyForModel(section),
        ``,
        `Instruction: ${scrubbedInstruction}`,
        ``,
        returnRule(`Never fabricate - if the instruction asks for information not present anywhere in this conversation, leave it out and emit the appropriate hint instead.`),
        ``,
        // The clinician pointed at one section, but an instruction routinely
        // belongs partly somewhere else. Silently dropping that half is how a
        // correction gets lost, so the model changes what it needs to and
        // declares it.
        // Both rules apply whether or not a section was pointed at: a question
        // is just as likely typed into an empty panel as onto a section.
        REVISION_RULES,
        `The clinician pointed at ONE section. If the instruction also requires changing a DIFFERENT section, make that change too and list every such section in "crossSection".`,
        `Set "confident": true ONLY when the instruction names that section, or names content that appears in that section and nowhere else. Anything you inferred, guessed at, or judged stylistically consistent is "confident": false. A false is not a failure; it asks the clinician, which is the correct outcome when it is genuinely their call.`,
        `"why" is one short clause the clinician will read, naming what in their instruction sent the change there.`,
        tool.editsOnly
          ? `Leave "crossSection" empty, and name only the one section in "edits", when the instruction concerns nothing else.`
          : `Leave "crossSection" empty and copy every other section verbatim when the instruction only concerns the section they pointed at.`,
      ].join("\n");
    } else if (ann && ann.kind === "quote") {
      // They pointed at something that was SAID rather than at a section. The
      // quote is context for the instruction, not a target: which sections move
      // is worked out from the instruction, as it is for any untargeted change.
      userMsg = [
        `REVISION REQUEST`,
        `The clinician pointed at this, from earlier in this conversation:`,
        `"${ann.text}"`,
        ``,
        `Instruction: ${scrubbedInstruction}`,
        ``,
        `Read the instruction as being ABOUT that quote. It is a pointer into this conversation, not content to copy into the note and not a section name.`,
        ``,
        REVISION_RULES,
        ``,
        returnRule(`Never fabricate beyond what is stated.`),
      ].join("\n");
    } else {
      userMsg = [
        `ADDITIONAL DETAILS / CORRECTIONS from the clinician:`,
        scrubbedInstruction,
        ``,
        REVISION_RULES,
        ``,
        `Apply these to every affected section.`,
        returnRule(`Never fabricate beyond what is stated.`),
      ].join("\n");
    }

    setLoading(true);
    try {
      const conversation = [...S.conversation, { role: "user", content: userMsg }];
      // The same block the draft was written with, not whatever the card says
      // now - this replays a cached prefix and must match it byte for byte.
      const editsTurn = !!tool.editsOnly && !!tool.mergeRevision;
      const r = await runTurn(conversation, S.convStyleBlock || "", false, editsTurn ? "edits" : undefined);
      conversation.push({ role: "assistant", content: r.rawText });
      /* THE MERGE, and it happens inside finalize rather than after it.
         Under the edits contract the model returned changed blocks, so the note
         is rebuilt from the note as it stands plus those blocks. Every section
         the model did not name is carried across byte-identical and therefore
         diffs as nothing at all, which is the whole fix: a section can no longer
         shrink by being paraphrased, only by being named. */
      const normalized = editsTurn
        ? finalize(r.parsed, (raw) => tool.mergeRevision(raw, S.output)).output
        : finalOutput(r.parsed);
      /* A claim answer is routed by the clinician rather than by a click on one
         card: they said what they saw, and the instruction told the model which
         section that belongs in. So every change it made is applied, the way an
         untargeted revision's is, and Discard is still the undo. Holding the
         second section back as a question would put the round trip straight
         back into a flow whose whole point is one click. */
      const targetId = ann && ann.kind !== "claim" ? ann.id : null;

      /* Cross-section routing.
       *
       * This line used to be `if (targetId && id !== targetId) return;`, which
       * threw away every change the model made outside the section that was
       * clicked. That is how a correction got lost: you say "and shorten the
       * lesson narrative too" while pointing at Behavior, the model does it,
       * and the engine drops it on the floor without telling anyone.
       *
       * His ruling, 2026-08-04: apply the part that fits, and for the rest,
       * act automatically when the model is confident (with an undo) and ask
       * otherwise. So a confident cross-section change joins the same proposal
       * as the targeted one - it renders as an inline diff and Discard is the
       * undo - and an unconfident one becomes a question in the panel.
       *
       * Every tool reports crossSection as of 2026-08-30; the four BCBA tools
       * gained it with their schemas, and each one's normalizeOutput hands it
       * on. A tool that reported nothing here still degraded safely, because an
       * unrouted change asks rather than applies - silence must never read as
       * confidence - but it degraded silently, which is why the tools now say
       * so explicitly rather than relying on the fallback.
       */
      const routing = new Map(
        (normalized.crossSection || []).map((c) => [c.section, c]),
      );
      /* A DEPENDENT IS A BLOCK THE TOOL FIXED WITHOUT BEING ASKED, and it is
         his ruling on what the check may do: a conflict inside the clinician's
         own input it cannot resolve, so it asks; a conflict IT caused by
         applying their revision, it knows which figure is new, so it updates
         the blocks that quote the old one and says it did.

         Dependents are never routed and never held back as questions. The model
         raised them because its own edit made them stale, so the section that
         was clicked has nothing to do with whether they apply. */
      const dependentIds = new Set(normalized.dependentSections || []);
      const editReasons = normalized.editReasons || {};
      const changes = [];
      const asks = [];
      tool.formSections.filter(isModelSection).forEach((sec) => {
        const id = sectionId(sec);
        if (valuesEqual(normalized[id], S.output[id])) return;
        const change = {
          id, heading: sec.heading, kind: sec.kind, columns: sec.columns,
          value: normalized[id], prev: S.output[id],
          why: editReasons[id] || "",
        };
        if (dependentIds.has(id)) { changes.push({ ...change, dependent: true }); return; }
        if (!targetId || id === targetId) { changes.push(change); return; }
        const route = routing.get(id);
        if (route && route.confident) changes.push({ ...change, why: route.why || change.why });
        else asks.push({ ...change, why: route ? route.why : change.why });
      });
      /* A question, answered. No proposal, no diff, nothing touched in the
         note: the reply goes into the panel where the rest of the conversation
         lives. Checked before the changes are applied, because a model that
         answers AND edits should still not edit. */
      /* Something they were unsure about, worth putting to the BCBA. Offered,
         never applied: the technician decides whether it goes in their note.
         It rides alongside an answer rather than replacing one, because "I do
         not know either, shall we ask?" is a legitimate reply. */
      const bcbaQuestion = String(normalized.bcbaQuestion || "").trim();

      const answer = String(normalized.answer || "").trim();
      if (answer) {
        patchS({
          conversation, lastCallAt: Date.now(), annotation: null,
          proposal: null, routingAsks: null, error: "",
        });
        audit("revision", { answered: 1, kind: ann ? ann.kind : "global" });
        pushThread("assistant", "answer", answer);
        if (bcbaQuestion) patchS({ bcbaOffer: bcbaQuestion });
        return;
      }
      if (bcbaQuestion) patchS({ bcbaOffer: bcbaQuestion });

      const dependents = changes.filter((c) => c.dependent);
      const carried = changes.filter((c) => c.id !== targetId && !c.dependent);
      patchS({
        conversation,
        lastCallAt: Date.now(),
        annotation: null,
        proposal: { changes, hints: normalized.hints || [], targetSectionId: targetId, kind: ann ? ann.kind : "global" },
        routingAsks: asks.length ? asks : null,
        // Re-read every turn rather than accumulated: a revision can resolve a
        // conflict as easily as it can introduce one, and a stale conflict is a
        // question the clinician already answered being asked again.
        conflicts: (normalized.conflicts || []).length ? normalized.conflicts : null,
        design: (normalized.design || []).length ? normalized.design : S.design,
        error: "",
      });
      audit("revision", {
        requested: 1, sections: changes.length, kind: ann ? ann.kind : "global",
        carried: carried.length, asked: asks.length,
      });
      pushThread(
        "assistant",
        "status",
        changes.length
          ? (changes.length === 1
              ? `Updated “${changes[0].heading}” - the change is highlighted in the note.`
              : `Updated ${changes.length} sections - the changes are highlighted in the note.`)
          : asks.length
            ? "Change belongs to a different section.\nSee below."
            : "No change made.\nThe note already reflects it, or the detail is not in the intake."
      );
      // Name what was carried past the section they clicked, and why. Applying
      // it quietly would be the same content-routing problem in reverse: the
      // note changes somewhere they were not looking.
      if (carried.length) {
        pushThread(
          "assistant",
          "status",
          `Also changed ${carried.map((c) => "\u201c" + c.heading + "\u201d").join(" and ")}: ` +
            (carried[0].why || "the instruction reached that section") +
            ".\nDiscard reverts all changes.",
        );
      }
      /* Named separately from the carried sections above, because they are a
         different act. A carried change is part of what the clinician asked
         for, reaching further than the card they clicked. A dependent is the
         tool keeping the plan consistent with a figure they just moved, which
         they did not ask for and are entitled to see stated plainly. */
      if (dependents.length) {
        pushThread(
          "assistant",
          "status",
          `Also updated ${dependents.map((c) => "\u201c" + c.heading + "\u201d").join(" and ")} for consistency: ` +
            (dependents[0].why || "the figure you changed is quoted there too") +
            ".\nDiscard reverts all changes.",
        );
      }
    } catch (e) {
      patchS({ error: NotesGate.displayError(e) });
      pushThread("assistant", "status", "Request failed. " + NotesGate.displayError(e));
      reportError(tool.id, e);
    } finally {
      setLoading(false);
    }
  };

  /* THE FINDING ASKED, AND THIS IS THE ANSWER GOING BACK.
   *
   * Everything the technician would have retyped is already known: the phrase
   * is the finding's own quote, the observation is one of four fixed readings,
   * and the section falls out of which one they picked. So the click composes
   * the revision instruction and sends it, with no panel round trip.
   *
   * The answer is recorded BEFORE the send rather than after it. A revision can
   * fail, and a question that re-arms itself on a failed send would ask a
   * technician the same thing twice while their note sat unchanged. The record
   * says what they answered; whether the note took it is the note's own report,
   * in the thread and in the diff.
   *
   * It never runs while a proposal is open. Two overlapping revisions of one
   * note is the one case where Discard stops meaning anything. */
  const answerFunctionClaim = async (quote, optionId, detail) => {
    if (loading || S.proposal || !window.FunctionClaim) return;
    const claim = FunctionClaim.read(quote);
    if (!claim) return;
    const instruction = FunctionClaim.instructionFor(claim, optionId, detail);
    if (!instruction) return;

    const key = String(quote || "").trim();
    patchS({ claimAnswers: { ...(S.claimAnswers || {}), [key]: optionId } });
    audit("function_claim_answered", { kind: claim.kind, option: optionId });

    const said = FunctionClaim.saidFor(claim, optionId, detail);
    if (said) pushThread("user", "answer", said);

    const id = FunctionClaim.sectionFor(optionId);
    const sec = id ? tool.formSections.find((x) => sectionId(x) === id) : null;
    await sendRevision(instruction, {
      kind: "claim",
      id: id,
      heading: sec ? sec.heading : "",
      text: key,
    });
  };

  /* The chips name two sections by key, so a tool without them would be handed
     an instruction about a section it does not have. bt is the only one today.
     Anything that grows both narratives gets the control with no further code. */
  const claimAnswerable =
    !!window.FunctionClaim &&
    [FunctionClaim.AFTER_SECTION, FunctionClaim.BEFORE_SECTION].every((id) =>
      tool.formSections.some((x) => sectionId(x) === id),
    );

  /* THE EXPERT'S QUESTIONS, ASKED IN THE PANEL (Kaleb, 2026-10-04: "WHERE ARE
     THE EXPERT QUESTION CHIPS IN THE NOME PANEL?"; his ruling, "Claims + asks").
     The rows come from expert-questions.js; a row already sent is gone. A claim
     on a tool that can route it keeps its one-click answers (ClaimQuestion), so
     only the typed answers ride in sendExpertAnswers. */
  const expertQuestions = (window.ExpertQuestions && S.expert && S.expert.status === "done")
    ? ExpertQuestions.list(S.expert, {
        whole: window.NoteToolsUtil ? window.NoteToolsUtil.HINT_WHOLE_NOTE : "note",
        headingFor: (id) => {
          const sec = tool.formSections.find((x) => sectionId(x) === id);
          return sec ? sec.heading : null;
        },
        claimFor: (quote) => (window.FunctionClaim ? FunctionClaim.read(quote) : null),
      }).filter((q) => !(S.expertSent || {})[q.key])
    : [];
  const typedExpertRows = expertQuestions.filter((q) => q.kind === "ask" || !claimAnswerable);

  const answerExpert = (key, text) => {
    patchS((st) => ({ expertAnswers: { ...(st.expertAnswers || {}), [key]: text } }));
  };

  /* One revision for every typed answer, each under its question.
     ONLY WHAT WAS TYPED PASSES THE GATE. The answers are new free text, so they
     go through scrubGate like any composer message. The questions are the
     expert's own sentences and the headings are the form's, so a second
     detection over them read "What" and "Whole" as names and sent tokens in
     their place; they are put back through the note's map instead, which turns
     a name already masked into its token and touches nothing else.
     The rows leave the panel once sent; a failed send is a status line like any
     other revision, and the words stay in the thread. */
  const sendExpertAnswers = async () => {
    if (loading || S.proposal || !window.ExpertQuestions) return;
    const answers = S.expertAnswers || {};
    const sent = typedExpertRows.filter((q) => String(answers[q.key] || "").trim());
    if (!sent.length) return;
    const typed = sent.map((q) => String(answers[q.key]).trim());
    if (!(await scrubGate(typed.join("\n"), { carryOver: true }))) return;
    const map = scrubMapRef.current || [];
    const wire = (s) => NotesScrub.applyMap(String(s || ""), map);
    const rows = sent.map((q) => ({ ...q, question: wire(q.question) }));
    const scrubbed = {};
    sent.forEach((q, i) => { scrubbed[q.key] = boxApply(typed[i], map); });
    const instruction = ExpertQuestions.instruction(rows, scrubbed);
    if (!instruction) return;
    audit("expert_questions_answered", { answered: sent.length, shown: expertQuestions.length });
    pushThread("user", "answer", sent.map((q, i) => q.question + "\n" + typed[i]).join("\n\n"));
    patchS((st) => {
      const done = { ...(st.expertSent || {}) };
      sent.forEach((q) => { done[q.key] = true; });
      return { expertSent: done };
    });
    await sendRevision(instruction, null, { scrubbed: true });
  };

  /* A particular the check could not place (DEV-3), one click, one turn. The
     row shows the writer's words, so the instruction goes through the scrub
     gate like anything typed and leaves under the note's whole map, as
     sendExpertAnswers does. The row goes only once the gate has passed: a
     refused gate leaves it to click again, and a second click after a send
     would send the same turn twice. */
  const placeParticular = async (row) => {
    if (loading || S.proposal || !row) return;
    const shown = String(row.text || "");
    const quoted = /^["\u201c]/.test(shown) ? shown : '"' + shown + '"';
    const instruction = "Place " + quoted + " from my notes where it belongs.";
    if (!(await scrubGate(instruction, { carryOver: true }))) return;
    const scrubbed = boxApply(instruction, scrubMapRef.current || []);
    patchS((st) => (st.particulars
      ? { particulars: { ...st.particulars, unplaced: st.particulars.unplaced.filter((r) => r.key !== row.key) } }
      : {}));
    pushThread("user", "answer", instruction);
    await sendRevision(scrubbed, null, { scrubbed: true });
  };

  // One entry point for the panel's Send button: it either answers the pending
  /* The floor plan's answers, composed in the order the questions were asked
     and each one carrying its question. An empty box contributes nothing, so a
     technician who answered one of three sends one answer and not two blanks.

     Neither the QUESTION nor the ANSWER is treated as safe. The question was
     restored for the screen, so it can hold words the intake sent as tokens.
     Both go into the same gate the panel's draft goes into, in the same call,
     and out under the note's whole map (see answerPairs and scrubAnswer). This
     string is what the gate and the Send lock read; answerBlock is what the
     model reads. */
  const answeredInPlace = () => {
    const qs = S.questions || [];
    const drafts = S.answerDrafts || {};
    return qs
      .map((q, qi) => {
        const said = String(drafts[qi] == null ? "" : drafts[qi]).trim();
        if (!said) return "";
        const asked = q && q.question ? String(q.question).trim() : "";
        return asked ? asked + "\n" + said : said;
      })
      .filter(Boolean)
      .join("\n\n");
  };

  // triage questions or asks for a revision, depending on where we are.
  const handlePanelSend = async () => {
    /* Two boxes can hold an answer now and the send spends both. The panel's
       one box is unchanged. The floor plan adds a box under each question, and
       those are LABELLED with the question they answer when they compose.

       That label is not decoration. Today two answers to two questions arrive
       at the model as one undifferentiated paragraph and it has to guess which
       half answers which, on a note where guessing wrong puts a strategy in the
       wrong section. Answering in place is what makes the pairing knowable, so
       the pairing gets written down. */
    const text = [answeredInPlace(), S.panelDraft.trim()].filter(Boolean).join("\n\n");
    if (!text || loading) return;
    // Read before the clear below, so the answer path pairs what was on screen.
    const free = S.panelDraft.trim();
    const drafts = S.answerDrafts || {};
    patchS({ panelDraft: "", answerDrafts: {} });
    /* THE THREAD SHOWS WHAT WENT, AND THE PICKS WENT. His report, 2026-09-22:
       "when I use the text field at the bottom of NoMe near the send, and then
       send, it doesn't send the multiple choice options above; just my typed
       text." Measured: the picks DID reach the model (they are folded into
       `said` below), but the bubble here showed only the typed line, so the one
       thing he could see said otherwise. What he can see is what he believes
       was sent, so the bubble now carries the picks above his own words. */
    const picks = (S.questions && S.questions.length) ? acceptedSuggestions() : [];
    pushThread("user", "answer", [...picks, text].filter((x) => x && x.trim()).join("\n"));

    /* Feedback about the tool rather than about the note. Sending it to the note
       model would produce a revision nobody asked for, so it offers to file it.

       Two ways to land here. Pointing at page furniture says it by where you
       clicked. Saying "stub" says it in words, for the case his ruling names:
       "when it can't tell if I am giving feedback on the page or the content."
       The word wins wherever it appears, including on a section he pointed at,
       because a guess about intent is exactly what the keyword exists to end. */
    const saysStub = /\bstubs?\b/i.test(text);
    const pointedAtPage = !!(S.annotation && S.annotation.kind === "page");
    if (pointScope === "page" && (saysStub || pointedAtPage)) {
      /* WHAT IS FILED IS ONLY WHAT WAS TYPED BELOW (DEV-60, decision P1).
         The card lands on the Work board, which holds no clinical data. So the
         note is the bottom box alone: triage answers are about the note, they
         stay on screen and are never filed. The target is what was pointed at
         by kind and heading or label, never a thread turn's words, which can be
         drafted note prose. */
      patchS({ annotation: null, ticketOffer: { note: free, target: ticketTarget(S.annotation) } });
      pushThread("assistant", "status", pointedAtPage
        ? "Reads as feedback about the tool, not the note. File as a card?"
        : "Message mentions stub: read as tool feedback, not a note change. File as a card?");
      return;
    }
    if (S.questions && S.questions.length) {
      // Same note, later turn. The answers are appended to the intake the draft
      // is built from, so their tokens have to survive to the draft and past it.
      //
      // The suggestions they left standing go through the SAME gate as the text
      // they typed, in one string, so an edited one cannot skip the check and a
      // name typed into either is caught once. Each answer goes with its
      // question (see answerPairs), and the question goes through the gate too.
      const taken = acceptedSuggestions();
      const pairs = answerPairs(drafts);
      const review = await scrubGate(answerScrubText(pairs, free), { carryOver: true });
      if (!review) return;
      audit("gap_questions", {
        answered: S.questions.length,
        suggestionsTaken: taken.length,
        round: S.triageRound || 1,
      });
      auditTriageAnswers(drafts);

      const answered = [S.triageAnswers, answerBlock(pairs, free, scrubAnswer)]
        .filter((x) => x && x.trim()).join("\n\n");
      const round = (S.triageRound || 1) + 1;

      // Ask again only while there is room, and only if something is genuinely
      // still missing. A round that comes back empty drafts immediately.
      if (round <= MAX_TRIAGE_ROUNDS) {
        const held = await freshPending();
        if (held === false) return;
        setLoading(true);
        let more = [];
        let readiness = null;
        try {
          const triage = await runTriage(held, answered, round);
          more = triage.questions;
          readiness = triage.readiness;
        } catch (e) {
          // Triage is an assist, not a gate. Losing a follow-up question is a
          // far smaller harm than refusing to draft.
          reportError(tool.id, e);
        }
        setLoading(false);
        if (more.length) {
          audit("gap_questions", { asked: more.length, round, readiness, ...barsFor(more) });
          // Re-read each round rather than carried forward: answering two of
          // three questions is exactly the case where the note got closer. The
          // Send lock no longer reads it here: this round follows a Send, so
          // sendLockSeconds already returns 0 (feedbackGiven).
          patchS({
            questions: more, readiness, triageAnswers: answered, triageRound: round, suggestState: {},
            answeredRounds: [...(S.answeredRounds || []), roundAsShown(round - 1, pairs, free)],
          });
          return;
        }
      }
      const held = await freshPending();
      if (held === false) return;
      patchS({ triageAnswers: "", triageRound: 0, answeredRounds: [], suggestState: {} });
      await draftNote(held, answered);
      return;
    }
    if (!S.output) {
      pushThread("assistant", "status", "Generate the note before revising.");
      return;
    }
    await sendRevision(text);
  };

  /* THE ONE SEND, his ruling of 2026-09-28. The paper airplane now does what
     "Use these and generate" did: with questions on screen and nothing typed in
     either place, it finishes the round with the picks and the own-words rows
     that are standing (skipQuestions, gated as before). With anything typed it
     is the Send it always was, and that path already carries the picks. The
     lock itself is drawn in the panel and read from sendLockSeconds. */
  const sendFromPanel = () => {
    const typed = String(S.panelDraft || "").trim() || answeredInPlace();
    if (S.questions && S.questions.length && !typed) return skipQuestions();
    return handlePanelSend();
  };

  /* Only the owner ever captures, so for everyone else this stays 0 and the
     control never renders. Read from localStorage rather than tracked in React
     state, because capture happens inside emitStyle and both call sites are
     already doing enough. */
  const [pairCount, setPairCount] = React.useState(0);
  React.useEffect(() => {
    const read = () => setPairCount(window.VoiceCapture?.stats?.().pending || 0);
    read();
    const t = setInterval(read, 4000);
    return () => clearInterval(t);
  }, []);

  /* A phrase selected in a hydrated section carries his words. The annotation
     is quoted to the model, so it goes back to tokens here. */
  const targetSection = (annotation) => {
    const a = annotation && typeof annotation.text === "string"
      ? { ...annotation, text: dehydrate(annotation.text) }
      : annotation;
    patchS({ annotation: a });
    setPanelOpen(true);
  };

  /* ── Acting on a correction ───────────────────────────────────────────
     Every handler here rewrites the affected section from the marks, rather
     than editing the note text directly. The marks are the record of what the
     pass proposed; the note is derived from them and from the decisions. Doing
     it the other way round would make an undo unreachable the moment anything
     else touched the section. */
  const applyMarkState = (nextState) => {
    patchS((st) => {
      if (!st.corrections) return { markState: nextState };
      return {
        markState: nextState,
        output: { ...st.output, ...NoteCorrections.outputFor(st.corrections.sections, nextState) },
      };
    });
  };

  const toggleCorrection = (key) => {
    if (!S.corrections) return;
    const next = NoteCorrections.toggle(S.corrections.sections, S.markState, key);
    audit("corrections_mark", { undone: next[key] && next[key].reverted ? 1 : 0, restored: next[key] && next[key].reverted ? 0 : 1 });
    applyMarkState(next);
  };

  const editCorrection = (key, text) => {
    if (!S.corrections) return;
    audit("corrections_mark", { edited: 1 });
    applyMarkState(NoteCorrections.edit(S.markState, key, dehydrate(text)));
  };

  /* Approving a change does nothing to the note, which is the point. The
     sentence was already in, and doing nothing would have shipped it. What an
     approval buys is the difference between a technician who read it and agreed
     and a technician who scrolled past, and those two look identical in a log
     that records only "kept". His table weighs them apart, so the tool has to
     be able to tell them apart.

     A reverted change is restored through toggle rather than by clearing the
     flag here, because a move is one event with a mark at each end: clearing
     this key alone would put the sentence back where it arrived while leaving
     it struck where it left, and the note would then carry it twice. */
  /* ── Asking NoMe for something else ──────────────────────────────────────
     His fourth disposition, and the strongest style signal of the four: the
     technician wanted the content and not the wording. Rejecting throws the
     change away; this says what they wanted instead.

     Queued rather than sent, because his ruling is one send for the whole note:
     "queue them in-line like this Lavish editor and then send them all to NoMe
     in one move in the NoMe panel". Three asks in three sections cost one turn.

     Nothing leaves the page here. The only thing that sends is the panel. */
  const queueAsk = (key, text) => {
    const said = String(text == null ? "" : text).trim();
    if (!S.corrections) return;
    if (!said) { dropAsk(key); return; }
    const mark = (S.corrections.marks || []).find((m) => m.key === key);
    if (!mark) return;
    patchS((st) => ({
      askQueue: {
        ...st.askQueue,
        [key]: {
          key,
          id: mark.id,
          heading: correctionHeadings[mark.id] || mark.id,
          // The wording the ask is ABOUT, so the turn can quote it back rather
          // than making the model find it from an index it has never seen.
          about: (st.markState[key] && typeof st.markState[key].text === "string")
            ? st.markState[key].text
            : mark.text,
          text: said,
        },
      },
    }));
    audit("corrections_mark", { asked: 1 });
  };

  /* THE ONE SEND. His ruling: the queue is spent in a single turn for the whole
     note, from the Ask NoMe panel and nowhere else.

     It carries two things the first pass never had. The asks, each quoting the
     wording it is about, because the model has never seen a mark and cannot be
     handed an index into one. And everything the technician has taken out on
     this note, so the pass does not re-propose what they already overruled -
     which it would otherwise do on every send, since a rebuild starts the marks
     from nothing and the decision lives only in the marks. */
  const heldOutNow = () => {
    const seen = {};
    const out = [];
    (S.heldOut || []).forEach((h) => {
      if (seen[h.id + "\u0000" + h.text]) return;
      seen[h.id + "\u0000" + h.text] = 1;
      out.push(h);
    });
    const marks = (S.corrections && S.corrections.marks) || [];
    marks.forEach((m) => {
      const st = (S.markState || {})[m.key];
      if (!st || !st.reverted) return;
      /* ONLY AN ADDITION. All four kinds look identical in markState, as a
         `reverted` flag, and only one of them means "I do not want these words".

           ins       reverted -> they declined it. HOLD IT OUT.
           del       reverted -> they kept their OWN sentence. Holding it out
                                 would tell the pass to delete the very thing
                                 they just rescued.
           move-in   reverted -> the move was undone, so the sentence is back at
                                 its origin and IS STILL IN THE NOTE. Holding it
                                 out would ask the pass to delete it from there.
           move-out  reverted -> the same event, read from the other end.

         The move pair is the one that reads as an addition and is not: a
         reverted move-in contributes nothing at the destination, which looks
         exactly like a declined ins until you remember where the words went. */
      if (m.type !== "ins") return;
      const text = String(m.text || "").trim();
      if (!text || seen[m.id + "\u0000" + text]) return;
      seen[m.id + "\u0000" + text] = 1;
      out.push({ id: m.id, text });
    });
    return out;
  };

  const sendAsks = async () => {
    const asks = Object.keys(S.askQueue || {}).map((k) => S.askQueue[k]);
    if (!asks.length || loading || !S.output) return;
    if (!window.NotesGate || !NotesGate.correctionsPass) return;

    const draftSections = tool.formSections
      .filter((sec) => sec.kind === "narrative" && sec.key)
      .map((sec) => ({ id: sec.key, heading: sec.heading, text: String(S.output[sec.key] || "") }))
      .filter((d) => d.text.trim());
    if (!draftSections.length) return;

    /* What they typed into each ask is free text like any composer message,
       so it passes the same gate the panel's own Send does before it leaves.
       A name typed here for the first time is detected and joins the note's
       map; cancelling the review sends nothing and keeps the queue. */
    const typed = asks.map((a) => String(a.text || "")).filter((t) => t.trim());
    if (typed.length && !(await scrubGate(typed.join("\n"), { carryOver: true }))) return;

    const held = heldOutNow();
    setLoading(true);
    try {
      const pass = await correctionsRound({
        tool: tool.id,
        intake: passIntakeRef.current || "",
        draft: draftSections,
        asks: asks.map((a) => ({ id: a.id, about: a.about, text: a.text })),
        heldOut: held,
      });
      const before = {};
      draftSections.forEach((d) => { before[d.id] = d.text; });
      const built = pass && window.NoteCorrections
        ? NoteCorrections.build({ before, corrections: pass.corrections })
        : null;
      // Counts and enums only, as everywhere else on this route. Never a word
      // of what was asked and never a word of the note it was asked about.
      audit("corrections_ask_send", {
        asks: asks.length,
        heldOut: held.length,
        sections: (pass && pass.corrections ? pass.corrections.length : 0),
        marks: built ? built.count : 0,
        inTokens: (pass && pass.usage && pass.usage.input_tokens) || 0,
        outTokens: (pass && pass.usage && pass.usage.output_tokens) || 0,
      });
      if (built && built.count) {
        patchS({
          output: { ...S.output, ...NoteCorrections.outputFor(built.sections, {}) },
          // The old marks go, so what they read as goes into the baseline first.
          // A section the new pass left alone would otherwise fall back to the
          // first draft's reading, and an undo made in it would count as typing.
          nomeText: settledNomeText(S, Object.keys((S.corrections && S.corrections.sections) || {})),
          corrections: built,
          markState: {},
          askQueue: {},
          heldOut: held,
        });
        pushThread("assistant", "status", asks.length === 1
          ? "Requested change applied."
          : asks.length + " requested changes applied.");
      } else {
        /* An empty answer is a real answer on this route, and saying so beats a
           queue that empties with nothing visibly different. */
        patchS({ askQueue: {}, heldOut: held });
        pushThread("assistant", "status",
          "Requested changes not supported by the intake.\nNote unchanged.");
      }
    } catch (e) {
      // The queue is deliberately left standing, so a failed send costs nothing
      // but a second press.
      pushThread("assistant", "status", "Request failed.\nQueue kept; send again.");
    } finally {
      setLoading(false);
    }
  };

  const dropAsk = (key) => {
    patchS((st) => {
      if (!st.askQueue || !st.askQueue[key]) return {};
      const askQueue = { ...st.askQueue };
      delete askQueue[key];
      return { askQueue };
    });
  };

  const approveChange = (key) => {
    if (!S.corrections) return;
    let next = S.markState || {};
    if ((next[key] || {}).reverted) next = NoteCorrections.toggle(S.corrections.sections, next, key);
    const prev = next[key] || {};
    audit("corrections_mark", { approved: 1 });
    applyMarkState({ ...next, [key]: { ...prev, approved: true } });
  };

  /* Dismissing a deletion counts as approving it, and the note is untouched: the
     words were already out. Reopen puts the row back in the rail and takes the
     approval with it, since reading it again is a new decision. Unlike
     approveChange this never toggles, because a rail row is not in the note and
     toggling would put its words back. */
  const dismissDeletion = (key) => {
    if (!S.corrections) return;
    audit("corrections_mark", { approved: 1 });
    // A dismissed row is out of the rail, so an ask queued about it would
    // go out with nothing on the page to say it was there.
    dropAsk(key);
    applyMarkState({ ...(S.markState || {}), [key]: { ...((S.markState || {})[key] || {}), approved: true, dismissed: true } });
  };

  const reopenDeletion = (key) => {
    if (!S.corrections) return;
    const { approved, dismissed, ...rest } = (S.markState || {})[key] || {};
    applyMarkState({ ...(S.markState || {}), [key]: rest });
  };

  /* Clearing a section's marks does NOT revert anything. The note already reads
     the way the marks say it does, and this is the only way back to a plain
     editable textarea, which is what a technician wants the moment they would
     rather type than click.

     One section at a time, because the button sits in that section and a
     control that quietly clears the marks in three other sections would be
     lying about what it does. */
  const dismissCorrections = (id) => {
    patchS((st) => {
      if (!st.corrections || !st.corrections.sections[id]) return {};
      const marks = st.corrections.marks.filter((m) => m.id !== id);
      const mine = st.corrections.marks.filter((m) => m.id === id);
      const kept = mine.filter((m) => !(st.markState[m.key] && st.markState[m.key].reverted)).length;
      audit("corrections_done", { kept, undone: mine.length - kept });
      // The section becomes a textarea, so its baseline can no longer be read
      // off the marks. Kept as they read, without the rewordings, which are
      // the technician's typing whichever way they were entered.
      const nomeText = settledNomeText(st, [id]);
      if (!marks.length) return { corrections: null, markState: {}, askQueue: {}, nomeText };
      const sections = {};
      Object.keys(st.corrections.sections).forEach((k) => {
        if (k !== id) sections[k] = st.corrections.sections[k];
      });
      const markState = {};
      Object.keys(st.markState).forEach((k) => {
        if (!k.startsWith(id + ":")) markState[k] = st.markState[k];
      });
      // An ask is about a mark. Putting the section back as a textarea takes
      // the marks away, so the asks about them go too rather than being sent
      // later against wording that no longer exists.
      const askQueue = {};
      Object.keys(st.askQueue || {}).forEach((k) => {
        if (!k.startsWith(id + ":")) askQueue[k] = st.askQueue[k];
      });
      return {
        corrections: { ...st.corrections, sections, marks, changed: Object.keys(sections), count: marks.length },
        markState,
        askQueue,
        nomeText,
      };
    });
  };

  /* The blue dot on a moved sentence leads back to where it came from. Scroll
     plus a flash rather than scroll alone: a section that was already on screen
     would otherwise answer the click with nothing at all. */
  const goToOrigin = (originId) => {
    const el = document.querySelector('[data-section-key="' + originId + '"]');
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.remove("cx-flash");
    void el.offsetWidth;
    el.classList.add("cx-flash");
  };

  /* A SECTION THE TECHNICIAN HAS WORKED ON SINCE THE EXPERT READ IT.
   *
   * What he read on 2026-09-02: the intake said vocal requests were "higher
   * today", he answered the clarification in the assistant panel, the note was
   * rewritten with the comparison he supplied, and the expert's finding about
   * the missing comparison was still sitting over the section.
   *
   * Nothing can know he closed that gap - the expert read the intake once and
   * is not asked again. What the page does know is that he has touched the
   * section since, and that is worth saying, because a finding read against an
   * earlier draft is a different claim from a finding about what is on screen
   * now.
   *
   * SO IT IS FOLDED, NOT DELETED. Marking it read and dropping it would let one
   * keystroke silently retire a real gap, which is a worse fault than the one
   * being fixed: the technician would never learn the finding existed. It
   * collapses to a line that says what happened and opens on a click. */
  const markSectionRevised = (ids) => {
    // Called from a textarea's onChange, so it runs on every keystroke. The
    // updater below is idempotent, but patchS always mints a new state object,
    // and there is no reason to do that on a page with no reading on it.
    if (!S.expert || S.expert.status !== "done") return;
    const touched = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
    if (!touched.length || touched.every((id) => (S.expert.revised || []).includes(id))) return;
    patchS((st) => {
      if (!st.expert || st.expert.status !== "done") return {};
      const had = st.expert.revised || [];
      const next = touched.filter((id) => !had.includes(id));
      return next.length ? { expert: { ...st.expert, revised: had.concat(next) } } : {};
    });
  };

  const acceptProposal = () => {
    if (!S.proposal) return;
    audit("revision", { accepted: 1, sections: S.proposal.changes.length, kind: S.proposal.kind || "section" });

    // An accepted revision is style evidence: the technician asked for a change
    // and kept the result, so the difference is what they wanted. Measured
    // across the narrative sections only - a checklist tick has no prose to
    // learn from.
    const narrative = new Set(narrativeIds());
    const changed = S.proposal.changes.filter((c) => narrative.has(c.id));
    emitStyle(
      changed.map((c) => String(S.output?.[c.id] || "")).join("\n\n"),
      changed.map((c) => String(c.value || "")).join("\n\n"),
      "revision",
    );

    patchS((s) => {
      const next = { ...s.output };
      s.proposal.changes.forEach((c) => { next[c.id] = c.value; });
      next.hints = s.proposal.hints;
      // An accepted revision is NoMe's wording, so it moves the baseline too.
      const nomeText = { ...(s.nomeText || {}) };
      s.proposal.changes.forEach((c) => { nomeText[c.id] = c.value; });
      return { output: next, proposal: null, nomeText };
    });
    markSectionRevised(S.proposal.changes.map((c) => c.id));
  };

  /* A change the revision made outside the section that was clicked, which the
     model would not vouch for. Taking it folds it into the same proposal, so it
     renders as an inline diff and Discard reverts it like anything else.

     Declining does NOT delete it. His ruling: rejected text stays in the
     conversation so it can be reused, which means the panel is where it lives
     rather than a variable nobody can reach. */
  /* Accepting the offer puts the question in the note, in the section that
     already exists to carry questions for the BCBA. It goes through the same
     proposal and Accept/Discard path as any other change, so it is visible and
     reversible rather than silently appended.

     IT IS NEVER TRANSMITTED. Not to the maintainer, not by email, not through
     any route. It becomes text in the note the technician copies into their
     EHR, and whichever BCBA supervises them reads it there. His correction on
     2026-08-04: "this goes in the text for them to copy (note output). but is
     not sent to me in the system. eventually there may be other bcbas' bts
     using this so it shouldn't come to me at all in that case." Anything that
     routed this to a person would break the moment a second BCBA exists.

     NOT ticked into Action Items for BCBA: that list is his EHR's closed set
     and has no option meaning "the technician has a question". Forcing the
     nearest one ("Contact staff") into a clinical record would be worse than
     leaving it to normal inference. */
  const FOLLOWUP_KEY = "followUpNarrative";
  const ACTION_KEY = "actionItems";

  // The checkbox that says a question is waiting. The label is read off the
  // tool's own option list, so the EHR owns the wording.
  const bcbaActionTick = (output) => {
    const sec = (tool.formSections || []).find((x) => sectionId(x) === ACTION_KEY);
    const label = ((tool.groupOptions || {})[ACTION_KEY] || []).find((o) => /contact staff/i.test(o));
    if (!sec || !label || !output) return null;
    const prev = Array.isArray(output[ACTION_KEY]) ? output[ACTION_KEY] : [];
    if (prev.includes(label)) return null;
    return {
      id: ACTION_KEY, heading: sec.heading, kind: sec.kind, prev,
      value: prev.filter((v) => !/^none$/i.test(String(v))).concat([label]),
    };
  };

  /* Feedback about the TOOL, filed while he is looking at it.
     His ask: as an admin, "I hate that the page does this" should become a stub
     he can grill into a proper dev item later, rather than something he has to
     remember afterwards. Offered only to an admin, and only when they pointed
     at page furniture rather than at the note, because that is the gesture that
     already means "this is about the page". */
  /* Scrubbed at "File it", not at the offer: the scrub runs only once the
     admin chooses to file, and only the scrubbed words leave. A cancelled scrub
     files nothing and leaves the offer and the text where they are.

     The typed note goes through the gate. The target does not: it is app text
     (a kind and a heading or label), and the name pass reads headings such as
     "Narrative of Lesson Progress" or "NoMe" as names, the same reason
     sendRevision skips the gate for app text. The target still goes out under
     the note's whole map, so any name the map knows is a token there too. */
  const fileTicket = async () => {
    const t = S.ticketOffer;
    if (!t || S.ticketFiling) return;
    if (!String(t.note || "").trim()) {
      patchS({ ticketOffer: null });
      pushThread("assistant", "status", "Nothing typed below to file.");
      return;
    }
    const review = await scrubGate(t.note, { carryOver: true });
    if (!review) return;
    const map = scrubMapRef.current || [];
    const wire = (s) => boxApply(s, map);
    patchS({ ticketFiling: true });
    try {
      const res = await fetch(NotesGate.apiUrl("/api/admin/ticket"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + NotesGate.token() },
        body: JSON.stringify({ note: wire(t.note), where: location.host + location.pathname, target: wire(t.target) }),
      });
      const data = await res.json().catch(() => ({}));
      patchS({ ticketOffer: null, ticketFiling: false });
      pushThread("assistant", "status", res.ok && data.ok
        ? (data.card ? "Filed: " + data.card + " (Idea Draft)." : "Filed (Idea Draft).")
        : "Ticket not filed: " + (data.error || "the request failed") + "\nThe text remains above.");
    } catch (e) {
      patchS({ ticketFiling: false });
      pushThread("assistant", "status", "Ticket not filed: server unreachable.\nThe text remains above.");
    }
  };

  const dismissTicket = () => patchS({ ticketOffer: null });

  const takeBcbaQuestion = () => {
    const q = (S.bcbaOffer || "").trim();
    if (!q || !S.output) return;
    const sec = tool.formSections.find((x) => x.key === FOLLOWUP_KEY);
    if (!sec) { patchS({ bcbaOffer: "" }); return; }

    const current = String(S.output[FOLLOWUP_KEY] || "").trim();
    // A default "nothing to report" line is replaced rather than contradicted.
    const isDefault = /^no new questions or concerns/i.test(current);
    const next = (!current || isDefault) ? q : current + " " + q;

    const changes = [{ id: FOLLOWUP_KEY, heading: sec.heading, kind: sec.kind, value: next, prev: S.output[FOLLOWUP_KEY] }];
    // A question for the BCBA is an action item, so the box gets ticked with it.
    const tick = bcbaActionTick(S.output);
    if (tick) changes.push(tick);

    audit("revision", { bcba_question_added: 1 });
    patchS((st) => ({
      bcbaOffer: "",
      proposal: st.proposal
        ? { ...st.proposal, changes: [...st.proposal.changes, ...changes] }
        : { changes, hints: st.output?.hints || [], targetSectionId: FOLLOWUP_KEY, kind: "bcba" },
    }));
    pushThread("assistant", "status", tick
      ? "Added to \u201c" + sec.heading + "\u201d; \u201c" + tick.value[tick.value.length - 1] + "\u201d checked.\nBoth highlighted in the note."
      : "Added to \u201c" + sec.heading + "\u201d. It is highlighted in the note.");
  };

  const dismissBcbaQuestion = () => {
    audit("revision", { bcba_question_declined: 1 });
    patchS({ bcbaOffer: "" });
  };

  const takeRoutedChange = (ask) => {
    audit("revision", { routed_accepted: 1 });
    patchS((s) => ({
      proposal: s.proposal
        ? { ...s.proposal, changes: [...s.proposal.changes, ask] }
        : { changes: [ask], hints: s.output?.hints || [], targetSectionId: null, kind: "routed" },
      routingAsks: (s.routingAsks || []).filter((a) => a.id !== ask.id).length
        ? (s.routingAsks || []).filter((a) => a.id !== ask.id)
        : null,
    }));
    pushThread("assistant", "status", `Added to “${ask.heading}”. It is highlighted in the note.`);
  };

  const leaveRoutedChange = (ask) => {
    audit("revision", { routed_declined: 1 });
    patchS((s) => ({
      routingAsks: (s.routingAsks || []).filter((a) => a.id !== ask.id).length
        ? (s.routingAsks || []).filter((a) => a.id !== ask.id)
        : null,
    }));
    // The wording itself, kept where it can be read and reused. Dropping it is
    // the content loss this whole feature exists to stop.
    const text = Array.isArray(ask.value) ? ask.value.join(", ") : String(ask.value || "");
    pushThread("assistant", "answer", `\u201c${ask.heading}\u201d unchanged. Proposed text:\n\n${text}`);
  };

  const discardProposal = () => {
    if (S.proposal) audit("revision", { discarded: 1, sections: S.proposal.changes.length, kind: S.proposal.kind || "section" });
    patchS({ proposal: null });
  };

  const pendingChangeFor = (id) =>
    (S.proposal && S.proposal.changes.find((c) => c.id === id)) || null;

  /* THE COPY-PROMPT PATH IS FOR LOGGED-OUT VISITORS ONLY.
     His refinement of 2026-08-04: "If someone is not logged in, they get a
     basic-ass prompt from the copy prompt button. if you log in, it is
     generate-in-place."

     That resolves the fork cleanly, and better than removing it did. A
     logged-out visitor cannot reach the Worker at all, so a labelled prompt to
     paste elsewhere is the only value the page can give them - and because they
     are not authenticated, there was never any question of the voice block
     reaching them. Nothing leaks, because nothing is composed.

     Signed in, the button is gone and Generate Note is the only route, which is
     what makes it true that no authenticated output can bypass his voice. */
  const handleGeneratePrompt = async () => {
    const err = tool.validate(S.values);
    if (err) { refuseGenerate(err); return; }
    patchS({ error: "" });
    // Carries over so pressing this mid-note cannot clobber the live map and
    // strand the tokens already sitting in the open draft. On a fresh page there
    // is nothing to carry and it behaves exactly as it did.
    const review = await scrubGate(intakeFields(), { carryOver: true });
    if (!review) return;
    patchS({ promptText: tool.buildLabeledPrompt(scrubValues(review.map)) });
    setCopiedPrompt(false);
  };

  /* The signed-in half of this path is gone on the same ruling: Generate Note
     already produces the note through the Worker with the voice, the stances and
     the obligations, so a second signed-in button could only produce a worse
     result. tool.buildLabeledPrompt() keeps a production caller through the
     logged-out branch above, so it is not dead code and sap-register.spec.js
     still guards the surface it builds. */

  const handleCopyAll = () => {
    if (!S.output) return;
    navigator.clipboard.writeText(forClipboard(copyBlocks(tool, S.output, S.values).join("\n\n")));
    /* Every section went over, whatever shape the blocks were grouped into. A
       tool with copyGroups hands the EHR four blocks built from thirteen cards,
       and all thirteen are now in the EHR, so all thirteen get a mark. */
    markCopied(tool.formSections.map((sec) => ({
      id: sectionId(sec),
      text: sectionBody(sec, S.output, S.values),
    })));
    setCopied("all");
    setTimeout(() => setCopied(null), 1800);
    recordNoteLeft();
  };

  /* One EHR field. It goes out through handleCopy, the same door as a card's
     Copy, so whatever put-back that door applies applies here too. The field's
     parts are then marked copied one by one, against state text, for the same
     reason handleCopy marks a card against state text. */
  const handleCopyGroup = (group) => {
    if (!S.output) return;
    handleCopy("grp-" + group.heading, copyGroupBody(tool, group, S.output, S.values));
    const byId = new Map(tool.formSections.map((sec) => [sectionId(sec), sec]));
    markCopied(group.parts
      .filter((part) => byId.has(part.id))
      .map((part) => ({ id: part.id, text: sectionBody(byId.get(part.id), S.output, S.values) })));
  };

  /* ── Clear / reset ─────────────────────────────────────────────────── */

  // True when the active tool holds anything worth confirming before wiping -
  // typed input, a generated note, or a built prompt. Drives whether Clear shows
  // and whether it double-checks first.
  // A toggle sitting on its default is not content - it is the state a fresh
  // page starts in, and counting it would show Clear before anything is typed.
  const hasContent = () =>
    tool.inputs.some((f) =>
      f.type === "toggle"
        ? S.values[f.id] != null && S.values[f.id] !== f.defaultValue
        : (S.values[f.id] || "").trim() !== ""
    ) || !!S.output || !!S.promptText;

  // One-click reset for the next use. Wipes this tool's saved draft, then rebuilds
  // a blank session (freshSession reloads the now-empty draft). Autosave keeps the
  // note across an accidental reload; this is the deliberate "start fresh" escape.
  const handleClear = () => {
    if (loading) return;
    if (hasContent() && !window.confirm("Clear inputs and generated note?\nThis cannot be undone.")) return;
    if (window.NotesGate) {
      NotesGate.draft.clear(tool.id);
      NotesGate.draft.clear(scrubMapKey(tool.id));
      // A cleared note has never been pasted anywhere, so its copy marks go too.
      // Leaving them would tell the next note it was already in the EHR.
      NotesGate.draft.clear(copyMarksKey(tool.id));
    }
    setSessions((prev) => ({ ...prev, [tool.id]: freshSession(tool) }));
    /* THE REF TOO, NOT JUST THE STATE AND THE STORE.

       handleGeneratePrompt scrubs with carryOver:true and seeds itself from this
       ref, so a ref surviving a Clear hands the next note the previous note's
       entries: its numbering continues from the old high-water mark and
       mergeMaps carries the old word/token pairs straight into the new map.

       That was survivable while the map died with the page. It is not now: the
       autosave effect below writes whatever lands in state, so a stale ref would
       be PERSISTED into the new note's ledger. Clearing all three is what makes
       "Clear drops the ledger" true rather than half true. */
    scrubMapRef.current = [];
    /* A new intake is a new document: the page clears of this note go, and
       the next note starts with none. */
    if (window.NotesClears) NotesClears.dropDoc(clearDoc);
    setNoteNos((prev) => ({ ...prev, [tool.id]: (prev[tool.id] || 0) + 1 }));
    setCopied(null);
    setCopiedPrompt(false);
    // Same reason the ref is cleared: the tokens it names no longer exist.
    // A Clear is a new note, and the next [CLIENT] may be somebody else.
    forgetPutBack();
  };

  /* ── Note-freshness countdown ──────────────────────────────────────── */

  // Visible once a note exists, counting down the ~5-minute warm window from the
  // last call. Each generation/revision resets it (lastCallAt updates). At zero it
  // just rests - revisions still work, they only re-process the conversation once.
  // Read the live clock here (nowTick above is only the 1s re-render heartbeat) and
  // clamp to the window so a throttled/backgrounded tab can never show over 5:00.
  let cacheRemaining = null;
  if (S.output && S.lastCallAt) {
    const idleS = Math.max(0, Math.floor((Date.now() - S.lastCallAt) / 1000));
    cacheRemaining = Math.min(CACHE_WINDOW_S, CACHE_WINDOW_S - idleS);
  }

  /* ── The main button ───────────────────────────────────────────────────
     Generate Note until a Generate on this page load lands, then Regenerate
     in orange. His ruling of 2026-10-02: clicking it again is a different
     decision from revising in the panel, a new note from the raw intake, so
     the button says so. The label is the button's text, so its accessible name
     changes with it. While a call runs it reads Generating… in the existing
     disabled colours, whichever state it came from. */
  const genDisabled = loading || (loggedIn && !canUse);
  const regenerate = loggedIn && canUse && !loading && !!S.generated;
  const genLabel = !loggedIn
    ? "Log in"
    : !canUse
      ? "No access for this tool"
      : loading
        ? "Generating…"
        : regenerate ? "Regenerate" : (tool.genLabel || "Generate Note");

  /* ── Render helpers ────────────────────────────────────────────────── */

  const toggleExpand = (i) =>
    patchS((s) => ({ expanded: s.expanded.includes(i) ? s.expanded.filter((x) => x !== i) : [...s.expanded, i] }));

  /* Which questions have a box on this form to sit under, and which do not.
     Computed once per render rather than filtered inside each field, and
     computed OFF when the flag is off so nothing moves for anyone else.

     A question naming a field this form does not have is not placed and stays
     in the panel. Dropping it to keep the layout tidy would mean the tool asked
     something and then hid it, which is worse than any layout. */
  /* What the pill counts and the drawer lists, from the one record that already
     exists. Behind the flag, because the pill changing from a debt into a
     receipt is the thing he walks before it is anyone's default. */
  const changeEntries = (authorAidEnabled() && window.ChangesDrawer && S.corrections)
    ? window.ChangesDrawer.entriesFrom(S.corrections, S.markState, correctionHeadings)
    : [];

  const floorPlan = (authorAidEnabled() && window.QuestionInline && S.questions && S.questions.length)
    ? window.QuestionInline.placeQuestions(S.questions, (tool.inputs || []).map((i) => i.id))
    : { placed: {}, unplaced: (S.questions || []).map((q, qi) => ({ qi, question: q && q.question, field: (q && q.field) || null })) };

  /* One question's suggestions in the shape a row needs: the kept wording if
     they reworded it, the offered wording otherwise, and the one word for where
     it stands. Same source as the panel's, so the two can never disagree. */
  const inlineSuggestions = (qi) => {
    const q = (S.questions || [])[qi];
    return ((q && q.suggestions) || []).map((raw, si) => {
      const key = suggestKey(qi, si);
      const st = (S.suggestState || {})[key] || {};
      return {
        key,
        si,
        text: typeof st.text === "string" ? st.text : raw,
        state: suggestionDisposition(qi, si),
      };
    });
  };

  const renderInput = (f) => {
    /* A field the technicians have not been given yet draws nothing. It is
       still in tool.inputs, so it is still collected and still scrubbed, and it
       contributes an empty string to both, which is why the prompt for a
       technician without the flag is byte for byte what it always was. */
    if (f.aidOnly && !authorAidEnabled()) return null;

    /* THE ARRIVAL ANSWER. Two buttons and a third state, which is not having
       answered, and the third state is silent: this asks once, accepts nothing
       as an answer, and does not ask again. Asking twice would be nagging, and
       the whole point of the control is that it costs a second.

       A pressed button can be pressed again to unsay it, because a technician
       who taps the wrong one on a phone needs a way back that is not reloading
       the note. */
    if (f.type === "choice") {
      return (
        <div key={f.id} className="arrival" data-arrival-field={f.id}>
          <p className="arrival-ask">{f.label}</p>
          <div className="arrival-choices">
            {f.options.map((opt) => {
              const on = S.values[f.id] === opt.value;
              return (
                <button
                  key={String(opt.value)}
                  type="button"
                  data-arrival={opt.value}
                  data-arrival-on={on ? "true" : "false"}
                  aria-pressed={on ? "true" : "false"}
                  className={"arrival-choice" + (on ? " is-on" : "")}
                  onClick={() => setValue(f.id, on ? "" : opt.value)}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      );
    }

    if (f.type === "toggle") {
      return (
        <div key={f.id} style={{ marginBottom: 20 }}>
          <p style={lbl}>{f.label}</p>
          {/* wraps because a toggle is not always two options - BT's
              place-of-service has five and must not overflow on mobile */}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {f.options.map((opt) => (
              <button
                key={String(opt.value)}
                type="button"
                // Which option is on was shown by colour alone; a screen reader
                // (and the note bench) reads it from aria-pressed.
                aria-pressed={S.values[f.id] === opt.value ? "true" : "false"}
                onClick={() => setValue(f.id, opt.value)}
                style={{
                  padding: "8px 18px", borderRadius: 8,
                  border: S.values[f.id] === opt.value ? "2px solid #374528" : "1.5px solid #c0d4a8",
                  background: S.values[f.id] === opt.value ? "#374528" : "white",
                  color: S.values[f.id] === opt.value ? "white" : "#374528",
                  fontFamily: "inherit", fontWeight: 600, fontSize: 14, cursor: "pointer",
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      );
    }
    /* THE FLOOR PLAN. A question about this box is drawn under this box, so
       the technician can read what they wrote while they answer what was asked
       about it. Measured on an iPhone 14 profile: with the questions in the
       panel instead, the panel is 465px of a 664px viewport and the box the
       question names is behind it. */
    const asks = floorPlan.placed[f.id];
    return (
      <React.Fragment key={f.id}>
        <TextareaField
          field={f}
          value={S.values[f.id]}
          onChange={(val) => setValue(f.id, val)}
          meter={words ? words.fields[f.id] : null}
          revealed={!!S.wordsRevealed}
        />
        {asks && asks.length > 0 && window.QuestionInline && (
          <window.QuestionInline
            field={f.id}
            items={asks.map((a) => ({ ...a, suggestions: inlineSuggestions(a.qi) }))}
            drafts={S.answerDrafts}
            onDraft={(qi, v) => patchS({ answerDrafts: { ...(S.answerDrafts || {}), [qi]: v } })}
            onApprove={approveSuggestion}
            onRevert={toggleSuggestion}
            onEdit={editSuggestion}
          />
        )}
      </React.Fragment>
    );
  };

  // A proposed change rendered where it belongs: inside the section it changes,
  // marked against what is there now. Accept/Discard act on the whole proposal -
  // a revision can touch more than one section, and applying half of one would
  // leave the note in a state the model never produced.
  const renderPendingChange = (change) => {
    const count = S.proposal.changes.length;
    return (
      <div style={{ marginTop: 10 }}>
        {change.kind === "narrative" ? (
          <window.PendingDiff
            before={hydrate(change.prev)}
            after={hydrate(change.value)}
            onAsk={(hunk) => targetSection({
              kind: "span",
              id: change.id,
              heading: correctionHeadings[change.id] || "",
              text: hunk.text.trim(),
            })}
          />
        ) : (
          <div className="diff-view">
            {change.kind === "table"
              ? <GoalsTable columns={change.columns} rows={mapCells(change.value, hydrate)} onChange={() => {}} idPrefix={"prop-" + change.id} />
              : <Checklist options={tool.groupOptions[change.id]} selected={change.value} single={change.kind === "single"} />}
          </div>
        )}
        <div className="diff-actions">
          <button type="button" className="diff-accept" onClick={acceptProposal}>
            {count > 1 ? `Accept all ${count}` : "Accept"}
          </button>
          <button type="button" className="diff-discard" onClick={discardProposal}>Discard</button>
          <p className="diff-note">
            {count > 1
              ? <React.Fragment>{count} sections changed.<br />Accept applies all.</React.Fragment>
              : <React.Fragment>Green: added. Striped: reworded. Red mark: removed.<br />Tap a mark to see the original.</React.Fragment>}
          </p>
        </div>
      </div>
    );
  };

  /* GOAL NAMES ARE CHECKED AGAINST THE INTAKE, approved 2026-10-02. A table
     section that names a column in `checkAgainstIntake` has each row's name in
     that column compared with what the draft was written from, and a row whose
     name the intake never named is flagged for the clinician to correct or
     confirm. Never rewritten. Worked out on every render, so an edit to the
     name re-checks it as it is typed.

     Three readings of the intake, because the name can match through the scrub
     in either direction: the boxes as typed now, the scrubbed draft intake for a
     name still carrying a role token, and that same intake restored for a name
     the page put back from [[Tn]]. */
  const goalFlags = (sec, rows) => {
    const col = sec.checkAgainstIntake;
    if (!col || !window.GoalNames || !Array.isArray(rows)) return [];
    const scrubbed = S.draftIntake || "";
    const intakes = [
      collectFreeText(),
      scrubbed,
      NotesScrub.restoreOutput(scrubbed, scrubMapRef.current || []),
    ];
    const confirmed = S.goalConfirmed || {};
    return GoalNames.unmatched(rows.map((r) => (r && r[col]) || ""), intakes)
      .filter((ri) => !confirmed[GoalNames.normalise(rows[ri][col])]);
  };

  // Confirming is per name, so a row confirmed and then edited is checked again.
  const confirmGoal = (name) => {
    const key = window.GoalNames ? GoalNames.normalise(name) : "";
    if (!key) return;
    patchS((s) => ({ goalConfirmed: { ...(s.goalConfirmed || {}), [key]: true } }));
  };

  /* THE RAW TEXT VIEW of one section: the plain text Copy takes.

     A narrative is a box he types in, even where the preview draws correction
     marks. The first keystroke into a marked section puts the marks away, the
     same thing "Edit by hand" does, because a mark drawn over text he has since
     retyped would describe a sentence that is no longer there. Until he types,
     the marks stay, so switching back to Preview shows them again.

     Ticks, single picks, tables and facts are shown as the text Copy takes and
     are not editable here: each is a set of fields the form takes one at a
     time, and a box of free text would have no field to go back into. A change
     waiting to be accepted is drawn as it is in Preview, because it is a
     decision rather than text. */
  /* A raw box is as tall as its text. The row count above only counts line
     breaks, so on a phone a field that wraps was cut short and hid the end of
     what Copy takes. The ref runs on every render, so the box follows each edit. */
  const fitRawBox = (el) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = (el.scrollHeight + el.offsetHeight - el.clientHeight) + "px";
  };
  const renderRawSection = (sec) => {
    const id = sectionId(sec);
    const pending = pendingChangeFor(id);
    if (pending) return renderPendingChange(pending);
    const rawBox = { width: "100%", padding: "11px 12px", borderRadius: 7, border: "1px solid #c0d4a8", fontSize: 14, color: "#2d3a1f", lineHeight: 1.65, resize: "vertical", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" };
    const shown = hydrate(sectionBody(sec, S.output, S.values));
    if (sec.kind !== "narrative") {
      return (
        <textarea
          readOnly
          data-raw-section={id}
          data-raw-readonly="true"
          value={shown}
          title="Set in Preview."
          ref={fitRawBox}
          rows={Math.max(2, shown.split("\n").length)}
          style={{ ...rawBox, background: "#f7fbf3", color: "#5a6b4a" }}
        />
      );
    }
    const marked = !!(S.corrections && S.corrections.sections[id]);
    return (
      <textarea
        value={shown}
        data-raw-section={id}
        data-section-id={id}
        data-section-heading={sec.heading}
        onChange={(e) => {
          const next = dehydrate(e.target.value);
          if (marked) dismissCorrections(id);
          patchS((s) => ({ output: { ...s.output, [id]: next } }));
          markSectionRevised(id);
        }}
        placeholder={sec.emptyNote || ""}
        ref={fitRawBox}
        rows={Math.max(3, Math.ceil(shown.length / 95) + 1)}
        style={{ ...rawBox, minHeight: sec.minHeight || 84, background: "white" }}
      />
    );
  };

  const renderSectionContent = (sec) => {
    const id = sectionId(sec);
    const v = S.output[id];
    const pending = pendingChangeFor(id);
    if (pending) return renderPendingChange(pending);
    if (sec.kind === "narrative") {
      /* A section the corrections pass changed is drawn as marks rather than as
         a textarea, because a textarea cannot carry a strikethrough. The marks
         are already in the note, so this is a view of what it says and not a
         thing waiting to be accepted. "Edit by hand" is how the box comes back. */
      const marked = S.corrections && S.corrections.sections[id];
      if (marked) {
        return (
          <React.Fragment>
            <CorrectionsView
              id={id}
              ops={marked}
              hydrate={hydrate}
              /* `why` is the section line, kept as the fallback for a change
                 the pass quoted nothing for. `reasons` is per mark, which is
                 his 2026-09-20 ruling and what the rail under the note reads. */
              marks={{
                why: (S.corrections.marks.find((m) => m.id === id) || {}).sectionWhy || "",
                reasons: S.corrections.marks.reduce((acc, m) => {
                  if (m.id === id && m.why) acc[m.key] = m.why;
                  return acc;
                }, {}),
              }}
              state={S.markState}
              headings={correctionHeadings}
              quiet={authorAidEnabled()}
              onToggle={toggleCorrection}
              onEdit={editCorrection}
              onGoToOrigin={goToOrigin}
              /* Queued asks are drawn here, under the section they are about.
                 The one Send is NOT here: it lives in the Ask NoMe panel, per
                 his ruling that the whole note goes in one move. */
              queue={S.askQueue}
              onAsk={queueAsk}
              onDropAsk={dropAsk}
              onDismiss={dismissDeletion}
              onReopen={reopenDeletion}
            />
            <button
              type="button"
              className="cx-done"
              data-corrections-done={id}
              onClick={() => dismissCorrections(id)}
              title={"Hide marks and edit as text.\nChanges stay applied."}
            >
              Edit by hand
            </button>
          </React.Fragment>
        );
      }
      const empty = !(v || "").trim();
      /* Drawn hydrated, stored dehydrated: his words are on the screen and
         never in S.output, which is what every later call quotes. */
      const shown = hydrate(v || "");
      return (
        <textarea
          value={shown}
          // Selecting inside one of these is what raises the "Revise this" chip;
          // the attributes are how the selection handler knows which section it
          // is in without threading refs through every row.
          data-section-id={id}
          data-section-heading={sec.heading}
          onChange={(e) => { const next = dehydrate(e.target.value); patchS((s) => ({ output: { ...s.output, [id]: next } })); markSectionRevised(id); }}
          placeholder={sec.emptyNote || ""}
          // Sized to the prose rather than to a fixed box: at full width these
          // no longer need an internal scrollbar to show four sentences, which
          // is what made them feel like the smallest thing on the page.
          rows={Math.max(3, Math.ceil(shown.length / 105) + 1)}
          style={{ width: "100%", minHeight: sec.minHeight || 84, padding: "11px 12px", borderRadius: 7, border: "1px solid #c0d4a8", fontSize: 14.5, color: "#2d3a1f", lineHeight: 1.7, resize: "vertical", background: "white", opacity: empty ? 0.75 : 1 }}
        />
      );
    }
    if (sec.kind === "single") {
      return <Checklist options={tool.groupOptions[sec.group]} selected={v} single />;
    }
    if (sec.kind === "checklist") {
      return (v && v.length)
        ? <Checklist options={tool.groupOptions[sec.group]} selected={v} sectionId={id} />
        : <p style={{ fontSize: 13, color: "#9aab86", fontStyle: "italic" }}>{sec.emptyNote || "No options suggested."}</p>;
    }
    if (sec.kind === "table") {
      const gp = id === "goalsAnalyzed" ? S.goalPicker : null;
      const waiting = gp ? swapPlan(gp, Array.isArray(v) ? v : []) : null;
      const swapState = swap.names.length ? "pending" : (waiting && (waiting.added.length || waiting.removed.length) ? "waiting" : "idle");
      const picker = (gp && window.GoalPicker)
        ? (
          <window.GoalPicker
            candidates={gp.candidates.map((c) => ({ ...c, shown: shownGoal(c.name), source: shownGoal(c.source), why: shownGoal(c.why) }))}
            picked={window.GoalPicks.checked(gp.picks)}
            pending={swap.names}
            state={swapState}
            onToggle={toggleGoalPick}
          />
        )
        : null;
      return (
        <React.Fragment>
          {picker}
          <GoalsTable
            columns={sec.columns}
            rows={mapCells(v, hydrate)}
            onChange={(rows) => patchS((s) => ({ output: { ...s.output, [id]: mapCells(rows, dehydrate) } }))}
            onCopyCell={handleCopy}
            copiedId={copied}
            idPrefix={id}
            checkColumn={sec.checkAgainstIntake}
            flagged={goalFlags(sec, v)}
            onConfirm={confirmGoal}
            rowKeys={goalRowKeys(Array.isArray(v) ? v : [])}
            leaving={swap.leaving}
            entering={swap.entering}
            onReorder={window.GoalOrder ? reorderGoalRows : undefined}
            orderLearned={!!window.GoalOrder && !window.GoalOrder.isDefault(goalOrder)}
            onResetOrder={resetGoalOrder}
          />
        </React.Fragment>
      );
    }
    if (sec.kind === "facts") {
      return <FactRows rows={sec.rows} output={S.output} values={S.values} />;
    }
    return null;
  };

  /* ── Layout ────────────────────────────────────────────────────────── */

  // Selecting a phrase inside a narrative raises a chip that targets just that
  // phrase - the same gesture as annotating a document.
  /* ── Point at anything ──────────────────────────────────────────────────
     His note: clicking only worked where a yellow bar already said it would,
     which is clunky next to Lavish where you can click anything. Point mode is
     the answer, and the scope is by role, his call: an admin can point at the
     whole page including labels, help text and buttons, because that is where
     their feedback about the TOOL comes from. Everyone else points at note
     content only, so a technician cannot ask NoMe to revise a heading.

     A click inside a section resolves to that section, so pointing lands in the
     existing revision flow rather than a parallel one. A click anywhere else is
     about the page, and says so. */
  /* Read at render rather than held in state, so a login or a logout moves it
     on the next paint. `loggedIn` is what forces that paint. Two things read it:
     the point scope below, and whether Copy All comes back on a tool that hides
     it. */
  const isAdmin = !!(window.NotesGate && NotesGate.isAdmin && NotesGate.isAdmin());
  const pointScope = isAdmin ? "page" : "note";
  const [pointMode, setPointMode] = React.useState(false);

  // Leaving point mode armed across a logout would let a technician inherit an
  // admin's whole-page scope.
  React.useEffect(() => { if (!loggedIn) setPointMode(false); }, [loggedIn]);

  React.useEffect(() => {
    if (!pointMode) return;

    // Never let the assistant's own furniture become a target: pointing at the
    // pill to turn pointing off would otherwise capture the pill.
    /* Only the toggle. His ruling of 2026-08-05 opened the rest of the assistant
       up: conversation text so a message can be about what was said, and the
       panel itself so a bug in it can be reported from inside it. The toggle
       stays out because turning pointing OFF has to remain possible while
       pointing is on. Everything else in there is one click, and that click
       disarms the mode anyway. */
    const OURS = ".point-toggle, [data-revise-chip], #eb-backdrop, #notes-login-backdrop, noaba-bar";
    const eligible = (el) => {
      if (!el || !el.closest || el.nodeType !== 1) return false;
      if (el.closest(OURS)) return false;
      if (pointScope === "page") return true;
      return !!el.closest("[data-section-key]");
    };

    let hovered = null;
    const clearHover = () => {
      if (hovered) hovered.classList.remove("point-hover");
      hovered = null;
    };
    const onOver = (e) => {
      const el = e.target;
      if (hovered === el) return;
      clearHover();
      if (!eligible(el)) return;
      el.classList.add("point-hover");
      hovered = el;
    };

    // Capture phase, and preventDefault: while pointing, a click means "this is
    // what I am talking about", not "press this button". Without that, pointing
    // at Generate Note would generate a note.
    const onClick = (e) => {
      const el = e.target;
      // Our own controls keep working: turning pointing off has to be possible
      // while pointing is on.
      if (!el || !el.closest || el.closest(OURS)) return;

      // Everything else is swallowed, in scope or not. Out of scope used to
      // fall through, so a technician who armed pointing and clicked Generate
      // Note generated a note. Arming a mode and then having a button fire is
      // the wrong surprise; an out-of-scope click should simply do nothing and
      // leave pointing armed so they can try again.
      e.preventDefault();
      e.stopPropagation();
      if (!eligible(el)) return;

      clearHover();
      setPointMode(false);

      const card = el.closest("[data-section-key]");
      if (card && card.getAttribute("data-revisable") === "true") {
        targetSection({
          kind: "section",
          id: card.getAttribute("data-section-key"),
          heading: card.getAttribute("data-section-title") || "",
        });
        return;
      }

      // A turn in the conversation refers to what was SAID, not to the tool and
      // not to a section. It carries the quoted words and leaves the message on
      // its ordinary path, so "do what you said there" still revises the note.
      const turn = el.closest("[data-thread-turn]");
      if (turn) {
        const said = (turn.textContent || "").trim().replace(/\s+/g, " ");
        targetSection({
          kind: "quote",
          id: "quote",
          heading: turn.getAttribute("data-thread-turn") || "",
          text: said.slice(0, 300),
        });
        return;
      }

      // Anything else is feedback about the page, the assistant panel included.
      // Carry a short, readable description rather than a selector: it is what
      // the clinician sees, and what makes the message make sense read back.
      // A container's textContent is the whole page, which records nothing
      // useful and drags the assistant's own chrome in with it. Take what the
      // element itself says: its explicit label, then its own text nodes, then
      // the first heading or control inside it.
      const flat = (t) => (t || "").trim().replace(/\s+/g, " ");
      const ownText = flat(Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" "));
      // Headings only. Any control inside a container would do: on a form-heavy
      // page the first one is arbitrary, and "5:00" says less than nothing.
      const heading = el.querySelectorAll
        ? Array.from(el.querySelectorAll("h1, h2, h3")).find((n) => !n.closest(OURS))
        : null;
      const label =
        (el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder"))) ||
        ownText ||
        (heading ? flat(heading.textContent) : "") ||
        (el.tagName.toLowerCase() + (el.id ? "#" + el.id : ""));
      targetSection({
        kind: "page",
        id: "page:" + (el.id || el.className || el.tagName.toLowerCase()),
        heading: card ? (card.getAttribute("data-section-title") || "") : "",
        text: label.slice(0, 120),
      });
    };

    const onKey = (e) => { if (e.key === "Escape") { clearHover(); setPointMode(false); } };

    /* TOUCH, and why this is three more listeners rather than a rewrite.
       A phone has no hover, so a technician who arms pointing and reaches for a
       section cannot see what they are about to send until they have sent it.
       A press paints the same outline a mouse gets from hovering, lifting
       clears it, and the tap then reaches onClick above on its ordinary path.
       So what a touch DOES here is unchanged. Only what it shows is new.

       Every binding above is mouse-only: mouseover, click, keydown. These
       three read e.pointerType and return on anything that is not "touch", so
       a mouse, a pen and a hybrid laptop's trackpad all fall straight out and
       a machine with no touchscreen installs three listeners that never fire.
       That gate is the whole reason this is an expansion. */
    const onTouchDown = (e) => { if (e.pointerType === "touch") onOver(e); };
    const onTouchLift = (e) => { if (e.pointerType === "touch") clearHover(); };

    document.addEventListener("mouseover", onOver, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onTouchDown, true);
    document.addEventListener("pointerup", onTouchLift, true);
    document.addEventListener("pointercancel", onTouchLift, true);
    document.body.classList.add("is-pointing");
    return () => {
      clearHover();
      document.removeEventListener("mouseover", onOver, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onTouchDown, true);
      document.removeEventListener("pointerup", onTouchLift, true);
      document.removeEventListener("pointercancel", onTouchLift, true);
      document.body.classList.remove("is-pointing");
    };
  }, [pointMode, pointScope]);

  const { chipEl, clearChip } = useTextSelection((annotation) => targetSection(annotation));

  return (
    <React.Fragment>

      {/* Floating note-freshness countdown - sits above the page, out of the way. */}
      {cacheRemaining !== null && <CacheTimer remaining={cacheRemaining} />}

      {chipEl}

      <RevisionPanel
        open={panelOpen}
        onToggle={() => { setPanelOpen((o) => !o); clearChip(); }}
        thread={S.thread}
        annotation={S.annotation}
        onClearAnnotation={() => patchS({ annotation: null })}
        draft={S.panelDraft}
        onDraft={(v) => patchS({ panelDraft: v })}
        onSend={sendFromPanel}
        onAskAdvice={askWhatWouldYouDo}
        canAsk={!!S.output}
        pairCount={pairCount}
        onExportPairs={() => {
          const n = window.VoiceCapture?.exportPairs() || 0;
          if (n) { window.VoiceCapture.clearPairs(); setPairCount(0); }
          pushThread("assistant", "status", n
            ? `Exported ${n} captured edit${n === 1 ? "" : "s"}. Move the file into ~/Private/voice-corpus and run import-pairs.mjs.`
            : "Nothing captured yet.");
        }}
        loading={loading}
        questions={S.questions}
        answeredRounds={S.answeredRounds}
        suggestState={S.suggestState}
        changes={changeEntries}
        onApproveChange={approveChange}
        onRevertChange={toggleCorrection}
        onEditChange={editCorrection}
        onGoToSection={goToOrigin}
        /* The queue's rows are in the note; the count and the one Send are here,
           which is his ruling. Passed as a list so the panel can name where each
           one is and jump to it. */
        asks={Object.keys(S.askQueue || {}).map((k) => S.askQueue[k])}
        /* The expert's questions, asked here (his ruling of 2026-10-04). A claim
           on a tool that routes it keeps its one-click answers. */
        expertQuestions={expertQuestions}
        expertAnswers={S.expertAnswers}
        onExpertAnswer={answerExpert}
        onSendExpertAnswers={sendExpertAnswers}
        /* The particulars check (DEV-3): the count line and one row per
           particular it could not place. */
        particulars={S.particulars}
        onPlaceParticular={placeParticular}
        claimAnswers={S.claimAnswers}
        onClaimAnswer={claimAnswerable ? answerFunctionClaim : null}
        onSendAsks={sendAsks}
        onAskChange={queueAsk}
        onGoToAsk={goToOrigin}
        suggestionAccepted={suggestionAccepted}
        onToggleSuggestion={toggleSuggestion}
        onEditSuggestion={editSuggestion}
        suggestionDisposition={suggestionDisposition}
        /* Which question indexes the page already drew, so the panel does not
           draw them again. A map rather than a count: the placed ones are not
           necessarily the first ones. */
        placedQuestions={Object.keys(floorPlan.placed).reduce((acc, f) => {
          floorPlan.placed[f].forEach((a) => { acc[a.qi] = true; });
          return acc;
        }, {})}
        onApproveSuggestion={approveSuggestion}
        acceptedSuggestions={acceptedSuggestions().length}
        suggestionPicked={suggestionPicked()}
        pendingAnswers={!!answeredInPlace()}
        sendLockSeconds={sendLockSeconds()}
        inPlaceChars={inPlaceChars()}
        skipHeld={gateHolds()}
        unread={S.questions ? S.questions.length : 0}
        quality={noteQuality()}
        loggedIn={loggedIn}
        pointMode={pointMode}
        onPointMode={setPointMode}
        pointScope={pointScope}
        ticketOffer={S.ticketOffer}
        ticketFiling={S.ticketFiling}
        onFileTicket={fileTicket}
        onDismissTicket={dismissTicket}
        bcbaOffer={S.bcbaOffer}
        onTakeBcba={takeBcbaQuestion}
        onDismissBcba={dismissBcbaQuestion}
        routingAsks={S.routingAsks}
        onTakeRouted={takeRoutedChange}
        onLeaveRouted={leaveRoutedChange}
        intro={tool.assistantIntro}
      />

      <div style={{ maxWidth: 860, margin: "0 auto" }}>

      {/* Ribbon - only when there is something to switch between. A page that
          mounts one tool (BT) would otherwise show a single dead tab. */}
      {TOOLS.length > 1 && (
        <div className="tool-ribbon" role="tablist" aria-label="Note tools">
          {TOOLS.map((t) => (
            <button key={t.id} role="tab" aria-selected={t.id === activeId} className={t.id === activeId ? "active" : ""} onClick={() => switchTool(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
      )}

      <div className="tool-panel" key={tool.id}>

        {/* Header */}
        <div style={{ marginBottom: 20, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            <h1 style={{ fontSize: 26, fontWeight: 700, color: "#2d3a1f", marginBottom: 4 }}>{tool.title}</h1>
            <p style={{ fontSize: 14, color: "#5a6b4a", whiteSpace: "pre-line" }}>{tool.subtitle}</p>
            {/* Which mode this tab is in has to be readable, not inferred from
                the URL: the toggle exists to produce two samples for comparison,
                and a tab that doesn't say invites mislabelling them. */}
            {schemaDisabled() && (
              <p style={{ display: "inline-block", marginTop: 8, padding: "3px 11px", borderRadius: 999, border: "1px solid #d4b483", background: "#fdf6e8", color: "#7a5a1a", fontSize: 11.5, fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase" }}>
                Schema off - unconstrained draft
              </p>
            )}
          </div>
          {/* The "Scrubber" link is gone from the drafters, on his call of
              2026-08-04: "old news. hide it on the drafters." The scrub now runs
              inside the drafting flow itself, so sending someone to a separate
              page to do it by hand is an older way of working that the tool has
              outgrown. notes/scrubber.html was removed on 2026-10-17 as deprecated.
              Its wrapper goes too, or
              the header keeps an empty flex column reserving space for nothing. */}
        </div>

        {/* Disclaimer */}
        <div style={{ marginBottom: 24, padding: "14px 18px", borderRadius: 10, border: "1.5px solid #d4b483", background: "#fdf6e8", color: "#5a4420", fontSize: 13, lineHeight: 1.55 }}>
          Use is subject to the laws and regulations of the user's jurisdiction.<br />
          The user reviews all output for accuracy and remains responsible for credentialing board ethics compliance.<br />
          <strong style={{ color: "#7a5a1a" }}>Do not enter PHI (Protected Health Information).</strong><br />
          PHI: names, dates of birth, addresses, phone numbers, ID or insurance numbers, any other client identifier.
        </div>

        {/* The documentation-standards panel used to sit here. Removed: they are
            global best practice and already enforced in the prompt, so showing
            them on a clinical surface was chrome the technician had to scroll
            past on every note. ADMIN_STYLE_RULES still drives the prompt. */}

        {/* Inputs. data-find-scope is where find-replace.js looks for text
            fields; the opener sits at the top of the card it searches. */}
        <div style={card} data-find-scope="form">
          {window.NoteFindReplace && (
            <div className="find-open-row">
              <button
                type="button"
                className="find-open"
                onClick={() => NoteFindReplace.open()}
                title={"Find and replace in these boxes\nCmd+Option+F (Mac) or Ctrl+Alt+F"}
              >
                Find and replace
              </button>
            </div>
          )}
          {tool.inputs.map(renderInput)}

          {words ? <ReadyBar reading={words} /> : null}

          {S.error && <p style={{ color: "#c0392b", fontSize: 13, marginBottom: 12, whiteSpace: "pre-line" }}>{S.error}</p>}
          {/* The legal notice, which used to be a modal accepted once per page load
              and then never read again. It sits here instead, beside the box being
              typed into, where it is in front of the clinician every time rather
              than once. Same words, load-bearing ones unabridged. */}
          <div style={{ margin: "0 0 14px", padding: "10px 14px", borderRadius: 10, border: "1px solid #d9c9a3", background: "#fdfaf2", color: "#5a4420", fontSize: 12, lineHeight: 1.55, whiteSpace: "pre-line" }}>
            {NotesScrub.ACK_NOTICE}
          </div>

          {/* A role word he typed on purpose is not a removal to warn about.
              It is listed in the put-back table, which is where it is used. */}
          {S.scrubMap.some((m) => !m.restore && !m.roleWord) && (
            <div style={{ margin: "0 0 16px", borderRadius: 10, border: "2px solid #c8962a", overflow: "hidden" }}>
              <div style={{ padding: "8px 14px", background: "#fdf3dc", color: "#5a3d00", fontSize: 12, lineHeight: 1.5 }}>
                <strong>Removed before sending.</strong><br />
                <span style={{ color: "#7a6020" }}>Substitute back in the EHR.</span>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 7 }}>
                  {/* Round-tripped words are not listed. The banner tells a
                      clinician what to substitute back in their EHR, and a word
                      that comes back on its own needs no substituting: listing it
                      would send them looking for a change that is not there. */}
                  {/* No "not a name" button. It wrote the word to the device
                      for good and queued it for every device, from any login,
                      so a real name cleared once went out as written in every
                      note after. */}
                  {S.scrubMap.filter((m) => !m.restore && !m.roleWord).map((m) => (
                    <span key={m.name} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "#fff", border: "1px solid #e0cb9a", borderRadius: 999, padding: "3px 10px", fontSize: 12 }}>
                      <span>
                        <strong>{m.identifier ? m.kind || "identifier" : m.name}</strong> → {m.token}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
              <div style={{ padding: "10px 14px", background: "#fff8ec", color: "#3d2a00", fontSize: 13.5, fontWeight: 600, lineHeight: 1.55, whiteSpace: "pre-line" }}>
                ⚠️ {NotesScrub.SCRUB_GUIDANCE}
              </div>
            </div>
          )}

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <button
              onClick={!loggedIn ? () => NotesGate.openLogin() : (canUse ? handleGenerate : undefined)}
              disabled={genDisabled}
              /* Short of the word floor the button still takes the click, because
                 the click is what reveals which boxes are short and moves the
                 cursor to the first. It only looks and announces itself as not
                 ready yet. */
              aria-disabled={words && !words.ready ? "true" : undefined}
              title={words && !words.ready ? words.remaining + " more words to go before this can generate" : undefined}
              className={"note-generate" + (regenerate ? " is-regenerate" : "")}
              style={{
                padding: "11px 28px", borderRadius: 8, border: "none",
                // The orange state takes its colours from notes-page.css, so its
                // hover can work. Inline colour would win over the stylesheet.
                ...(regenerate ? {} : { background: (genDisabled || (words && !words.ready)) ? "#a0b890" : "#374528", color: "white" }),
                fontSize: 15, fontWeight: 600,
                cursor: genDisabled ? "not-allowed" : "pointer",
              }}
            >
              {genLabel}
            </button>
            {!loggedIn && (
              <button
                onClick={handleGeneratePrompt}
                title={"Builds a prompt to paste into any AI.\nLog in to generate the note here."}
                style={{ padding: "11px 18px", borderRadius: 8, border: "1.5px solid #374528", background: "white", color: "#374528", fontSize: 14, fontWeight: 600, cursor: "pointer" }}
              >
                Generate Prompt
              </button>
            )}
            {hasContent() && (
              <button
                onClick={handleClear}
                disabled={loading}
                title="Clear inputs and generated note to start fresh"
                style={{ padding: "11px 18px", borderRadius: 8, border: "1.5px solid #d4b483", background: "white", color: "#7a5a1a", fontSize: 14, fontWeight: 600, cursor: loading ? "not-allowed" : "pointer", opacity: loading ? 0.6 : 1 }}
              >
                Clear
              </button>
            )}
            {loggedIn && (
              <button onClick={() => NotesGate.logout()} style={{ marginLeft: "auto", padding: "9px 16px", borderRadius: 8, border: "1.5px solid #c0d4a8", background: "white", color: "#5a6b4a", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                Log out
              </button>
            )}
          </div>
        </div>

        {/* Generated Prompt - logged out only. */}
        {!loggedIn && S.promptText && (
          <div style={card}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 12 }}>
              <div>
                <h2 style={{ fontSize: 17, fontWeight: 700, color: "#2d3a1f" }}>Generated Prompt</h2>
                {tool.promptIntro ? <p style={{ fontSize: 13, color: "#5a6b4a", marginTop: 3, whiteSpace: "pre-line" }}>{tool.promptIntro}</p> : null}
              </div>
              <button
                onClick={() => { navigator.clipboard.writeText(S.promptText); setCopiedPrompt(true); setTimeout(() => setCopiedPrompt(false), 1800); }}
                style={{ padding: "7px 16px", borderRadius: 7, border: "1.5px solid #374528", background: "white", color: "#374528", fontSize: 13, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap", marginLeft: 16 }}
              >
                {copiedPrompt ? "Copied!" : "Copy"}
              </button>
            </div>
            <textarea
              readOnly
              value={S.promptText}
              style={{ width: "100%", minHeight: 220, padding: 12, borderRadius: 8, border: "1px solid #c0d4a8", fontSize: 13, color: "#2d3a1f", lineHeight: 1.6, resize: "vertical", background: "#f7fbf3", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}
            />
          </div>
        )}

        {/* Output */}
        {S.output && (
          <div style={{ ...card, marginBottom: 20 }} data-testid="generated-note">
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h2 style={{ fontSize: 17, fontWeight: 700, color: "#2d3a1f" }}>{tool.outputTitle || "Generated Note"}</h2>
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>
              {/* One toggle, remembered per tool (readNoteView). */}
              <div role="group" aria-label="Note view" data-testid="note-view-toggle" style={{ display: "inline-flex", border: "1.5px solid #c0d4a8", borderRadius: 7, overflow: "hidden" }}>
                {[["preview", "Preview"], ["raw", "Raw text"]].map(([view, label]) => (
                  <button
                    key={view}
                    type="button"
                    data-note-view={view}
                    aria-pressed={noteView === view}
                    onClick={() => chooseNoteView(view)}
                    style={{ padding: "6px 12px", border: "none", background: noteView === view ? "#374528" : "white", color: noteView === view ? "white" : "#374528", fontSize: 13, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap" }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {/* Copy All is per-tool. Some EHR forms take one field at a time,
                  where a single combined blob is never what gets pasted.

                  An admin gets it back regardless, his call on 2026-08-06: "I
                  was wrong - for admin mode I do want copy all on the notes."
                  The reason it is hidden is about the technician's EHR workflow,
                  and he is not doing that job when he opens the tool. */}
              {(tool.copyAll !== false || isAdmin) && (
                <button
                  onClick={handleCopyAll}
                  style={{ padding: "7px 16px", borderRadius: 7, border: "1.5px solid #374528", background: copied === "all" ? "#374528" : "white", color: copied === "all" ? "white" : "#374528", fontSize: 13, fontWeight: 600, cursor: "pointer" }}
                >
                  {copied === "all" ? "Copied!" : "Copy All"}
                </button>
              )}
              </div>
            </div>
            <p style={{ fontSize: 13, color: "#7a9460", marginBottom: 20, lineHeight: 1.55 }}>
              Checkbox suggestions are inferred from the intake; verify before checking the form.<br />
              Narratives are editable.<br />
              <strong style={{ color: "#5a6b4a" }}>Click a section or select a phrase to revise it.</strong><br />
              {"\ud83d\udca1"} possible missing detail.<br />
              {"\u26a0"} possible grounds for claim rejection.
            </p>

            {/* The put-back table. It lives in the output, so it is not on the
                page before there is a note, and only when the note carries a
                role token, because on a note with none it would do nothing. */}
            {roleTokens.length > 0 && (
              <div data-testid="put-back-panel" style={{ margin: "0 0 20px", borderRadius: 10, border: "1.5px solid #c0d4a8", background: "#f7faf3", overflow: "hidden" }}>
                <div style={{ padding: "10px 14px 0", fontSize: 13, color: "#3a4326", lineHeight: 1.5 }}>
                  <strong>Words for tokens</strong>
                </div>
                  <div style={{ padding: "10px 14px 12px" }}>
                    {/* A GRID, NOT A WRAPPING FLEX ROW. On a 390px screen the flex
                        version wrapped the input under the wider tokens and not
                        under the narrow ones, so "[CLIENT]" sat beside its box
                        while "[CAREGIVER-2]" sat above its own. A three-column grid
                        with a minmax(0,1fr) input shrinks instead of wrapping, so
                        every row keeps one baseline at any width. No test sees
                        this; a screenshot did. */}
                    {roleTokens.map((m) => (
                      <div key={m.token} style={{ display: "grid", gridTemplateColumns: "auto auto minmax(0, 1fr)", gap: 8, alignItems: "center", marginBottom: 7 }}>
                        <code style={{ fontSize: 12, background: "#fff", border: "1px solid #dde8cf", borderRadius: 5, padding: "3px 7px", color: "#5a6b4a", whiteSpace: "nowrap" }}>{m.token}</code>
                        <span style={{ color: "#9ab383", fontSize: 13 }}>→</span>
                        <input
                          type="text"
                          data-testid={"put-back-input-" + m.token}
                          value={putBack[m.token] || ""}
                          placeholder={m.name || ""}
                          aria-label={"Word for " + m.token}
                          onChange={(e) => setPutBack((p) => Object.assign({}, p, { [m.token]: e.target.value }))}
                          style={{ width: "100%", minWidth: 0, fontSize: 13, padding: "5px 9px", borderRadius: 6, border: "1.5px solid #c0d4a8", background: "#fff", color: "#2d3a1f" }}
                        />
                      </div>
                    ))}
                    <p style={{ fontSize: 11.5, color: "#7a9460", margin: "8px 0 0", lineHeight: 1.5 }}>
                      Shown in the note and in copies.<br />
                      Sent to NoMe as tokens.<br />
                      A blank field keeps the token. Copy drops its brackets.<br />
                      Cleared on each new note.
                    </p>
                  </div>
              </div>
            )}

            {/* The strip sits at the top of the output and sticks there, because
                the question it answers ("what have I not pasted yet") is the one
                the technician carries the whole way down a long note. It renders
                only behind ?aid=1 and it reads state the tool already keeps, so
                the current page is byte-identical without the flag. */}
            {authorAidEnabled() && window.SectionMap && (
              <window.SectionMap
                sections={tool.formSections.map((sec) => ({ id: sectionId(sec), heading: sec.heading }))}
                marks={copyMarks[tool.id] || {}}
                textOf={(id) => {
                  const sec = tool.formSections.find((x) => sectionId(x) === id);
                  return sec ? sectionBody(sec, S.output, S.values) : "";
                }}
                onJump={(id) => {
                  const el = document.querySelector('[data-section-key="' + id + '"]');
                  if (el && el.scrollIntoView) el.scrollIntoView({ behavior: "smooth", block: "center" });
                }}
                /* A changed tile hands the technician the fix rather than the
                   news: it scrolls them there and copies the current text in the
                   same tap, which clears the tile back to copied. That is the
                   whole reason a lock was never needed here. */
                onRecopy={(id) => {
                  const sec = tool.formSections.find((x) => sectionId(x) === id);
                  if (!sec) return;
                  const el = document.querySelector('[data-section-key="' + id + '"]');
                  if (el && el.scrollIntoView) el.scrollIntoView({ behavior: "smooth", block: "center" });
                  handleCopy("sec-" + id, sectionBody(sec, S.output, S.values));
                }}
              />
            )}

            <ConflictPanel
              conflicts={S.conflicts}
              onAnswer={takeReading}
              busy={loading || !!S.proposal}
            />
            <NoteHints hints={S.output.hints} catalog={tool.hintCatalog} />
            <ExpertReading
              expert={S.expert}
              claimAnswers={S.claimAnswers}
              onClaimAnswer={claimAnswerable ? answerFunctionClaim : null}
              busy={loading || !!S.proposal}
            />

            <div className="output-grid">
              {tool.formSections.map((sec, i) => {
                const id = sectionId(sec);
                const isNarrative = sec.kind === "narrative";
                // The prose is what the technician reads, edits and signs their
                // name to, so it gets the whole width. Everything else is a list
                // of ticks they glance at on the way to their EHR form, and
                // pairing those up halves how far they have to scroll to reach
                // the next narrative.
                // Narratives are always full width because prose needs the
                // room. Anything else can ask for it: a goals table has columns
                // that do not fit in half a row, and a single yes/no reads
                // better as one short band than as a tall half-card.
                const fullRow = isNarrative || sec.fullWidth === true;
                const targeted = S.annotation && S.annotation.id === id;
                // Facts echo the clinician's own quick-picks - there is nothing
                // for the model to revise, so they are not a revision target.
                const revisable = isModelSection(sec) && !S.proposal;
                // A tool with copyGroups gets one Copy per EHR field, above the
                // first card that field covers. The cards keep their own Copy.
                const group = groupStartingAt(tool, id);
                return (
                  <React.Fragment key={id}>
                  {group && (
                    <div
                      className="full-row"
                      data-testid="copy-group"
                      data-group={group.heading}
                      // Wraps rather than squeezes: the heading keeps its own
                      // width and the button drops below it when both do not fit.
                      style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8, marginTop: i === 0 ? 0 : 10, paddingBottom: 6, borderBottom: "1.5px solid #c0d4a8" }}
                    >
                      <span data-testid="copy-group-heading" style={{ flex: "1 1 auto", fontSize: 13, fontWeight: 700, color: "#2d3a1f", textTransform: "uppercase", letterSpacing: "0.04em" }}>
                        {group.heading}
                        <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 600, color: "#7a9460", textTransform: "none", letterSpacing: 0 }}>
                          EHR field
                        </span>
                      </span>
                      <button
                        onClick={() => handleCopyGroup(group)}
                        style={{ ...smallBtn, flex: "0 0 auto", border: "1.5px solid #374528", background: copied === "grp-" + group.heading ? "#374528" : "white", color: copied === "grp-" + group.heading ? "white" : "#374528" }}
                      >
                        {copied === "grp-" + group.heading ? "Copied!" : "Copy " + group.heading}
                      </button>
                    </div>
                  )}
                  <div
                    // Point mode resolves a click on anything inside a section
                    // back to the section itself, so it needs the id and the
                    // heading on the card rather than only in this closure.
                    data-section-key={id}
                    data-section-title={sec.heading}
                    data-revisable={revisable ? "true" : "false"}
                    data-compact={sec.compact === true ? "true" : undefined}
                    className={[fullRow ? "full-row" : "", targeted ? "section-targeted" : "", revisable ? "section-clickable" : ""].filter(Boolean).join(" ") || undefined}
                    onClick={revisable ? (e) => {
                      // Clicking into the textarea to type, or hitting Copy or
                      // expand, is not "I want to revise this section".
                      if (e.target.closest && e.target.closest("textarea, button, input, a")) return;
                      targetSection({ kind: "section", id, heading: sec.heading });
                    } : undefined}
                    style={{ borderRadius: 9, border: "1px solid #ddecd0", background: "#f7fbf3", padding: 16 }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 10, gap: 8 }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: "#374528" }}>
                        {sec.heading}
                        {/* A DISCLOSURE, NOT A REQUEST. The block is already in
                            the plan and already counts; this says whose call it
                            was, so a clinician scanning thirteen cards can see
                            at a glance which ones came from their own
                            specifications and which the tool designed. */}
                        {designFor(S.design, sec) && designFor(S.design, sec).proposed && (
                          <span
                            data-testid={`proposed-${id}`}
                            style={{
                              marginLeft: 7, fontSize: 10, fontWeight: 700, letterSpacing: ".06em",
                              textTransform: "uppercase", padding: "2px 6px", borderRadius: 999,
                              background: "#f6e3bd", color: "#7a5510", verticalAlign: "middle",
                            }}
                          >
                            Designed
                          </span>
                        )}
                      </span>
                      <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                        {/* The width toggle is gone: narratives are always full
                            width now, so it had nothing left to toggle. */}
                        <button
                          onClick={(e) => { e.stopPropagation(); handleCopy("sec-" + id, sectionBody(sec, S.output, S.values)); }}
                          style={smallBtn}
                        >
                          {copied === "sec-" + id ? "Copied!" : "Copy"}
                        </button>
                      </div>
                    </div>

                    {noteView === "raw" ? renderRawSection(sec) : renderSectionContent(sec)}
                    <HintNotes hints={S.output.hints} section={sec} catalog={tool.hintCatalog} />
                    <DesignNote
                      design={S.design}
                      section={sec}
                      onAnotherWay={revisable ? askAnotherWay : null}
                      busy={loading || !!S.proposal}
                    />
                  </div>
                  </React.Fragment>
                );
              })}
            </div>
          </div>
        )}

      </div>
    </div>
    </React.Fragment>
  );
}

class ErrorBoundary extends React.Component {
  constructor(p) { super(p); this.state = { err: null }; }
  static getDerivedStateFromError(err) { return { err }; }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div style={{ maxWidth: 560, margin: "80px auto", padding: 24, textAlign: "center", color: "#374528", fontFamily: "inherit" }}>
        <h1 style={{ fontSize: 20, marginBottom: 8 }}>Something went wrong</h1>
        <p style={{ fontSize: 14, color: "#5a6b4a", marginBottom: 16 }}>Unexpected error.<br />Reload the page.</p>
        <button onClick={() => location.reload()} style={{ padding: "10px 22px", borderRadius: 8, border: "none", background: "#374528", color: "white", fontSize: 14, fontWeight: 600, cursor: "pointer" }}>Reload</button>
      </div>
    );
  }
}

// Drafts are encrypted at rest, so decrypting them is asynchronous - but
// freshSession() reads them synchronously while building initial React state.
// Waiting here is what reconciles the two: by first render the plaintext cache
// is populated, so a reload still restores the clinician's typing.
const mount = () =>
  ReactDOM.createRoot(document.getElementById("root")).render(
    <ErrorBoundary><App /></ErrorBoundary>
  );

if (window.NotesGate && NotesGate.draft && NotesGate.draft.ready) {
  NotesGate.draft.ready.then(mount, mount);
} else {
  mount();
}
