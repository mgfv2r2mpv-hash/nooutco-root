# NoMe User Guide

NoMe turns your own session notes into a draft clinical note and suggested EHR checkboxes. You type what happened, NoMe drafts, you review and fix, then you copy each part into your EHR.

This guide describes what the tool does today, taken from the code as of main commit `ec4cb603` (26 Oct 2026). Where the tool behaves in a way that is easy to trip over, this guide says so in the section where it matters, and again in "Read this first".

## Read this first

1. **Never type a client's name or any identifier.** Use roles: Client, Parent, BT, BCBA, SLP, OT, PT, Teacher. NoMe removes names and identifiers before sending, but the removal is a safety net and not a permission. You cannot preview what it removed before it sends.
2. **Your typed notes are saved on this device, and the generated note is not.** Every keystroke in the input boxes is saved (encrypted) in this browser, whether or not you are logged in, and comes back after a reload. It expires 12 hours after the last time the page saved it, and opening the page counts as a save. The list of names NoMe removed is saved with it, so the yellow "Removed before sending." box comes back after a reload with the names in it. The generated note, your edits to it, and your conversation with NoMe are not saved. If you reload or close the tab after Generate, the draft is gone and Generate starts a new one from your input. In a private window, or a browser that blocks the needed storage, nothing is saved at all and you are not told.
3. **The big button changes to "Regenerate" as soon as the first round of questions or the first draft arrives, and it throws everything away.** There is no warning and no undo. It also drops answers you have half typed. To change a draft, use the Ask NoMe panel (see "Revising a draft"). Use Regenerate only to start over.
4. **"Log out" wipes your saved drafts, with no confirmation, but it does not clear the screen.** The typed notes, the generated note and the names list stay visible until the page is reloaded, and your next keystroke saves them again. On a shared computer, log out and then **reload the page**. The button sits at the right end of the same row as Clear.
5. **Check every tick box and every sentence against the session.** NoMe says so on the page: "Checkbox suggestions are inferred from the intake; verify before checking the form."
6. **Some controls you may hear about are not part of the normal screen.** Anything that appears only when `?aid=1` is added to the address is unfinished and is not described here.

## Where the tools are

| Page | Address | Tools |
|---|---|---|
| BCBA tools | `/notes/bcba/` | Four tabs: Supervision, SAP, Assessment, Parent Training |
| BT tool | `/notes/bt/` | One tool: BT Direct Service Note (no tabs) |

Each BCBA tool has its own address: `/notes/sup/`, `/notes/sap/`, `/notes/assess/` and `/notes/parent/`. Clicking a tab changes the address to match, so a bookmark made on a tab returns to that tab. `/notes/bcba/` opens Supervision and is rewritten to `/notes/sup/`.

Switching tabs keeps what you typed in each tool. It clears the "copied" memory of the tab you leave. While one tool is generating, the other tabs' Generate buttons also read "Generating…" and are disabled until it finishes.

## Signing in

1. Press **Log in** (the same button later becomes Generate Note). A box titled "Log in" opens. It says "Password enables Generate Note. Generate Prompt works without login."
2. Type the password you were given and complete the human check (Cloudflare Turnstile). The Log in button stays disabled until the check passes.
3. Press **Log in**. A wrong password shows "Incorrect password." and you solve the check again.

Your login lasts 30 days and covers the tools your password includes. If you are logged in but your password does not include a tool, the main button reads **No access for this tool** and is disabled.

If the check never loads you see "Verification check did not load. Reload the page. If it repeats, report it from the assistant." (NoMe gives up waiting after about five seconds, so a slow connection can hit this; reload.) If you see "Session expired - please log in again.", log in again. If you are then told "Incorrect password.", your password may have been switched off rather than mistyped, so ask your administrator.

**Without logging in** you can still press **Generate Prompt**. It builds a prompt you paste into any AI chat yourself. Names and identifiers are replaced with tokens first. Whatever that AI writes back keeps tokens such as `[DATE_1]`, `[PHONE_1]` or `[[T101]]`, and nothing shows you what they stood for, so keep your own notes. Anything you paste into another service is outside NoMe's control.

## The shared flow (every tool)

