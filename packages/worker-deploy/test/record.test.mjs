// The checks before a Worker deploy and the commit status after it, against a
// git and a gh that only record what they were asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeployRefused, RECORD_ITEM, childEnv, checkBeforeDeploy, checkUnmoved, recordDeploy, recordDryRun } from '../record.mjs';
import { HEAD_SHA, OTHER_SHA, REPO, fakeGitHub } from './fakes.mjs';

const CONTEXT = 'deploy/example-worker';
const refused = (pattern) => (err) => {
  assert.ok(err instanceof DeployRefused, `a refusal, not ${err}`);
  assert.match(err.message, pattern);
  return true;
};

test('a clean tree at the fetched main tip, with a gh login that can write statuses, gives the commit and the repo', async () => {
  const fake = fakeGitHub();
  assert.deepEqual(await checkBeforeDeploy(fake), { commit: HEAD_SHA, repo: REPO });
  const asked = fake.log;
  assert.ok(asked.findIndex((c) => c.startsWith('git fetch')) < asked.indexOf('git rev-parse refs/remotes/origin/main'), 'the tip is read after the fetch');
  assert.ok(asked.some((c) => c.startsWith('gh auth status')));
  assert.equal(fake.posts().length, 0, 'checking writes nothing');
});

test('a dirty tree is refused, untracked files included', async () => {
  for (const status of [' M apps/x/src/index.js\n', '?? notes.txt\n']) {
    const fake = fakeGitHub({ statuses: [status] });
    await assert.rejects(checkBeforeDeploy(fake), refused(/uncommitted changes/));
  }
  const fake = fakeGitHub();
  await checkBeforeDeploy(fake);
  assert.ok(fake.log.includes('git status --porcelain --untracked-files=normal'), 'a git config that hides untracked files is overridden');
});

test('HEAD that is not exactly the origin/main tip is refused, ahead or behind, and both commits are named', async () => {
  const fake = fakeGitHub({ heads: [OTHER_SHA] });
  await assert.rejects(checkBeforeDeploy(fake), refused(new RegExp(`${OTHER_SHA.slice(0, 7)}.*${HEAD_SHA.slice(0, 7)}`)));
});

test('a fetch, a git read or a remote that does not answer as expected is refused', async () => {
  await assert.rejects(checkBeforeDeploy(fakeGitHub({ fetchFail: 'could not resolve host' })), refused(/could not resolve host/));
  await assert.rejects(checkBeforeDeploy(fakeGitHub({ heads: ['not a commit'] })), refused(/commit id/));
  await assert.rejects(checkBeforeDeploy(fakeGitHub({ remote: '/some/folder' })), refused(/GitHub/));
  const ssh = fakeGitHub({ remote: `git@github.com:${REPO}.git` });
  assert.equal((await checkBeforeDeploy(ssh)).repo, REPO);
});

test('a gh that is signed out, cannot see the repo, or cannot write statuses is refused', async () => {
  await assert.rejects(checkBeforeDeploy(fakeGitHub({ authFail: 'You are not logged in' })), refused(/gh auth login/));
  await assert.rejects(checkBeforeDeploy(fakeGitHub({ repoFail: 'HTTP 404' })), refused(/HTTP 404/));
  await assert.rejects(checkBeforeDeploy(fakeGitHub({ push: false })), refused(/cannot write commit statuses/));
  await assert.rejects(checkBeforeDeploy(fakeGitHub({ scopes: 'gist, read:org' })), refused(/cannot write commit statuses/));
  for (const scopes of ['repo', 'public_repo, gist', 'repo:status', null]) {
    await checkBeforeDeploy(fakeGitHub({ scopes }));
  }
});

test('a CLOUDFLARE_ENV in the shell is refused, since wrangler would deploy that environment instead', async () => {
  const fake = fakeGitHub();
  await assert.rejects(checkBeforeDeploy({ ...fake, env: { CLOUDFLARE_ENV: 'preview' } }), refused(/CLOUDFLARE_ENV/));
  assert.equal(fake.calls.length, 0);
});

test('right before the deploy, a moved HEAD or a tree that became dirty is refused', async () => {
  await checkUnmoved(fakeGitHub(), HEAD_SHA);
  await assert.rejects(checkUnmoved(fakeGitHub({ heads: [OTHER_SHA] }), HEAD_SHA), refused(/moved/));
  await assert.rejects(checkUnmoved(fakeGitHub({ statuses: [' M a.js\n'] }), HEAD_SHA), refused(/uncommitted changes/));
});

test('the status names the captured full commit, the context and a neutral description, and git is not read again', async () => {
  const fake = fakeGitHub({ heads: [OTHER_SHA] });
  const item = await recordDeploy(fake, { commit: HEAD_SHA, repo: REPO, context: CONTEXT });
  assert.equal(item.status, 'PASS');
  assert.equal(item.item, RECORD_ITEM);
  assert.equal(RECORD_ITEM, 'Deploy recorded on GitHub');
  assert.deepEqual(fake.calls.map((c) => c.command), ['gh']);
  assert.deepEqual(fake.calls[0].args, ['api', '--method', 'POST', `repos/${REPO}/statuses/${HEAD_SHA}`,
    '-f', 'state=success', '-f', `context=${CONTEXT}`, '-f', 'description=deployed by the deploy script']);
});

test('a failed status write is a FAIL line with the reason and the exact command to run again', async () => {
  const fake = fakeGitHub({ statusFail: 'HTTP 502: Bad Gateway\nmore words' });
  const item = await recordDeploy(fake, { commit: HEAD_SHA, repo: REPO, context: CONTEXT });
  assert.equal(item.status, 'FAIL');
  assert.match(item.detail, /HTTP 502: Bad Gateway/);
  assert.doesNotMatch(item.detail, /\n/);
  assert.ok(item.detail.endsWith(`gh api --method POST repos/${REPO}/statuses/${HEAD_SHA} -f state=success -f context=${CONTEXT} -f 'description=deployed by the deploy script'`), item.detail);
});

test('git and gh get no Cloudflare, mail or Worker value from the shell', () => {
  const env = childEnv({ PATH: '/bin', HOME: '/h', GH_TOKEN: 'kept for gh', CLOUDFLARE_API_TOKEN: 'a', CF_API_KEY: 'b', RESEND_API_KEY: 'c', RESEND_KEY: 'd', HZ_ACCOUNT_KEY: 'e' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', GH_TOKEN: 'kept for gh' });
});

test('the dry run text names each check and the status, and no commit', () => {
  const { before, atDeploy, after } = recordDryRun(CONTEXT);
  assert.match(before.join('\n'), /git status --porcelain[\s\S]*git fetch[\s\S]*gh auth status/);
  assert.match(atDeploy.join('\n'), /git rev-parse HEAD/);
  assert.match(after.join('\n'), new RegExp(`gh api --method POST repos/<owner>/<repo>/statuses/<commit> .*context=${CONTEXT}`));
});
