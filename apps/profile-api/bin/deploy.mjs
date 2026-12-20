#!/usr/bin/env node
/**
 * Deploy the production profile Worker and record which commit it came from:
 *
 *   npm run deploy      (from apps/profile-api, in a clean tree at the main tip)
 *
 * It refuses a tree with changes, a HEAD that is not the tip of origin/main and
 * a gh login that cannot write commit statuses; then it runs wrangler deploy,
 * and once wrangler says it uploaded a version it posts the status
 * deploy/profile-api on the commit (packages/worker-deploy/record.mjs). Exit 0
 * is not enough: wrangler also exits 0 when one of its own questions is
 * answered no and nothing is uploaded. It takes no arguments, so a preview
 * deploy (--env preview) can never be recorded as production: run wrangler
 * itself for that, as wrangler.toml says. It applies no schema or migration.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DeployRefused, checkBeforeDeploy, checkUnmoved, commandRunner, recordDeploy } from '../../../packages/worker-deploy/record.mjs';

const CONTEXT = 'deploy/profile-api';
// The empty --env= is the top-level environment, production. Without it, a
// CLOUDFLARE_ENV in a .env file, which only wrangler reads, picks another one.
const TARGET = ['--config', 'wrangler.toml', '--env='];
const DEPLOY = ['wrangler', 'deploy', ...TARGET];
const LIST = ['wrangler', 'deployments', 'list', ...TARGET];

/**
 * Whether wrangler uploaded a version, from the file it writes when
 * WRANGLER_OUTPUT_FILE_PATH is set: one JSON object a line, and a deploy entry
 * whose version_id is null when nothing was uploaded. Throws when the file is
 * missing, empty or not that, since the deploy may then be live.
 */
function uploadedVersion(file) {
  const entries = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  if (entries.length === 0) throw new Error('the file is empty');
  return entries.some((e) => e?.type === 'deploy' && typeof e.version_id === 'string' && e.version_id !== '');
}

/** Runs wrangler deploy. Returns why nothing can be recorded, or null when a version was uploaded. */
async function deployProblem(wrangler) {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-api-deploy-'));
  const file = path.join(dir, 'wrangler-output.json');
  try {
    const { code } = await wrangler(DEPLOY, { env: { WRANGLER_OUTPUT_FILE_PATH: file } });
    if (code !== 0) return `wrangler deploy failed (exit ${code}), so nothing was recorded.`;
    try {
      return uploadedVersion(file) ? null : 'wrangler deployed nothing, so nothing was recorded.';
    } catch (err) {
      return `wrangler exited 0, but what it deployed could not be read (${err.message}), so nothing was recorded. The deploy may be live: npx ${LIST.join(' ')} shows the newest one. If it is live, npm run deploy again deploys the same commit and records it.`;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Returns the exit code. deps: { argv, env, git, gh, wrangler, write }. */
export async function deploy(deps) {
  const { argv, wrangler, write } = deps;
  if (argv.length > 0) {
    write(`REFUSED. This script takes no arguments (got: ${argv.join(' ')}): it deploys production only. Nothing was deployed.`);
    return 1;
  }
  let target;
  try {
    target = await checkBeforeDeploy(deps);
    await checkUnmoved(deps, target.commit);
  } catch (err) {
    if (!(err instanceof DeployRefused)) throw err;
    write(`REFUSED. ${err.message} Nothing was deployed.`);
    return 1;
  }
  const problem = await deployProblem(wrangler);
  if (problem) {
    write(problem);
    return 1;
  }
  const record = await recordDeploy(deps, { ...target, context: CONTEXT });
  write(`${record.item}: ${record.status}   ${record.detail}`);
  return record.status === 'PASS' ? 0 : 1;
}

async function main() {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  // wrangler keeps the terminal, so its own questions and output show as usual.
  const npx = (args, { env }) => new Promise((resolve, reject) => {
    const child = spawn('npx', args, { cwd: root, env: { ...process.env, ...env }, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1 }));
  });
  process.exitCode = await deploy({
    argv: process.argv.slice(2),
    env: process.env,
    git: commandRunner('git', root),
    gh: commandRunner('gh', root),
    wrangler: npx,
    write: (text) => process.stdout.write(`${text}\n`),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