1. Fill in the input boxes. Fields marked with a red `*` are required.
2. Press **Generate Note** (**Generate SAP** on the SAP tab).
3. NoMe may first ask a few questions about gaps in your notes. Answer them or skip (see "Questions before the draft").
4. The draft appears as cards, one per EHR field. The Ask NoMe panel opens on the right/bottom.
5. Review. Edit text boxes directly, or ask NoMe for a change.
6. Copy each card into the matching EHR field, and tick the boxes in the EHR yourself.

A draft can take longer than you expect. Behind one press of Generate NoMe may make several requests: a question check (up to three rounds), the draft, an automatic rewrite of a draft that reads flat or hollow, a corrections pass, and a second "expert" reading that runs alongside. You are not told which one is running. The button just reads "Generating…". The Ask NoMe panel opens as soon as you press Generate, before the draft arrives.

### The buttons under the input boxes

| Button | When you see it | What it does |
|---|---|---|
| Generate Note / Generate SAP | Logged in | Starts the draft. After the first draft it reads **Regenerate** (orange) and starts a brand-new note from your input boxes. |
| Log in | Logged out | Opens the login box. |
| Generate Prompt | Logged out only | Builds a prompt to paste into any AI. Shown in a "Generated Prompt" card with a Copy button. |
| Clear | Once anything is typed or generated | Asks "Clear inputs and generated note? This cannot be undone." If you confirm, it wipes the input, the note, the saved draft and your copy marks. |
| Log out | Logged in | Logs you out and erases saved drafts. No confirmation. |
| Find and replace | Above the input boxes | Searches and replaces text in the input boxes only, not in the generated note. Shortcut: Cmd+Option+F (Mac) or Ctrl+Alt+F. |

### What happens to names and identifiers

Before anything is sent, NoMe replaces names with role words such as `[CLIENT]`, `[CAREGIVER]`, `[BT]`, `[BCBA]` (a second person of the same role becomes `[CLIENT-2]`). It also replaces dates, phone numbers, addresses, emails, ID numbers and ZIP codes with tokens, and puts them back in the draft it shows you.

- You cannot turn this off, and you do not get a chance to review it before sending.
- After you generate, a yellow box titled **Removed before sending.** lists the **names** that were replaced, each as `name → token`, with the line "Substitute back in the EHR." Dates, phone numbers and other identifiers are replaced too, but they are **not listed** in this box.
- If NoMe replaced a word that is not a name, press **not a name** next to it. The chip changes to "✓ kept next time". This does not change the draft already written. The word is kept on this device with no expiry, in the clear, and Log out does not remove it. It is also sent to an administrator, and takes effect for other people only after approval. There is no list of these words and no undo, so press it only for words that really are not names.
- Unusual clinical terms and abbreviations are sometimes mistaken for names. Use **not a name** for those.
- A yellow highlight may appear on typed words the tool suspects are names. It updates after a space or punctuation, or when you click out of the box, so a word you just typed may not be marked yet. Clicking a highlighted word does nothing. A highlight is not a promise the word will be listed later, and an unhighlighted word may still be removed.
- **Not every name is listed.** A name next to a role cue (for example "mom Sarah") becomes a role token and shows in the yellow box. An unusual name with no cue is sent as an opaque token and then **put back as the real name in your draft, unlisted**. Treat the yellow box as incomplete and read the draft for names.
- Dates, phone numbers, addresses, IDs and ZIP codes are caught only in common formats (a ZIP needs a state before it, an address needs a street word such as St or Ave, an ID needs a cue such as MRN, a date needs month, day and year). School, clinic and city names, and ages, are not caught.

### Words for tokens

If the note contains role tokens such as `[CLIENT]`, a **Words for tokens** table appears at the top of the note card, above the sections. The grey text inside each empty box is the original word NoMe replaced, so you can see which name each token stands for. Type the real word for a token and the note and your copies show that word. A token left blank stays `[CLIENT]` in the note, and Copy gives it without brackets: `CLIENT`, and `[CAREGIVER-2]` becomes `CAREGIVER2`, so a double-click selects the whole token in the EHR. The footnote reads: "Shown in the note and in copies. Sent to NoMe as tokens. A blank field keeps the token. Copy drops its brackets. Cleared on each new note."

