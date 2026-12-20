// The profile-api deploy script (bin/deploy.mjs) against a fake git, gh and
// wrangler: nothing here reaches Cloudflare or GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deploy } from '../bin/deploy.mjs';
import { HEAD_SHA, OTHER_SHA, REPO, fakeGitHub } from '../../../packages/worker-deploy/test/fakes.mjs';

function harness({ argv = [], code = 0, env = {}, ...github } = {}) {
  const log = [];
  const lines = [];
  const fake = fakeGitHub({ ...github, log });
  const wrangler = async (args) => { log.push(`npx ${args.join(' ')}`); return { code }; };
  return { fake, log, output: () => lines.join('\n'), run: () => deploy({ argv, env, git: fake.git, gh: fake.gh, wrangler, write: (t) => lines.push(t) }) };
}
const DEPLOY = 'npx wrangler deploy --config wrangler.toml';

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

test('npm run deploy runs the script, so no deploy skips the record', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts.deploy, 'node bin/deploy.mjs');
});
