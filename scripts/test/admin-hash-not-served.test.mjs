// T3 (DEV-27): the admin password's hash is never served, and no page decides
// "logged in" by the hash's shape. It walks what each of the three Pages apps
// serves (honouring each app's .assetsignore) and serves every HTML file
// through that app's own _worker.js with a synthetic secret.
//
// Run: node --test scripts/test/

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const APPS = ["games", "apex", "tools"];
const SYNTHETIC_SECRET = "synthetic-test-secret";
const SECRET_HASH = createHash("sha256").update(SYNTHETIC_SECRET).digest("hex");
// Pages never serves these: the worker itself and its config files.
const NEVER_SERVED = new Set(["_worker.js", "_headers", "_redirects", "_routes.json"]);
const TEXT_EXT = /\.(html?|js|mjs|cjs|css|json|txt|md|svg|xml)$/i;

function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") { out += ".*"; i++; if (glob[i + 1] === "/") i++; }
    else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return out;
}

/** A matcher for one app's .assetsignore (gitignore-style lines). */
function ignoreMatcher(appDir) {
  const file = path.join(appDir, ".assetsignore");
  const lines = fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
    : [];
  const rules = lines.map((line) => {
    const dirOnly = line.endsWith("/");
    const body = dirOnly ? line.slice(0, -1) : line;
    const anchored = body.includes("/") && !body.startsWith("**/");
    const pattern = globToRegExp(body.replace(/^\//, ""));
    const prefix = anchored ? "^" : "(^|/)";
    return new RegExp(prefix + pattern + (dirOnly ? "(/|$)" : "$"));
  });
  return (rel) => rules.some((re) => re.test(rel));
}

/** Every file the app serves, relative to its root. */
function servedFiles(app) {
  const appDir = path.join(ROOT, "apps", app);
  const ignored = ignoreMatcher(appDir);
  const out = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(appDir, abs).split(path.sep).join("/");
      if (ignored(rel) || (entry.isDirectory() && ignored(rel + "/"))) continue;
      if (entry.isDirectory()) walk(abs);
      else if (!(rel === entry.name && NEVER_SERVED.has(entry.name))) out.push(rel);
    }
  })(appDir);
  return out;
}

const read = (app, rel) => fs.readFileSync(path.join(ROOT, "apps", app, rel), "utf8");
const textFiles = (app) => servedFiles(app).filter((rel) => TEXT_EXT.test(rel));

test("no served file names ADMIN_SECRET_HASH", () => {
  const hits = [];
  for (const app of APPS) {
    for (const rel of textFiles(app)) {
      if (read(app, rel).includes("ADMIN_SECRET_HASH")) hits.push(`apps/${app}/${rel}`);
    }
  }
  assert.deepEqual(hits, []);
});

test("no served file decides admin by a 64-hex shape", () => {
  const shape = /\[(?:0-9a-f|a-f0-9)\]\{64\}/;
  const hits = [];
  for (const app of APPS) {
    for (const rel of textFiles(app)) {
      if (!/\.(html?|m?js)$/i.test(rel)) continue;
      if (shape.test(read(app, rel))) hits.push(`apps/${app}/${rel}`);
    }
  }
  assert.deepEqual(hits, []);
});

/** An ASSETS binding that answers from the app's folder. */
function fakeAssets(app) {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      let rel = decodeURIComponent(url.pathname).replace(/^\//, "");
      if (rel === "" || rel.endsWith("/")) rel += "index.html";
      const abs = path.join(ROOT, "apps", app, rel);
      if (!fs.existsSync(abs)) return new Response("Not found", { status: 404 });
      const type = /\.html?$/i.test(rel) ? "text/html; charset=utf-8" : "application/octet-stream";
      return new Response(fs.readFileSync(abs), { headers: { "content-type": type } });
    },
  };
}

test("no worker writes the secret's hash into a page", async () => {
  const hits = [];
  for (const app of APPS) {
    const workerUrl = pathToFileURL(path.join(ROOT, "apps", app, "_worker.js")).href;
    const { default: pagesWorker } = await import(workerUrl);
    const env = { ADMIN_SECRET: SYNTHETIC_SECRET, ASSETS: fakeAssets(app) };
    const pages = servedFiles(app).filter((rel) => /\.html?$/i.test(rel));
    assert.ok(pages.length > 0, `${app} serves HTML`);
    for (const rel of pages) {
      const res = await pagesWorker.fetch(new Request(`https://example.test/${rel}`), env);
      if (res.status >= 300 && res.status < 400) continue;
      const body = await res.text();
      if (body.includes(SECRET_HASH) || body.includes(SYNTHETIC_SECRET)) hits.push(`apps/${app}/${rel}`);
    }
  }
  assert.deepEqual(hits, []);
});