These words are kept in memory only. A new Generate, a Clear, or a reload empties them. What lands on your clipboard when you Copy is the note with these real words put back, so check what you copy before you paste it anywhere.

### Questions before the draft

If your notes look thin, NoMe asks up to 5 questions (fewer when the notes are fuller) before it drafts. If your notes are complete it drafts straight away. It will ask for up to 3 rounds. If the question step fails, NoMe drafts without questions and does not tell you.

Questions you leave blank are recorded as "(not refined)" and sent that way. For each question you can:

- tick one of up to two suggested answers (nothing is ticked for you), or
- choose "Or answer it in your own words" and type, or
- type once in the box at the bottom of the panel, which answers every question that has no other answer.

**Send** does different things depending on what is on screen:

- Questions showing, nothing typed: Send finishes the round using whatever is standing and drafts the note. **Exception:** when your notes are thin and this is the first round, an empty Send does nothing until you pick a suggestion or type something.
- Questions showing, something typed: Send submits your answers and may bring another round.
- A note exists: Send sends your text as a revision request.
- No note and no questions: "Generate the note before revising."

**Send lock and hold.** Two different messages replace the Send button on a thin first round. "Send opens after one question above is picked or answered." means you must pick a suggestion or type something before Send works. "Send locked · Ns" counts down 30 seconds when a question has suggestions and you have typed a little, and it unlocks early if you type 25 characters of answer or pick a suggestion. The lock message does not say so. Enter in the box does nothing while either message shows. Your typed text is cleared when you press Send, even if the send then fails.

### The Ask NoMe panel

A pill at the bottom right reads **Ask**, with a coloured mark: a green ✓ "Note looks complete", amber ! "Note is usable but thin", red ! "Note is missing something important", or 💬 when there is no note yet. That mark is an automatic grade, not a clinical review. The panel opens by itself when you generate and when you click a section's background. Selecting a phrase shows a small green **Say what is wrong** chip, and the panel opens when you click it. Close the panel with the **×** or by clicking outside it (Escape does not close it).

- Composer: type in the box, press **Enter** to send, **Shift+Enter** for a new line. Placeholder text changes: "Answer" when questions are open, "Change to make" when a section is selected, otherwise "Change or added detail".
- Microphone: if your browser supports speech recognition and you are logged in, a mic button appears next to the box. Tap to start and stop, or hold to talk. The audio goes through your browser's speech service, and what you say lands in the panel box. **Say roles, not names.** The mic is only in this panel. The input boxes have none.
- **What would you do here?** Available once a draft exists. Gives you advice in the panel and does not change the note. If a section is selected, the advice is about that section.
- **⚠ Report a problem** opens a form (see "Reporting a problem").
- **Point mode** (the ◎ button): turn it on, then click a section of the note to aim your request at it. **While it is on, every other click on the page (Generate, Copy, Clear) does nothing**, so if the page seems frozen, press Escape.
- A small floating **revision timer** (not inside the panel) counts down from 5:00. Click it for the note: "Revisions are fastest within 5 minutes of the last generation. Each revision resets the timer." At 0:00 nothing is blocked; the next revision is just slower.
- Before a draft exists, **What would you do here?** is greyed ("Available after a draft exists."). It is hidden while questions are open.

## Revising a draft

There are three ways to change a draft. Pick by what you want.

**1. Edit the text yourself.** Narrative cards are text boxes. Click in and type. Tick lists and pick-one cards cannot be edited here; tick the real boxes in your EHR. Edits are kept in the page but not saved to disk.

**2. Ask NoMe for a change.** Click a card (or select a phrase inside it; a green **Say what is wrong** chip appears), type what you want in the panel, and press Send.

