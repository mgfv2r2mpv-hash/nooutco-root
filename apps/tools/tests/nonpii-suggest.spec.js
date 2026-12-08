import { test, expect } from '@playwright/test';
import { createHmac, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import worker from '../_worker.js';
import {
  addSuggestion, countMasked, maskedHashes, SUGGEST_MAX, MASKED_MAX_HASHES,
} from '../worker/nonpii-suggest.js';

/* NOT-A-NAME SUGGESTIONS ON THE SERVER (DEV-110 Rev 2).
 *
 * The user's D1 ruling of 7 Dec: no one but an admin persists a non-PHI word.
 * A clear posts the word as a suggestion, one record per word, counting times
 * cleared (x) and times left masked (y); it is not live until an admin accepts
 * it. y arrives as SHA-256 hashes, and a hash that matches no record is thrown
 * away unstored and unlogged.
 *
 * The worker runs in-process here against a fake KV, so every test reads what
 * was actually stored. Every word is invented.
 */

const SECRET = 'nonpii-suggest-test-secret';
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function tokenFor(role = 'user') {
  const payload = { role, kid: 'pw:tech-1', tools: ['bt'], exp: Math.floor(Date.now() / 1000) + 3600 };
  const p = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${p}.${b64url(createHmac('sha256', SECRET).update(p).digest())}`;
}
const sha = (s) => createHash('sha256').update(s).digest('hex');

function fakeKv(seed = {}) {
  const store = new Map(Object.entries(seed));
  const reads = [];
  return {
    store, reads,
    async get(k) { reads.push(k); return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
  };
}

async function call(kv, path, { method = 'GET', role = 'user', body, raw } = {}) {
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p), passThroughOnException() {} };
  const init = { method, headers: { Authorization: `Bearer ${tokenFor(role)}`, 'Content-Type': 'application/json' } };
  if (raw !== undefined) init.body = raw; else if (body !== undefined) init.body = JSON.stringify(body);
  const res = await worker.fetch(new Request('https://tools.example' + path, init), { ADMIN_SECRET: SECRET, API_PASSWORDS: kv }, ctx);
  await Promise.all(waits);
  return { status: res.status, json: await res.json().catch(() => null) };
}

const read = (kv, k) => JSON.parse(kv.store.get(k) || '[]');

test.describe('the suggestion record', () => {
  test('addSuggestion keeps one record per word; a repeat adds to cleared, not a row', () => {
    let { list } = addSuggestion([], 'max', sha('max'), Date.UTC(2026, 11, 7, 15));
    ({ list } = addSuggestion(list, 'max', sha('max'), Date.UTC(2026, 11, 8, 9)));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ term: 'max', cleared: 2, masked: 0, firstSeen: '2026-12-07', lastSeen: '2026-12-08' });
  });

  test("a record's dates are days", () => {
    const { list } = addSuggestion([], 'max', sha('max'), Date.UTC(2026, 11, 7, 15, 42, 7));
    expect(list[0].firstSeen).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(list[0].lastSeen).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Object.keys(list[0]).sort()).toEqual(['cleared', 'firstSeen', 'h', 'lastSeen', 'masked', 'term']);
  });

  test('the suggestion list stops at 500 records', () => {
    const full = Array.from({ length: SUGGEST_MAX }, (_, i) => ({ term: 'w' + i, h: sha('w' + i), cleared: 1, masked: 0 }));
    const res = addSuggestion(full, 'max', sha('max'));
    expect(res.full).toBe(true);
    expect(res.list).toHaveLength(SUGGEST_MAX);
    expect(addSuggestion(full, 'w3', sha('w3')).list.find((e) => e.term === 'w3').cleared).toBe(2);
  });

  test('countMasked adds 1 to masked for a matching hash and ignores the rest', () => {
    const list = [{ term: 'max', h: sha('max'), cleared: 1, masked: 0 }];
    const res = countMasked(list, [sha('max'), sha('nobody')]);
    expect(res.changed).toBe(true);
    expect(res.list).toHaveLength(1);
    expect(res.list[0].masked).toBe(1);
    expect(countMasked(list, [sha('nobody')]).changed).toBe(false);
  });

  test('the masked body takes 64-hex strings only, 50 at most', () => {
    expect(maskedHashes({ hashes: [sha('a')] })).toEqual([sha('a')]);
    expect(maskedHashes({ hashes: ['max'] })).toBeNull();
    expect(maskedHashes({ hashes: [sha('a').toUpperCase()] })).toBeNull();
    expect(maskedHashes({ hashes: Array.from({ length: MASKED_MAX_HASHES + 1 }, (_, i) => sha('w' + i)) })).toBeNull();
    expect(maskedHashes({ words: ['max'] })).toBeNull();
  });
});

test.describe('the routes', () => {
  test('a technician POST to /api/nonpii queues a suggestion and never commits live', async () => {
    const kv = fakeKv();
    const res = await call(kv, '/api/nonpii', { method: 'POST', body: { term: 'Max' } });
    expect(res.status).toBe(200);
    expect(read(kv, 'nonpii-suggest:v1')).toMatchObject([{ term: 'max', h: sha('max'), cleared: 1 }]);
    expect(kv.store.has('nonpii:v2')).toBe(false);
  });

  test('an admin POST to /api/nonpii queues a suggestion and never commits live', async () => {
    const kv = fakeKv();
    await call(kv, '/api/nonpii', { method: 'POST', role: 'admin', body: { term: 'interval' } });
    expect(read(kv, 'nonpii-suggest:v1')).toMatchObject([{ term: 'interval', cleared: 1 }]);
    expect(kv.store.has('nonpii:v2')).toBe(false);
  });

  test('a body over 4 KB is refused, and a KV error returns a fixed message', async () => {
    const kv = fakeKv();
    const big = await call(kv, '/api/nonpii', { method: 'POST', raw: JSON.stringify({ term: 'max', pad: 'x'.repeat(5000) }) });
    expect(big.status).toBe(413);
    expect(kv.store.size).toBe(0);
    const broken = { async get() { throw new Error('kv down holding max'); }, async put() { throw new Error('kv down'); } };
    const res = await call(broken, '/api/nonpii', { method: 'POST', body: { term: 'max' } });
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.json)).not.toContain('max');
  });

  test('the masked handler answers before the lookup, and does the same work with or without a match', async () => {
    const kv = fakeKv({ 'nonpii-suggest:v1': JSON.stringify([{ term: 'max', h: sha('max'), cleared: 1, masked: 0, firstSeen: '2026-12-07', lastSeen: '2026-12-07' }]) });
    const hit = await call(kv, '/api/nonpii/masked', { method: 'POST', body: { hashes: [sha('max')] } });
    const miss = await call(kv, '/api/nonpii/masked', { method: 'POST', body: { hashes: [sha('nobody')] } });
    expect(hit).toEqual(miss);
    expect(hit.json).toEqual({ ok: true });
    expect(read(kv, 'nonpii-suggest:v1')[0].masked).toBe(1);
    const stored = [...kv.store.values()].join(' ');
    expect(stored).not.toContain(sha('nobody'));
  });

  test('the masked handler refuses anything but 64-hex strings, and over 50 or 4 KB', async () => {
    const kv = fakeKv();
    expect((await call(kv, '/api/nonpii/masked', { method: 'POST', body: { hashes: ['max'] } })).status).toBe(400);
    expect((await call(kv, '/api/nonpii/masked', { method: 'POST', body: { hashes: Array.from({ length: 51 }, (_, i) => sha('w' + i)) } })).status).toBe(400);
    expect((await call(kv, '/api/nonpii/masked', { method: 'POST', raw: '{"hashes":[],"pad":"' + 'x'.repeat(5000) + '"}' })).status).toBe(413);
    expect(kv.store.size).toBe(0);
  });

  test('Accept moves the word to nonpii:v2 and removes the record; Reject removes it', async () => {
    const kv = fakeKv({ 'nonpii-suggest:v1': JSON.stringify([
      { term: 'max', h: sha('max'), cleared: 3, masked: 1, firstSeen: '2026-12-07', lastSeen: '2026-12-07' },
      { term: 'interval', h: sha('interval'), cleared: 2, masked: 0, firstSeen: '2026-12-07', lastSeen: '2026-12-07' },
    ]) });
    const list = await call(kv, '/api/admin/term-queue', { role: 'admin' });
    expect(list.json.nonPiiSuggestions.map((e) => e.term)).toEqual(['max', 'interval']);
    expect(list.json).not.toHaveProperty('nonPiiPending');
    await call(kv, '/api/admin/term-queue', { method: 'POST', role: 'admin', body: { list: 'nonpii', term: 'interval', decision: 'approve' } });
    await call(kv, '/api/admin/term-queue', { method: 'POST', role: 'admin', body: { list: 'nonpii', term: 'max', decision: 'reject' } });
    expect(read(kv, 'nonpii-suggest:v1')).toEqual([]);
    expect(read(kv, 'nonpii:v2').map((e) => e.term)).toEqual(['interval']);
  });

  /* Review finding, 7 Dec: only an explicit {} clears the whole live list. */
  test('an admin DELETE clears all only on {}; a malformed body or a non-string term changes nothing', async () => {
    const live = JSON.stringify([{ term: 'interval' }, { term: 'probe' }]);
    for (const bad of [{ raw: 'not json' }, { body: { term: 7 } }, { body: [] }, { body: { term: '' } }]) {
      const kv = fakeKv({ 'nonpii:v2': live });
      const r = await call(kv, '/api/nonpii', { method: 'DELETE', role: 'admin', ...bad });
      expect(r.status).toBe(400);
      expect(kv.store.get('nonpii:v2')).toBe(live);
    }
    const kv = fakeKv({ 'nonpii:v2': live });
    expect((await call(kv, '/api/nonpii', { method: 'DELETE', role: 'admin', body: { term: 'probe' } })).status).toBe(200);
    expect(read(kv, 'nonpii:v2')).toEqual([{ term: 'interval' }]);
    expect((await call(kv, '/api/nonpii', { method: 'DELETE', role: 'admin', body: {} })).status).toBe(200);
    expect(read(kv, 'nonpii:v2')).toEqual([]);
  });

  test('GET /api/nonpii reads the live list from nonpii:v2', async () => {
    const kv = fakeKv({ 'nonpii:v1': JSON.stringify([{ term: 'old' }]), 'nonpii:v2': JSON.stringify([{ term: 'interval' }]) });
    const res = await call(kv, '/api/nonpii');
    expect(res.json.terms.map((e) => e.term)).toEqual(['interval']);
  });
});

test('phi_screen_answer keeps cleared, confirmed and document, and a word sent as a string value is dropped', async () => {
  const { sanitizeAuditEvent } = await import('../_worker.js');
  const ev = sanitizeAuditEvent({ type: 'phi_screen_answer', tool: 'bt', data: { cleared: 1, confirmed: 0, document: 1, word: 'max', pass: 'name' } });
  expect(ev.data).toEqual({ cleared: 1, confirmed: 0, document: 1 });
});

test('no code reads nonpii:v1 or nonpii-pending:v1', () => {
  const root = join(__dirname, '..');
  for (const f of ['_worker.js', 'assets/notes-gate.js', 'admin/index.html', 'worker/nonpii-suggest.js']) {
    const src = readFileSync(join(root, f), 'utf8');
    expect(src, f).not.toMatch(/["'`]nonpii:v1["'`]/);
    expect(src, f).not.toMatch(/["'`]nonpii-pending:v1["'`]/);
  }
});

test('the digest counts suggestions and names no word', () => {
  const src = readFileSync(join(__dirname, '..', '_worker.js'), 'utf8');
  const fn = src.match(/async function sendTermDigest[\s\S]*?\n}\n/)[0];
  expect(fn).toMatch(/nonpii-suggest:v1|NONPII_SUGGEST_KEY/);
  expect(fn).not.toMatch(/\.term\b/);
});
