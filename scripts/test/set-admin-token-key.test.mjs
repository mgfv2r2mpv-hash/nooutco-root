// T7 for scripts/set-admin-token-key.mjs (DEV-27 C2), the cases that do not
// depend on where the key copy is kept. The copy store, spawn and random source
// are fakes: nothing here runs wrangler, writes a file or reads a key folder.
//
// The cases that belong to the storage target (the wall rule, real paths, the
// git check, folder and file modes) wait on DEV-27 W1/W2.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  KEY_GROUPS,
  NO_STORE_MESSAGE,
  main,
  setAdminTokenKeys,
} from "../set-admin-token-key.mjs";

const COPY_PATH = "/synthetic/key-copy/admin-token-keys-20261207-210000.env";
const FIXED_NOW = () => new Date(2026, 11, 7, 21, 0, 0);
const PARENT_ENV = Object.freeze({ PATH: "/usr/bin", HOME: "/synthetic-home" });

/** Distinct, recognisable bytes per call, so each key differs. */
function countingRandomBytes() {
  let call = 0;
  return (n) => {
    call += 1;
    return Buffer.alloc(n, call);
  };
}

/** A child_process.spawn stand-in that records what each child was given. */
function fakeSpawn(events, { failOn = null } = {}) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const call = { cmd, args, opts, stdin: "" };
    calls.push(call);
    const handlers = {};
    const child = {
      on(name, fn) { handlers[name] = fn; return child; },
      stdin: {
        end(value) {
          call.stdin += value === undefined ? "" : String(value);
          events.push({ kind: "put", target: args[args.length - 1], value: call.stdin });
          const code = failOn === args[args.length - 1] ? 1 : 0;
          queueMicrotask(() => handlers.close && handlers.close(code));
        },
      },
    };
    return child;
  };
  return { spawn, calls };
}

function fakeStore(events, { fail = false } = {}) {
  const saved = [];
  return {
    saved,
    async save(fileName, text) {
      events.push({ kind: "save", fileName, text });
      if (fail) throw new Error("synthetic write failure");
      saved.push({ fileName, text });
      return COPY_PATH;
    },
  };
}

async function run(options = {}) {
  const events = [];
  const lines = [];
  const { spawn, calls } = fakeSpawn(events, options);
  const store = fakeStore(events, options);
  const code = await setAdminTokenKeys({
    spawn,
    store,
    randomBytes: countingRandomBytes(),
    log: (line) => lines.push(line),
    now: FIXED_NOW,
    cwd: "/synthetic/repo",
    env: PARENT_ENV,
  });
  return { code, events, lines, calls, store };
}

/** name=value pairs from the copy text. */
function copyValues(text) {
  return Object.fromEntries(
    text.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split("=")),
  );
}

const ALL_TARGETS = KEY_GROUPS.flatMap((g) => g.targets.map((t) => t.name));

test("every key is in the copy before any key is put", async () => {
  const { code, events } = await run();
  assert.equal(code, 0);
  assert.equal(events[0].kind, "save", "the copy is written first");
  assert.equal(events.filter((e) => e.kind === "save").length, 1, "one copy file");
  const values = copyValues(events[0].text);
  assert.deepEqual(Object.keys(values).sort(), KEY_GROUPS.map((g) => g.copyName).sort());
  for (const put of events.slice(1)) {
    assert.equal(put.kind, "put");
    assert.ok(Object.values(values).includes(put.value), `${put.target} got a value that is in the copy`);
  }
});

test("each target is put with the value written for its key, and both games prod targets get the same value", async () => {
  const { events } = await run();
  const values = copyValues(events[0].text);
  const putBy = Object.fromEntries(events.filter((e) => e.kind === "put").map((e) => [e.target, e.value]));
  assert.deepEqual(Object.keys(putBy).sort(), [...ALL_TARGETS].sort(), "every target is put once");
  for (const group of KEY_GROUPS) {
    for (const target of group.targets) {
      assert.equal(putBy[target.name], values[group.copyName], `${target.name} holds ${group.copyName}`);
    }
  }
  assert.equal(putBy["games-nooutco-me"], putBy["games-save-photo"]);
  assert.equal(new Set(Object.values(values)).size, 4, "four different keys");
});