- The proposed change shows right in the note: green is added, striped is reworded, a numbered mark is removed. Click or hover a reworded or removed mark to see the original (added text has no original). **Tick lists and tables show the new state with no highlighting**, so compare them yourself.
- Clicking inside a text box edits it and does not aim the request. Click the card's background to aim it.
- Press **Accept** (or **Accept all N**) to keep the change, or **Discard** to drop it. These act on the whole proposal, not on one section.
- While a proposal is waiting, clicking a section does nothing until you Accept or Discard. **Typing a new request in the panel and pressing Send is not blocked, and it silently replaces the waiting proposal**, so Accept or Discard first.
- Discard only hides the proposal. NoMe still remembers its own reply in the conversation, so a later request can bring the same change back.
- **Accept on a section that still shows marks is unreliable.** The screen can keep showing the old marked text while Copy gives the accepted text, and the next click on a mark can overwrite the accepted change. Press **Edit by hand** on that section before you Accept, then check the text.
- If a request also belongs in another section the panel says "This also belongs in <section>." with **Put it there** and **Leave that section**.
- On the Supervision, SAP, Assessment and Parent tools, edits you typed into a section you did not aim at are not sent to NoMe, so a later request can propose putting the old wording back.
- NoMe may say "No change made. The note already reflects it, or the detail is not in the intake." or "Change belongs to a different section."

**3. Marks from the automatic corrections pass.** After a draft, NoMe may have edited some wording and marked each edit in the text.

- The status line reads "Drafted with N changes, marked in the note." and "Click a check mark to undo or reword a change." **There is no check mark.** Click a coloured phrase instead. A small box opens with the reason and three buttons: **Remove**, **Reword**, **Ask for a change**.
- Green is added, red is removed, blue is moved. Removed sentences leave a numbered watermark in the text; under the section a **Deletions** list shows each removed sentence with icons for Restore to note, Tell NoMe about this deletion, and Dismiss (keep it deleted).
- **Ask for a change** only queues your request ("Queued"). Nothing is sent until you press **Send N change(s) to NoMe** in the panel. **Sending replaces the marks and Deletions lists for the whole note**, not only the sections you asked about, so finish Remove, Reword and Restore choices first.
- A Deletions row also offers **Tell NoMe about this deletion**, with chips "Restore part of it", "Restore it differently" and "Clarify so it is not deleted". Dismissed rows collect in an "N dismissed" strip with **Reopen**.
- **Edit by hand** (under a marked section) turns the section back into a plain text box. It hides the marks for that section and the undo and restore controls go with them, **including the Deletions list, which cannot be brought back**. The changes stay applied.

### Preview and Raw text

The note card has a **Preview / Raw text** toggle (your choice is remembered per tool). For a single card, Raw text shows what its Copy button would put on the clipboard, except that Copy drops the brackets of a role token (Copy All and the SAP group buttons add headings or labels). Editing a narrative in Raw text clears that section's marks and Deletions list for good. Only narrative cards can be edited in Raw text; edit tables and tick-box cards in Preview.

### Other revision details

- **Other sections may change.** When a request reaches other sections, the thread says "Also changed “X”: …" and "Discard reverts all changes." Some consistency edits (SAP) are applied without asking: "Also updated “X” for consistency".
- **A question for the BCBA.** If you tell NoMe you are unsure about a clinical point, it may offer to add a question for your supervisor. The offer ("Is that a question for the BCBA?", **Add it to the note** or **Dismiss**) can appear on any tool, but **Add it to the note** only works on the BT tool. On the others it does nothing and the offer goes away.
- **Hints.** Small rows under a card flag possible problems. A red ⚠ means possible grounds for claim rejection, a yellow 💡 means a possible missing detail, and a grey ✎ is about wording. Three are shown per card; the rest open under "N more notes". Many hints are just titled "Clarify" with a detail after it.
- **Expert review of intake** (above the note). A second reading of your intake that suggests rewordings. The reading itself changes nothing, but if it lists "Questions from the expert" and you answer them, the answers do change the note. A single green ✓ with "Expert: nothing to change" means it ran and found nothing. If it fails you may see nothing, or "Expert review failed. The note is unchanged."
- **The word "stub".** If the panel recognises feedback about the tool itself, it offers to file the text as a ticket instead of applying it. This is for administrators. As of 3 Dec 2026 the offer still appears, but filing is switched off: the text is kept in the panel and is sent nowhere, so nothing is filed.

## Copying into the EHR

