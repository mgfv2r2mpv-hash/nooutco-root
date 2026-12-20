// Shared by the deploy scripts of the Workers that are deployed by hand
// (apps/horae-zone/bin/deploy.mjs, apps/profile-api/bin/deploy.mjs). Cloudflare
// does not say which commit a Worker was deployed from, so the script does:
// before the deploy it refuses anything but a clean tree at the tip of main,
// and after it, it posts a commit status on that commit.
//
// git and gh are passed in ({ git, gh }: (args, opts) => { code, stdout,
// stderr }), so the tests run neither. Only `commandRunner` starts a process.
import { spawn } from 'node:child_process';

export const RECORD_ITEM = 'Deploy recorded on GitHub';
const DESCRIPTION = 'deployed by the deploy script';
const STATUS_ARGS = ['status', '--porcelain', '--untracked-files=normal'];
const FETCH_ARGS = ['fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'];
const TIP_ARGS = ['rev-parse', 'refs/remotes/origin/main'];
const HEAD_ARGS = ['rev-parse', 'HEAD'];
const REMOTE_ARGS = ['remote', 'get-url', 'origin'];
const AUTH_ARGS = ['auth', 'status', '--hostname', 'github.com', '--active'];
const COMMIT_ID = /^[0-9a-f]{40}$/;
const GITHUB_REMOTE = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/;
// Any one of these lets a login write a commit status on a public repo.
const STATUS_SCOPES = ['repo', 'public_repo', 'repo:status'];
// Values git and gh have no use for, so they never reach their environment.
const NOT_FOR_CHILDREN = /^(CLOUDFLARE|CF|RESEND|HZ)_/;

/** A deploy that must not go on. The message says why; the caller adds what was left untouched. */
export class DeployRefused extends Error {}

const short = (commit) => commit.slice(0, 7);
const reasonOf = (res) => `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim().split('\n')[0] || `exit ${res.code}`;
const shellWord = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`);
const show = (command, args) => [command, ...args].map(shellWord).join(' ');

async function read(run, command, args) {
  const res = await run(args);
  if (res.code !== 0) throw new DeployRefused(`${show(command, args)} failed: ${reasonOf(res)}.`);
  return String(res.stdout ?? '');
}

async function commitId(git, args) {
  const id = (await read(git, 'git', args)).trim();
  if (!COMMIT_ID.test(id)) throw new DeployRefused(`${show('git', args)} did not answer with a full commit id.`);
  return id;
}

async function refuseDirtyTree(git) {
  const changes = (await read(git, 'git', STATUS_ARGS)).split('\n').filter((l) => l.trim());
  if (changes.length > 0) throw new DeployRefused(`The tree has uncommitted changes (${changes.length}, first: ${changes[0].trim()}), so no commit would name what is deployed.`);
}

async function repoOf(git) {
  const repo = GITHUB_REMOTE.exec((await read(git, 'git', REMOTE_ARGS)).trim())?.[1];
  if (!repo) throw new DeployRefused('The origin remote is not a GitHub repo, so the deploy could not be recorded.');
  return repo;
}

// `gh api -i` prints the headers, a blank line, then the body. A classic or
// OAuth login lists its scopes in a header; a fine-grained token has none, and
// its permissions are the ones in the body.
function canWriteStatuses(answer) {
  const [headers, ...rest] = answer.split(/\r?\n\r?\n/);
  const scopes = /^x-oauth-scopes:(.*)$/im.exec(headers)?.[1].split(',').map((s) => s.trim());
  let push = false;
  try {
    push = JSON.parse(rest.join('\n\n')).permissions?.push === true;
  } catch {
    return false; // an unreadable answer is not a yes
  }
  return push && (scopes === undefined || scopes.some((s) => STATUS_SCOPES.includes(s)));
}

