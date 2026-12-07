import { test, expect } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

/* THE PUBLIC FILES CARRY A BASIC PROMPT AND NOTHING MORE (card DEV-111).
 *
 * All five note tools draft from the private prompt store, so the full prompts
 * in the files the browser downloads were only read by two things: the
 * logged-out Generate Prompt button and the parity check in voice-module. The
 * ruling (F-P12, answer A) gives the logged-out button a short basic prompt
 * and moves the parity reference into voice-module, where a leak check now
 * fails if a stored prompt comes back into a public file.
 *
 * These run the served files in a bare vm: no browser, no model. */

const ROOT = join(__dirname, '..');
const TOOLS = ['sup', 'parent', 'assess', 'bt', 'sap'];

function loadTools() {
  const win = {};
  const ctx = vm.createContext({ window: win, console });
  for (const f of ['note-tools-util.js', ...TOOLS.map((t) => `tools/${t}.js`)]) {
    vm.runInContext(readFileSync(join(ROOT, 'notes/bcba', f), 'utf8'), ctx, { filename: f });
  }
  return win.NOTE_TOOLS;
}

// Synthetic notes, enough for each tool's own user prompt to build.
const VALUES = {
  sup: { btPresent: true, clinicalNotes: 'Tacting colors: 8 of 10 correct.', staffNotes: 'Reviewed data sheet.' },
  parent: { sessionNotes: 'Caregiver practiced first-then language.' },
  assess: { summaryNotes: 'Ran a preference assessment.' },
  bt: { fSession: 'Arrived calm.', fLesson: 'Matching at the table.', fAntecedent: 'Visual schedule.', fBehavior: 'No behaviors of concern.' },
  sap: { goal: 'Client will request a break in 4 of 5 opportunities.', sapSpecs: '' },
};

/* Where the tool's own section labels and format lines begin. Everything
 * before this is the guidance, which is what the 800-character ceiling reads. */
const LABELS_START = {
  sup: '\n\nOUTPUT FORMAT\n',
  parent: '\n\nOUTPUT FORMAT\n',
  assess: '\n\nOUTPUT FORMAT\n',
  bt: '\n\nOUTPUT FORMAT\n',
  sap: '\n\nGiven a treatment goal and SAP specifications, return exactly',
};
const MAX_GUIDANCE = 800;

test.describe('the public note files carry a basic prompt only', () => {
  const tools = loadTools();
  const byId = (id) => tools.find((t) => t.id === id);

  for (const id of TOOLS) {
    test(`${id}: no tool file registers buildSystem or triageSystem`, () => {
      const tool = byId(id);
      expect(tool, `${id}.js did not register`).toBeTruthy();
      expect(tool.buildSystem, `${id}.js still registers buildSystem, the full system prompt`).toBeUndefined();
      expect(tool.triageSystem, `${id}.js still registers a triage prompt`).toBeUndefined();
      // Drafting still goes through the store, by the same flag as before.
      expect(tool.serverPrompt).toBe(true);
    });

    test(`${id}: the logged-out prompt's guidance is under ${MAX_GUIDANCE} characters`, () => {
      const prompt = byId(id).buildLabeledPrompt(VALUES[id]);
      const cut = prompt.indexOf(LABELS_START[id]);
      expect(cut, `${id}'s logged-out prompt lost its section labels`).toBeGreaterThan(0);
      const guidance = prompt.slice(0, cut);
      expect(guidance.length, `${id}'s guidance is ${guidance.length} characters`).toBeLessThan(MAX_GUIDANCE);
    });
  }

  test('the note pages load no register-rules.js and no triage-prompt.js', () => {
    for (const page of ['notes/bcba/index.html', 'notes/bt/index.html']) {
      const html = readFileSync(join(ROOT, page), 'utf8');
      expect(html, `${page} still loads register-rules.js`).not.toMatch(/register-rules\.js/);
      expect(html, `${page} still loads triage-prompt.js`).not.toMatch(/triage-prompt\.js/);
    }
    // And the files themselves are gone, so the site serves neither.
    expect(existsSync(join(ROOT, 'notes/bcba/register-rules.js'))).toBe(false);
    expect(existsSync(join(ROOT, 'notes/bcba/triage-prompt.js'))).toBe(false);
  });
});