- Every card has a **Copy** button. It copies the card's body only, without the heading.
- **Copy All** copies every card with its heading (on SAP, the four group blocks with their labels). **It is not shown on the BT tool** (BT cards copy one at a time, 15 cards), but it is on Supervision, Assessment and Parent Training.
- On the **SAP** tab the EHR has four boxes, so a bar appears above the first card of each group: **Copy Treatment Goal (Refined)**, **Copy Exercise**, **Copy Generalization**, **Copy Error Correction**. Each puts the group's cards together with labels like "Purpose:" and "Teaching Strategy:".
- In the Supervision goals table every cell has its own **Copy** button.
- A copied tick list reads "A, B, C", or "None selected".
- Copy puts the real words from "Words for tokens" in place of role tokens, and drops the brackets of a token left blank: `[CLIENT]` copies as `CLIENT`.
- **Copy shows "Copied!" even if the browser refused the clipboard.** Paste once into the EHR to be sure.

---

## BT Direct Service Note (`/notes/bt/`)

Page title "BT Direct Service Note Tool". Subtitle: "Session notes in free text. Output: a narrative per form section and suggested EHR checkboxes."

### The form

| Box | Required | Minimum words |
|---|---|---|
| **Place of Service**: Home, Clinic/Center, School, Community, Other (starts on Home) | no | none |
| **Provided via Telehealth?**: No, Yes (starts on No) | no | none |
| **Session Start & Context** | **not marked, but required by the word minimum** | 8 |
| **Skill Acquisition / Lesson Progress** `*` | yes | 26 |
| **Antecedent Strategies** `*` | yes | 13 |
| **Behavior & Staff Response** `*` | yes | 18 |
| **Follow-Up & Concerns** | no | none |

Each larger box has a hint line under its label, an **i** icon that repeats the grey example text inside the empty box, and an **Examples ▾** button (it becomes "Hide examples ▴") that opens a list of plain-language terms for that box (for example technique and strategy names). The grey example text vanishes when you start typing; hover the **i** to read it again.

### The word minimum

BT will not draft until your notes have 65 words, split across the four main boxes as shown above. This is enforced, not a suggestion.

- Under each box: `N / MIN words`, then "M more to go", "enough to write from" or "plenty to write from".
- A bar at the foot of the form shows `M more words to go` or "Ready to generate", with `filled / 65 words`. It counts each box only up to its own minimum, so extra words in one box do not make up for a short box.
- The box outline moves from red to orange, yellow and green (gold when well past the minimum). It shows once a box has focus or words in it, or after you press Generate while short.
- A repeated word right after itself counts once ("ok ok ok" is one word). Bullets alone do not count.
- If you press **Generate Note** while short, the button looks greyed but still takes the click. It shows "A little more from you first, so the note comes from your words:" with one line per short box, for example "- Behavior & Staff Response: 9 more words", and moves the cursor to the box furthest short.
- **Session Start & Context has no red `*` but still needs 8 words.**
- If a session truly had nothing to report in a box, you still need the words. Write what happened plainly (for example, what strategies you used and that no behaviors occurred).
- The minimum applies on the BT page only. When you are logged out the main button just says **Log in**, so you only meet the minimum after logging in. **Generate Prompt** applies it even when logged out.

### Strategy in the wrong box

Before drafting, a free check may say: “<strategy> is under “<box>”, and it reads as a <antecedent|consequence> strategy. Move it to “<other box>”, or say how it ran here.” You fix this by editing your input yourself, or by answering the question. There is no move button.

### The draft

Fifteen cards, in EHR order: Individuals Present; Clinical Status Of Client Upon Arrival; Further Detail On Clinical Status; Purpose of Session; Place of Service / Telehealth / Service Paused; ABA Teaching Techniques Used; Narrative of Lesson Progress; Antecedent Strategies Utilized; Describe Antecedent Modifications Implemented in Session and Impact; Consequence Strategies Utilized; Effectiveness of Consequence Strategies; Narrative of Behavior Support Plan Goals Progress; Client Progress; Action Items for BCBA; Summary of Concerns/Questions/Involvement.

- Tick lists show every option with the suggested ones ticked. A pick-one card shows only the suggested answer: "Suggested from the intake. Verify against the session before selecting on the form." If nothing was suggested: "Nothing suggested - choose from your EHR form."
- The notes use "BT" or "staff" and "the client". They avoid the word "technician".
- If your Follow-Up box is blank, or says something like "none" or "No new concerns this session", the follow-up card gets one of 12 fixed sentences.
- If the model leaves **Effectiveness of Consequence Strategies** blank, the tool sets the middle option and adds the hint "Notes did not say; set to the middle option. Check it." Check it.
- Local checks add hints only. Examples: a ticked "Contact family, new behavior" with no new behavior in your notes; a prompt level (such as "full physical") in the note that you never wrote; a caregiver-coaching mention missing from the note.

