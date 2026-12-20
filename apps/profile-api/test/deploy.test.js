// The profile-api deploy script (bin/deploy.mjs) against a fake git, gh and
// wrangler: nothing here reaches Cloudflare or GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploy } from '../bin/deploy.mjs';
import { HEAD_SHA, OTHER_SHA, REPO, fakeGitHub } from '../../../packages/worker-deploy/test/fakes.mjs';

// What wrangler writes to WRANGLER_OUTPUT_FILE_PATH: one JSON object a line,
// taken from its own `deploy --dry-run` (4.104.0 and 4.147.0). A deploy that
// uploaded nothing has version_id null.
const SESSION = '{"type":"wrangler-session","version":1,"wrangler_version":"4.147.0"}\n';
const deployEntry = (versionId) => `${JSON.stringify({ type: 'deploy', version: 1, worker_name: 'bt-profile-api', version_id: versionId, wrangler_environment: '' })}\n`;
const UPLOADED = SESSION + deployEntry('0a1b2c3d-0000-4000-8000-000000000000');

/** written: the text wrangler leaves in its output file, or null for no file. */
function harness({ argv = [], code = 0, env = {}, written = UPLOADED, spawnFail, ...github } = {}) {
  const log = [];
  const lines = [];
  const outputFiles = [];
  const fake = fakeGitHub({ ...github, log });
  const wrangler = async (args, opts) => {
    log.push(`npx ${args.join(' ')}`);
    const file = opts?.env?.WRANGLER_OUTPUT_FILE_PATH;
    outputFiles.push(file);
    if (spawnFail) throw new Error(spawnFail);
    if (file && written !== null) writeFileSync(file, written);
    return { code };
  };
  return { fake, log, outputFiles, output: () => lines.join('\n'), run: () => deploy({ argv, env, git: fake.git, gh: fake.gh, wrangler, write: (t) => lines.push(t) }) };
}
const DEPLOY = 'npx wrangler deploy --config wrangler.toml --env=';

test('a deploy checks first, runs wrangler once, then records deploy/profile-api on the commit', async () => {
  const h = harness();
  assert.equal(await h.run(), 0);
  assert.equal(h.log.filter((c) => c.startsWith('npx')).length, 1);
  const at = h.log.indexOf(DEPLOY);
  assert.equal(h.log[at - 1], 'git rev-parse HEAD', 'HEAD is read again right before the deploy');
  assert.ok(h.log.findIndex((c) => c.startsWith('gh auth status')) < at);
  assert.ok(h.log[at + 1].startsWith(`gh api --method POST repos/${REPO}/statuses/${HEAD_SHA}`));
  assert.ok(h.log[at + 1].includes('context=deploy/profile-api'));
  assert.match(h.output(), /Deploy recorded on GitHub: PASS/);
});

test('any extra argument is refused before any wrangler, git or gh call', async () => {
  for (const argv of [['--env', 'preview'], ['--env=preview'], ['preview'], ['--dry-run']]) {
    const h = harness({ argv });
    assert.equal(await h.run(), 1);
    assert.deepEqual(h.log, [], argv.join(' '));
    assert.match(h.output(), /takes no arguments/);
  }
});

test('a dirty tree, a HEAD off the main tip, a failed gh check or CLOUDFLARE_ENV is refused before wrangler', async () => {
  for (const over of [{ statuses: [' M a.js\n'] }, { heads: [OTHER_SHA] }, { authFail: 'signed out' }, { push: false }, { env: { CLOUDFLARE_ENV: 'preview' } }]) {
    const h = harness(over);
    assert.equal(await h.run(), 1);
    assert.equal(h.log.some((c) => c.startsWith('npx')), false, JSON.stringify(over));
    assert.equal(h.fake.posts().length, 0);
    assert.match(h.output(), /Nothing was deployed/);
  }
});

test('HEAD that moves between the checks and the deploy is refused before wrangler', async () => {
  const h = harness({ heads: [HEAD_SHA, OTHER_SHA] });
  assert.equal(await h.run(), 1);
  assert.equal(h.log.includes(DEPLOY), false);
});

test('a failed deploy records nothing; a failed status write leaves the deploy and exits non-zero', async () => {
  const failed = harness({ code: 3 });
  assert.equal(await failed.run(), 1);
  assert.equal(failed.fake.posts().length, 0);
  assert.match(failed.output(), /wrangler deploy failed \(exit 3\)/);
  const unrecorded = harness({ statusFail: 'HTTP 502' });
  assert.equal(await unrecorded.run(), 1);
  assert.equal(unrecorded.log.filter((c) => c.startsWith('npx')).length, 1);
  assert.match(unrecorded.output(), /Deploy recorded on GitHub: FAIL .*run this again: gh api --method POST/);
});

test('wrangler that exits 0 without uploading, as when its question is answered no, is not recorded', async () => {
  // Another kind of entry can carry a version id too; only a deploy entry counts.
  const otherEntry = `${JSON.stringify({ type: 'version-upload', version: 1, worker_name: 'bt-profile-api', version_id: 'v-2' })}\n`;
  for (const written of [SESSION + deployEntry(null), SESSION + deployEntry(''), SESSION, SESSION + otherEntry]) {
    const h = harness({ written });
    assert.equal(await h.run(), 1, written);
    assert.equal(h.fake.posts().length, 0);
    assert.match(h.output(), /wrangler deployed nothing, so nothing was recorded/);
  }
});

