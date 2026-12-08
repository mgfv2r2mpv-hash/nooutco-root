#!/usr/bin/env node
// Makes the four ADMIN_TOKEN_KEY values that sign games and apex admin logins,
// keeps a copy of them, then puts each one on its Cloudflare targets (DEV-27).
//
// The user runs this from Mac Terminal. An agent never runs it.
//
//   node scripts/set-admin-token-key.mjs
//
// Order matters, and the tests in scripts/test/set-admin-token-key.test.mjs pin it:
//   1. make four random keys (32 bytes each)
//   2. write all four to ONE copy file; if that fails, nothing is put
//   3. put each key on its targets, value on wrangler's stdin only
//   4. print the redeploy commands, then, last, the copy's path
// A failed put stops the run and names the targets that already hold a new key.
//
// WHERE THE COPY LIVES IS NOT DECIDED. DEV-27 W1/W2 (a walled folder, or a
// Keychain item) is the user's call. Until one is wired into KEY_COPY_STORE
// below, `main` refuses to run and makes or puts nothing.

import { randomBytes as nodeRandomBytes } from "node:crypto";
import { spawn as nodeSpawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SECRET_NAME = "ADMIN_TOKEN_KEY";
// The repo pins no wrangler, so npx would fetch whatever is newest. An exact
// release keeps a script that handles keys on a known build, and --yes keeps
// npx from asking to install on the stdin that carries the key.
export const WRANGLER_PACKAGE = "wrangler@4.104.0";
export const KEY_BYTES = 32;

/**
 * One key per group; every target in a group gets the same value. The games
 * Pages project and the Worker it passes /api/* to must share their key.
 * games-save-photo-dev is the Worker dev games is expected to be bound to
 * (apps/games/wrangler.jsonc env.preview); confirm before the first run.
 */
export const KEY_GROUPS = Object.freeze([
  {
    copyName: "GAMES_PROD_ADMIN_TOKEN_KEY",
    targets: [
      { kind: "pages", name: "games-nooutco-me" },
      { kind: "worker", name: "games-save-photo" },
    ],
  },
  {
    copyName: "GAMES_DEV_ADMIN_TOKEN_KEY",
    targets: [
      { kind: "pages", name: "dev-games-nooutco-me" },
      { kind: "worker", name: "games-save-photo-dev" },
    ],
  },
  { copyName: "APEX_PROD_ADMIN_TOKEN_KEY", targets: [{ kind: "pages", name: "nooutco-root" }] },
  { copyName: "APEX_DEV_ADMIN_TOKEN_KEY", targets: [{ kind: "pages", name: "dev-nooutco-root" }] },
]);

export const REDEPLOY_LINES = Object.freeze([
  "Redeploy so the Pages projects bind the new keys (the Workers already have them):",
  '  gh workflow run "Deploy Pages apps" -f force_all=true',
  '  gh workflow run "Deploy Pages apps" -f force_all=true --ref dev',
  "  Apex (nooutco-root, dev-nooutco-root) binds them at its next build.",
]);

/**
 * THE STORAGE SEAM. DEV-27 W1/W2 picks what goes here: an object with
 *   save(fileName, text) -> Promise<string>   the saved copy's path (or item name)
 * that refuses (throws) rather than write somewhere unsafe. Nothing else in
 * this file needs to change when it is wired.
 */
export const KEY_COPY_STORE = null;

export const NO_STORE_MESSAGE =
  "set-admin-token-key: refused. Where the key copy is kept is not decided (DEV-27 W1/W2), so nothing was made or put.";

export function targetLabel(target) {
  return `${target.name} (${target.kind === "worker" ? "Worker" : "Pages"})`;
}

/** wrangler's arguments for one target. The value is never among them. */
export function wranglerArgs(target) {
  return target.kind === "worker"
    ? ["--yes", WRANGLER_PACKAGE, "secret", "put", SECRET_NAME, "--name", target.name]
    : ["--yes", WRANGLER_PACKAGE, "pages", "secret", "put", SECRET_NAME, "--project-name", target.name];
}

function pad(n) {
  return String(n).padStart(2, "0");
}

/** admin-token-keys-YYYYMMDD-HHMMSS.env, in local time. */
export function copyFileName(date) {
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `admin-token-keys-${day}-${time}.env`;
}

/** The copy: one line per key, under a comment naming its targets. */
export function copyFileText(keyed) {
  const blocks = keyed.map(({ group, value }) =>
    `# ${group.targets.map(targetLabel).join(", ")}\n${group.copyName}=${value}\n`
  );
  return blocks.join("\n");
}

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Runs one put. Resolves true on exit code 0. The value goes in on stdin only. */
function runPut(spawn, target, value, { cwd, env }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("npx", wranglerArgs(target), { cwd, env, stdio: ["pipe", "ignore", "inherit"] });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
    child.stdin.on?.("error", () => finish(false));
    child.stdin.end(value);
  });
}

/**
 * The whole run, with every outside effect passed in so tests can drive it:
 *   spawn(cmd, args, opts)       child_process.spawn or a fake
 *   store.save(fileName, text)   the key copy (the W1/W2 seam)
 *   randomBytes(n)               the random source
 *   log(line)                    one printed line
 *   now()                        a Date, for the copy's name
 * Returns the exit code.
 */
export async function setAdminTokenKeys({ spawn, store, randomBytes, log, now, cwd, env }) {
  const keyed = KEY_GROUPS.map((group) => ({ group, value: base64url(randomBytes(KEY_BYTES)) }));

  let copyPath;
  try {
    copyPath = await store.save(copyFileName(now()), copyFileText(keyed));
  } catch (err) {
    log(`Key copy not saved (${err && err.message ? err.message : "unknown error"}). Nothing was put.`);
    return 1;
  }

  const holding = [];
  for (const { group, value } of keyed) {
    for (const target of group.targets) {
      const ok = await runPut(spawn, target, value, { cwd, env });
      if (!ok) {
        log(`${targetLabel(target)}: FAILED`);
        log(`Stopped. Targets that now hold a new key: ${holding.length ? holding.join(", ") : "none"}.`);
        log("Re-run the script to put four new keys on every target.");
        log(`Key copy saved: ${copyPath}`);
        return 1;
      }
      holding.push(targetLabel(target));
      log(`${targetLabel(target)}: ok`);
    }
  }

  for (const line of REDEPLOY_LINES) log(line);
  log(`Key copy saved: ${copyPath}`);
  return 0;
}

export async function main(deps = {}) {
  const store = deps.store === undefined ? KEY_COPY_STORE : deps.store;
  const log = deps.log || ((line) => console.log(line));
  if (!store) {
    (deps.error || ((line) => console.error(line)))(NO_STORE_MESSAGE);
    return 2;
  }
  return setAdminTokenKeys({
    spawn: deps.spawn || nodeSpawn,
    store,
    randomBytes: deps.randomBytes || nodeRandomBytes,
    log,
    now: deps.now || (() => new Date()),
    cwd: deps.cwd || path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    env: deps.env || process.env,
  });
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().then((code) => process.exit(code));
}