### BT-only behaviours

- The "arrival" buttons ("Status/Bx at Arrival") do not appear on the normal page.
- The one-click "Observed/Observable behavior" answer chips for behavior-function questions appear in the Ask NoMe panel on BT.
- A BCBA-question offer ("Is that a question for the BCBA?") with **Add it to the note** and **Dismiss** can appear when you tell NoMe you are unsure. It really works on BT, where it goes into the follow-up card and ticks "Contact staff" in Action Items. On the four BCBA tools the offer can show but **Add it to the note** does nothing. On BT, the question can be added after a "nothing to report" sentence that contradicts it, so read the follow-up card.
- Place of Service, Telehealth and Service Paused are written into the "Place of Service / Telehealth / Service Paused" card even if you did not touch them. The two toggles start on Home and No; Service Paused is chosen by the model and defaults to No.

---

## Supervision (`/notes/bcba/`, tab **Supervision**)

Title "Supervision Note Tool".

| Box | Required |
|---|---|
| **BT / RBT Present?** Yes / No, Behavior Analyst only | **Yes. No default and no `*`.** Generate refuses with "BT / RBT Present is required." if you have not picked. |
| **Session Notes / Clinical Observations** `*` | yes |
| **Staff Feedback, Training & Fidelity** | no |

There is no word minimum.

Cards: Goals Analyzed (table with columns Goal, Progress, Next Steps), Session Checks Completed, Overall Client Progress, Summary of Progress and Findings, Summary of Protocol Modifications Made/Needed, Description of Behavior and Support, Feedback Notes, BCBA Reviewed All Session Notes for Last Week, Follow-Up Items.

### Goals Analyzed and the goal chips

After the draft, a strip of chips appears above the Goals table, one per goal NoMe found in your notes. It reads "N of 6".

- Tick or untick a chip. About 1.2 seconds after your last tick, NoMe adds or removes that row. There is no Apply button.
- Six goals at most. A seventh tick unticks another: the leftmost preselected chip, otherwise the oldest one you ticked. The thread says "Six goals at most, skills and behavior reduction together. Unchecked: …". The table drops that row.
- An unticked goal comes back instantly if you re-tick it while your notes have not changed. If you edit your notes first, the old row is gone and a new one is written.
- The eye on a chip shows the line of your notes it came from.
- A row whose goal name does not appear in your notes is flagged "⚠ This goal name is not in your notes. Correct it above, or confirm it if it is right." with a **Confirm** button. This also fires when the draft rewords a name, so confirm if the goal is right.
- Rows can be dragged by the ⋮⋮ handle, or with the keyboard (focus the handle, Space to pick up, arrows to move, Space to drop, Escape to cancel). Dragging teaches NoMe a **category order** (reduction, communication, play, other) that is saved in this browser and applied to every later draft. A **Reset order** button appears under the table when a custom order is saved.
- The chips are a guess from your notes. They can miss a goal or offer a non-goal (for example a staff check). Always check the table against your notes.
- Goals come only from your notes at the time of the first draft. The chips do not steer the first draft; they act after it.

### Supervision-specific notes

- NoMe is told to keep Overall Client Progress at "moderate" when you write a stall or a new behavior. The code does not enforce this; it only adds a hint ("Progress picked substantial, but the notes mention “…”; check it.") when the draft picked it anyway. You do not pick this card; check it yourself.
- When the BT toggle is **No**, the Feedback section starts "No technician was present; the BCBA performed…".
- "Repeats <section>" hints appear when a sentence says nearly the same thing as an earlier section.

---

## SAP (`/notes/bcba/`, tab **SAP**)

Title "SAP Goals & Planning Tool". Button **Generate SAP**. Output heading "Generated SAP Draft".

| Box | Required |
|---|---|
| **Treatment Goal** `*` (hover **i** for SMART) | yes |
| **SAP Specifications** | no |

Put in **SAP Specifications** whatever you want used as given. Anything you leave out, NoMe designs and marks.