test('exit 0 with no output file, or one that cannot be read, is not recorded and says the deploy may be live', async () => {
  for (const written of [null, '', 'not json\n', SESSION + '{"type":"deploy","version_id":"cut off']) {
    const h = harness({ written });
    assert.equal(await h.run(), 1, String(written));
    assert.equal(h.fake.posts().length, 0);
    assert.match(h.output(), /nothing was recorded/);
    assert.match(h.output(), /may be live/);
    assert.ok(h.output().includes('npx wrangler deployments list --config wrangler.toml --env='), h.output());
    assert.doesNotMatch(h.output(), /deployed nothing/);
  }
});

test('the output file sits in a new temp folder that is gone after every outcome', async () => {
  const runs = [harness(), harness({ written: null }), harness({ written: 'not json' }), harness({ code: 3 }), harness({ statusFail: 'HTTP 502' })];
  for (const h of runs) await h.run();
  const crashed = harness({ spawnFail: 'npx is missing' });
  await assert.rejects(crashed.run(), /npx is missing/);
  const files = [...runs, crashed].flatMap((h) => h.outputFiles);
  assert.equal(files.length, 6);
  for (const file of files) {
    assert.ok(file?.startsWith(tmpdir()), String(file));
    assert.equal(existsSync(path.dirname(file)), false, 'the folder is removed');
  }
  assert.equal(new Set(files).size, 6);
});

// The script itself, as npm runs it. PATH holds only these stand-ins, so no
// real git, gh or npx can start, whatever the script does.
const STANDINS = {
  git: `case "$*" in "rev-parse "*) echo ${HEAD_SHA};; "remote "*) echo https://github.com/${REPO}.git;; esac`,
  gh: `case "$*" in "api -i "*) printf 'HTTP/2.0 200 OK\\nX-Oauth-Scopes: repo\\n\\n{"permissions":{"push":true}}';; esac`,
  npx: `printf '%s' '${deployEntry('v-1').trim()}' > "$WRANGLER_OUTPUT_FILE_PATH"`,
};
function runScript(env) {
  const bin = mkdtempSync(path.join(tmpdir(), 'deploy-standins-'));
  const logFile = path.join(bin, 'calls.log');
  try {
    for (const [name, body] of Object.entries(STANDINS)) writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "$CALLS"\n${body}\n`, { mode: 0o755 });
    const script = fileURLToPath(new URL('../bin/deploy.mjs', import.meta.url));
    const res = spawnSync(process.execPath, [script], { env: { PATH: bin, CALLS: logFile, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ...res, calls: existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n') : [] };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test('the script run as a program hands the shell to the checks: CLOUDFLARE_ENV stops it before any command', () => {
  const res = runScript({ CLOUDFLARE_ENV: 'preview' });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stdout, /REFUSED\. CLOUDFLARE_ENV is set/);
  assert.deepEqual(res.calls, []);
});

test('the script run as a program gives wrangler the output file, and records what it says was uploaded', () => {
  const res = runScript({});
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  assert.match(res.stdout, /Deploy recorded on GitHub: PASS/);
  const at = res.calls.indexOf(DEPLOY);
  assert.ok(at > 0, res.calls.join('\n'));
  assert.ok(res.calls[at + 1].startsWith(`gh api --method POST repos/${REPO}/statuses/${HEAD_SHA}`));
});

test('a WRANGLER_OUTPUT_FILE_PATH already in the shell does not replace the script\'s own file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'deploy-stale-'));
  const stale = path.join(dir, 'stale.json');
  try {
    writeFileSync(stale, SESSION);
    const res = runScript({ WRANGLER_OUTPUT_FILE_PATH: stale });
    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /Deploy recorded on GitHub: PASS/);
    assert.equal(readFileSync(stale, 'utf8'), SESSION, 'the shell\'s file is left alone');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('npm run deploy runs the script, so no deploy skips the record', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts.deploy, 'node bin/deploy.mjs');
});

// With no --env=, wrangler follows a CLOUDFLARE_ENV in a .env file to
// bt-profile-api-preview.
test('every wrangler command that touches production names the top-level environment: the script\'s own, the one it prints, db:remote and the README', async () => {
  const deployed = harness();
  const unread = harness({ written: null });
  for (const h of [deployed, unread]) await h.run();
  const run = [...deployed.log, ...unread.log].filter((c) => c.startsWith('npx '));
  const printed = unread.output().match(/npx wrangler .*?(?= shows)/g) ?? [];
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').split('\n').filter((l) => /^npx wrangler (secret put|d1 execute .*--remote)/.test(l));
  assert.deepEqual([run.length, printed.length, readme.length], [2, 1, 3]);
  for (const command of [...run, ...printed, pkg.scripts['db:remote'], ...readme]) {
    assert.deepEqual(command.match(/(?<=\s)(-e|--env)(?=[=\s]|$)\S*/g), ['--env='], command);
  }
});
