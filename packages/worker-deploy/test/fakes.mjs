// git and gh stand-ins for the deploy scripts' tests: no test runs the real
// ones, fetches, or writes to GitHub. Not a test file.
export const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
export const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
export const REPO = 'example-owner/example-repo';

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const bad = (stderr, code = 1) => ({ code, stdout: '', stderr });

/**
 * heads and statuses are answered in order and the last one repeats, so a test
 * can move HEAD or dirty the tree between the first check and the second.
 * `log`, when given, gets one entry per call, shared with a wrangler stand-in.
 */
export function fakeGitHub({ heads = [HEAD_SHA], statuses = [''], tip = HEAD_SHA, remote = `https://github.com/${REPO}.git`, fetchFail, authFail, repoFail, push = true, scopes = 'gist, repo, workflow', statusFail, log = [] } = {}) {
  const calls = [];
  const queue = { heads: [...heads], statuses: [...statuses] };
  const next = (list) => (list.length > 1 ? list.shift() : list[0]);
  const record = (command, args, opts) => {
    calls.push({ command, args, env: opts?.env, cwd: opts?.cwd });
    log.push(`${command} ${args.join(' ')}`);
  };
  async function git(args, opts) {
    record('git', args, opts);
    const cmd = args.join(' ');
    if (args[0] === 'status') return ok(next(queue.statuses));
    if (args[0] === 'fetch') return fetchFail ? bad(fetchFail, 128) : ok();
    if (cmd === 'rev-parse HEAD') return ok(`${next(queue.heads)}\n`);
    if (cmd === 'rev-parse refs/remotes/origin/main') return ok(`${tip}\n`);
    if (cmd === 'remote get-url origin') return ok(`${remote}\n`);
    return bad(`fake git: unknown command ${cmd}`);
  }
  async function gh(args, opts) {
    record('gh', args, opts);
    if (args[0] === 'auth') return authFail ? bad(authFail) : ok('Logged in');
    if (args.includes('POST')) return statusFail ? bad(statusFail) : ok('{"state":"success"}');
    if (args[0] === 'api') {
      if (repoFail) return bad(repoFail);
      const scopeLine = scopes === null ? '' : `X-Oauth-Scopes: ${scopes}\r\n`;
      return ok(`HTTP/2.0 200 OK\r\n${scopeLine}Server: github.com\r\n\r\n${JSON.stringify({ full_name: REPO, permissions: { pull: true, push } })}`);
    }
    return bad(`fake gh: unknown command ${args.join(' ')}`);
  }
  return { git, gh, calls, log, posts: () => calls.filter((c) => c.args.includes('POST')) };
}