Before drafting, NoMe asks questions about the learner (repertoire, what competes, what was tried, reinforcers, where the skill must work). It does not ask for plan mechanics or identifiers.

### The draft

Thirteen cards: Treatment Goal (Refined); Purpose; Teaching Strategy; Lesson Set Up; SD (Demand / Discriminative Stimulus); Correct Response; Incorrect Response; Mastery Criteria; Prompt Hierarchy; Generalization Criteria; Maintenance Criteria; Error Correction - Initial Teaching; Error Correction - Maintenance.

- A **Designed** tag marks a block where NoMe made the choice. Cards with a design note also show "Chose: …", "Change it if: …" and an **Another way** button (some of these have no Designed tag), which asks for a clinically different design. **There is no one-click remove**, although the panel intro says "Tool-designed blocks are marked; one click changes each." Edit the card or ask for a change.
- **Conflicts in the plan** (yellow cards) appear when the draft contradicts itself. Each offers 2 to 4 buttons, one per way to read it. Clicking one makes NoMe propose a rewrite that says it everywhere. **The card disappears at once**, before you Accept or Discard, so if you discard the proposal the conflict is still in the plan with no card.
- NoMe is told to use these defaults: mastery of 80% accuracy over a minimum of 5 trials across 3 consecutive sessions, maintenance probes of 3 trials, and most-to-least prompting (least-to-most where your input shows the learner already does part of the skill). Check them against your plan.
- If NoMe leaves out the re-entry rule, the tool writes "After 2 consecutive maintenance probes below Maintenance Criteria, contact BCBA so a skill can re-enter teaching." at the end of Error Correction - Maintenance as a line starting "Note: ". It is not marked as tool-written. Read it.
- The refined goal is not meant to add a deadline, person, setting or number you did not give. If it does, a hint says so ("Refined goal adds what your goal does not say: …"), even though the SMART tooltip lists "Time-bound".
- Both boxes show a character counter.
- On a revision, SAP changes only the blocks you named plus blocks that became inconsistent; unnamed blocks stay exactly as they were.
- Hints on the SAP tab include: wrong prompt direction ("Your notes say most-to-least for “help”; the draft uses least-to-most."), reinforcement after step 1 of a 2-step instruction, numbers that disagree ("2 of 3 is 66.7%, but the same sentence says 80%."), and a hierarchy that lists a different number of levels than the text says.

---

## Assessment (`/notes/bcba/`, tab **Assessment**)

