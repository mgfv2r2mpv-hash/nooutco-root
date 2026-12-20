#!/usr/bin/env node
/**
 * Deploy the production profile Worker and record which commit it came from:
 *
 *   npm run deploy      (from apps/profile-api, in a clean tree at the main tip)
 *
 * It refuses a tree with changes, a HEAD that is not the tip of origin/main and
 * a gh login that cannot write commit statuses; then it runs wrangler deploy,
 * and once that succeeds it posts the status deploy/profile-api on the commit
 * (packages/worker-deploy/record.mjs). It takes no arguments, so a preview
 * deploy (--env preview) can never be recorded as production: run wrangler
 * itself for that, as wrangler.toml says. It applies no schema or migration.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DeployRefused, checkBeforeDeploy, checkUnmoved, commandRunner, recordDeploy } from '../../../packages/worker-deploy/record.mjs';

const CONTEXT = 'deploy/profile-api';
const DEPLOY = ['wrangler', 'deploy', '--config', 'wrangler.toml'];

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
  const { code } = await wrangler(DEPLOY);
  if (code !== 0) {
    write(`wrangler deploy failed (exit ${code}), so nothing was recorded.`);
    return 1;
  }
  const record = await recordDeploy(deps, { ...target, context: CONTEXT });
  write(`${record.item}: ${record.status}   ${record.detail}`);
  return record.status === 'PASS' ? 0 : 1;
}

async function main() {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  // wrangler keeps the terminal, so its own questions and output show as usual.
  const npx = (args) => new Promise((resolve, reject) => {
    const child = spawn('npx', args, { cwd: root, stdio: 'inherit' });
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