async function refuseWithoutGitHub(gh, repo) {
  const auth = await gh(AUTH_ARGS);
  if (auth.code !== 0) throw new DeployRefused(`gh is not signed in to GitHub, so the deploy could not be recorded: run gh auth login, then this command again (${reasonOf(auth)}).`);
  if (!canWriteStatuses(await read(gh, 'gh', ['api', '-i', `repos/${repo}`]))) {
    throw new DeployRefused(`The gh login cannot write commit statuses on ${repo}, so the deploy could not be recorded.`);
  }
}

/**
 * Before any wrangler call: the tree is clean, HEAD is exactly the tip of a
 * freshly fetched origin/main, and gh can write a status there. Returns the
 * commit and repo the status will name.
 */
export async function checkBeforeDeploy({ git, gh, env = {} }) {
  if (env.CLOUDFLARE_ENV) throw new DeployRefused('CLOUDFLARE_ENV is set, so wrangler would deploy that environment instead of production: unset it first.');
  await refuseDirtyTree(git);
  await read(git, 'git', FETCH_ARGS);
  const tip = await commitId(git, TIP_ARGS);
  const commit = await commitId(git, HEAD_ARGS);
  if (commit !== tip) throw new DeployRefused(`HEAD is ${short(commit)}, but the tip of origin/main is ${short(tip)}: deploy from a clean tree at the main tip.`);
  const repo = await repoOf(git);
  await refuseWithoutGitHub(gh, repo);
  return { commit, repo };
}

/** Right before `wrangler deploy`: the tree is still the one that was checked. */
export async function checkUnmoved({ git }, commit) {
  await refuseDirtyTree(git);
  const head = await commitId(git, HEAD_ARGS);
  if (head !== commit) throw new DeployRefused(`HEAD moved from ${short(commit)} to ${short(head)} since the first check.`);
}

const statusArgs = ({ commit, repo, context }) => ['api', '--method', 'POST', `repos/${repo}/statuses/${commit}`,
  '-f', 'state=success', '-f', `context=${context}`, '-f', `description=${DESCRIPTION}`];

/**
 * Once `wrangler deploy` exited 0: post the status on the commit captured
 * before the deploy. Returns one checklist line. A failed write never undoes
 * the deploy; the line carries the command that records it.
 */
export async function recordDeploy({ gh }, { commit, repo, context }) {
  const args = statusArgs({ commit, repo, context });
  const res = await gh(args);
  if (res.code === 0) return { item: RECORD_ITEM, status: 'PASS', detail: `${context} on ${short(commit)}` };
  return { item: RECORD_ITEM, status: 'FAIL', detail: `the deploy is live but not recorded (${reasonOf(res)}); run this again: ${show('gh', args)}` };
}

/** The same steps as text, for a dry run: nothing is run, so no commit is named. */
export function recordDryRun(context) {
  const line = (command, args, then) => `  ${show(command, args)}   ${then}`;
  return {
    before: [
      line('git', STATUS_ARGS, 'any change stops here, before any wrangler call'),
      line('git', FETCH_ARGS, 'then: HEAD must be exactly the tip of origin/main, or the run stops'),
      line('gh', AUTH_ARGS, 'then: the login must be able to write commit statuses, or the run stops'),
    ],
    atDeploy: [`  ${show('git', STATUS_ARGS)} and ${show('git', HEAD_ARGS)} again: a change or a moved HEAD stops here, before the Worker deploys`],
    after: [`  gh ${statusArgs({ commit: '<commit>', repo: '<owner>/<repo>', context }).join(' ')}   the commit checked first; a failure leaves the deploy live and fails the checklist line "${RECORD_ITEM}"`],
  };
}

export const childEnv = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !NOT_FOR_CHILDREN.test(name)));

/** The real git or gh: no shell, no stdin, and no prompt that would hang the run. */
export const commandRunner = (command, cwd) => (args) => new Promise((resolve) => {
  const env = { ...childEnv(process.env), GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (d) => { out.stdout += d; });
  child.stderr.on('data', (d) => { out.stderr += d; });
  child.on('error', (err) => resolve({ code: 127, stdout: '', stderr: err.code === 'ENOENT' ? `${command} is not on PATH` : err.message }));
  child.on('close', (code) => resolve({ code: code ?? 1, ...out }));
});