Title "Assessment Note Tool". One required box: **Summary Notes of Activities** `*`. Put both what you did (instruments, interviews, observations) and what you found (scores in the instrument's own units, strengths and deficits). The box label mentions only activities but the hint asks for findings too. The grey example is one run-on line, not a list.

Cards: **Activities Performed** (6 checkboxes), **Assessment Reporting Tasks** (5 checkboxes), **Brief Summary of Activities Completed** (what was done, no findings, up to 8 sentences), **Results of Assessment** (findings, up to 10 sentences). The two narratives are kept separate.

Rules you will notice:

- **Review results with parent** is unticked unless your notes contain a word like parent, caregiver, guardian, mom, dad, mother, father, grandparent, family. Words such as "mommy", "mama", "daddy", "mum" or "foster" are not recognised, and a name replaced by a token does not count. The hint reads "Unticked Review results with parent: the notes name no parent or caregiver."
- If an instrument is named with no score or level, the hint reads "An instrument is named with no score, level or result given for it."
- Counts in the note are checked against your notes ("Counts add to 9 (5 + 2 + 2), but the notes give 7 episodes; check for an added group.").
- Something you wrote as planned ("will add a parent") stays planned in the note; a hint appears if the note says it was done.

---

## Parent Training (`/notes/bcba/`, tab **Parent Training**)

Title "Parent Note Tool". One required box: **Session Notes** `*`.

Cards: **Individuals Present**; **Caregiver Received the Following Support**; **Caregiver Response to Training** (pick one of 3); **Progress Status** (pick one of 3); **Summary of Goal Progress & Modifications**; **Behavior Analyst Follow Up**.

The tool makes some tick choices on its own, mostly without telling you:

- **Technician is added** to Individuals Present unless your notes say the BT was absent. No hint appears.
- A blank **Caregiver Response** becomes the middle option, with a hint to check it.
- "No barriers" (the third option) is changed to the middle option when your notes show a missed caregiver step or a client goal with no trials correct. A hint says so.
- **Progress Status** can be changed to "Moderate progress towards goals". This needs a client goal with no trial correct, and then either the draft said Substantial, or every caregiver goal ran at 85% or higher. A hint says so. Progress Status has no default and can stay blank.
- Numbers like “3/12” on a parent-goal line can be read as counts, so a date can wrongly lower the caregiver response. A hint quotes the count it used.
- A Follow Up line that is a question ("Clarify…", "Specify…", "Confirm/Verify/Check whether…", or ends in "?") is removed from Follow Up and shown only as a hint, cut to its first ten words. If every line is a question, Follow Up ends up empty.

Check each of these against the session before you use the note.

---

## Reporting a problem

Open the Ask NoMe panel and press **⚠ Report a problem** (it is the only control in the panel when you are signed out). A form titled "Report an error" asks "What happened?" with ten categories, an optional box "Anything to add? (optional)" (2000 characters, "Do not paste the note."), and an optional email for follow-up. **Write a description of at least 10 characters.** The category you pick is not sent to the administrator at all, so say the category in your own words. A report with a shorter description fails with only "Couldn't send. Please try again." and never says why. The same text on the same tool within 24 hours returns "Already reported.", even from another person, so add a detail that makes yours different. Your text is run through the name remover before it is sent; your email is not.

Messages you may meet: "Report sent.", "Already reported.", "Couldn't send. Please try again.", "Network error. Please try again."

Separately, when a draft or revision errors, NoMe files a short diagnostic to the administrator on its own while you are logged in, with no prompt.

## Messages and what to do

| You see | What it means | What to do |
|---|---|---|
| Request failed. Please retry. If it repeats, contact the administrator. | The generic failure. It covers an outage, a busy service, a note that was cut off for length, a bad access setting and more. | Retry once. If it repeats, report it with a description. For Supervision and SAP, a long input is a likely cause. |
| Note generation timed out. Please retry. | The page waited 90 seconds. | Retry. |
| Session expired - please log in again. | Your login ended or your access was removed. | Log in again. If you are refused, ask your administrator. |
| Prompt service unavailable. Note not drafted; nothing sent to the model. | The server could not fetch its instructions. Only administrators see this wording. | You see the generic "Request failed." line instead. Retry later; report if it repeats. |
| Server unreachable. Check the connection and retry. | The page could not reach NoMe. | Check the connection, then retry. |
| Request failed. Request failed. Please retry... | A failed revision, with the opening phrase printed twice. | Read it as one failure. Retry once. |
| Request failed. Queue kept; send again. | Your queued changes did not send. They are still queued. | Press Send again. |
| Conversation too long - start a fresh note. | A revision conversation reached its limit. | Copy what you need, press Clear and generate again. You will probably see only the generic message instead of this one. |
| Verification check did not load. | Cloudflare check blocked or offline. | Reload the page. |
| Send locked · Ns | First-round lock. | Wait, pick a suggestion, or type about 25 characters. |

## Things the tool does that you are not told about

- Your draft is auto-saved on this device as you type (up to 12 hours, erased on log out). If your browser blocks the storage (some private windows), nothing is saved and you are not told.
- NoMe may rewrite a draft before you see it: sentences that say only that something was absent are cut, and phrases like "without exhibiting X" can be rewritten as "No X occurred." You get counts of marked changes, but not a list of cut or recast sentences.
- NoMe measures how much you change a draft when you copy it, and learns style from it. It records counts and categories only (no note text), but they are filed under your login, so they are not anonymous. Learned style is not shown anywhere.
- Regenerate throws away the note and your edits with no warning, and if the new draft then fails the old one does not come back.
- Your choice of Preview or Raw text is remembered in this browser.
- The "expert review" and the corrections marks need a login that includes the tool. When they fail they fail quietly.

## Not covered here

Admin pages (passwords, review queues, knowledge store), the author aid (`?aid=1`), the voice-capture export, and the schema/expert/corrections switches are for maintainers and are not part of the clinician workflow.