test("a key value reaches the child only on stdin: never in its args or env, and never in a printed line", async () => {
  const { calls, lines, events } = await run();
  const values = Object.values(copyValues(events[0].text));
  assert.equal(calls.length, ALL_TARGETS.length);
  for (const call of calls) {
    assert.ok(values.includes(call.stdin), "the value went in on stdin");
    const argText = [call.cmd, ...call.args].join(" ");
    const envText = JSON.stringify(call.opts.env || {});
    for (const value of values) {
      assert.ok(!argText.includes(value), "not in args");
      assert.ok(!envText.includes(value), "not in env");
    }
    assert.deepEqual(call.opts.env, PARENT_ENV, "the child gets the parent's env unchanged");
  }
  for (const line of lines) {
    for (const value of values) assert.ok(!line.includes(value), `no value in: ${line}`);
  }
});

test("the last printed line names the copy's path, after the redeploy commands", async () => {
  const { lines } = await run();
  assert.equal(lines[lines.length - 1], `Key copy saved: ${COPY_PATH}`);
  const redeploy = lines.findIndex((l) => l.includes('gh workflow run "Deploy Pages apps" -f force_all=true --ref dev'));
  assert.ok(redeploy > -1, "the redeploy commands are printed");
  assert.ok(redeploy < lines.length - 1, "before the copy's path");
});

test("a failed copy write puts nothing", async () => {
  const { code, calls, lines } = await run({ fail: true });
  assert.notEqual(code, 0);
  assert.equal(calls.length, 0, "no child was started");
  assert.match(lines.join("\n"), /Nothing was put/);
});

test("a failed put stops there, exits non-zero and names the targets that hold the new key", async () => {
  const { code, calls, lines } = await run({ failOn: "dev-games-nooutco-me" });
  assert.notEqual(code, 0);
  assert.deepEqual(
    calls.map((c) => c.args[c.args.length - 1]),
    ["games-nooutco-me", "games-save-photo", "dev-games-nooutco-me"],
    "nothing is put after the failure",
  );
  const text = lines.join("\n");
  assert.match(text, /dev-games-nooutco-me \(Pages\): FAILED/);
  assert.match(text, /hold a new key: games-nooutco-me \(Pages\), games-save-photo \(Worker\)\./);
});

test("with no key copy store wired, main refuses, names DEV-27 W1/W2 and starts nothing", async () => {
  const errors = [];
  let spawned = 0;
  const code = await main({
    error: (line) => errors.push(line),
    log: () => {},
    spawn: () => { spawned += 1; throw new Error("must not spawn"); },
  });
  assert.notEqual(code, 0);
  assert.equal(spawned, 0);
  assert.deepEqual(errors, [NO_STORE_MESSAGE]);
  assert.match(NO_STORE_MESSAGE, /DEV-27 W1\/W2/);
});

test("each put runs one pinned wrangler release through npx --yes, so npx never prompts on the stdin that carries the key", async () => {
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push({ cmd, args });
    const listeners = {};
    const child = {
      on: (ev, fn) => { listeners[ev] = fn; return child; },
      stdin: { on: () => {}, end: () => setImmediate(() => listeners.close && listeners.close(0)) },
    };
    return child;
  };
  const code = await setAdminTokenKeys({
    spawn,
    store: { save: async () => COPY_PATH },
    randomBytes: countingRandomBytes(),
    log: () => {},
    now: FIXED_NOW,
    cwd: "/synthetic-repo",
    env: PARENT_ENV,
  });
  assert.equal(code, 0);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(call.cmd, "npx");
    assert.equal(call.args[0], "--yes");
    assert.match(call.args[1], /^wrangler@\d+\.\d+\.\d+$/, "an exact wrangler version");
  }
});
