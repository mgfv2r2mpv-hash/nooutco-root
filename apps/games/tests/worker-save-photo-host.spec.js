/**
 * /api/save-photo fetches a portrait only from Wikimedia or Wikipedia hosts.
 * A look-alike host that merely ends in the same letters is refused before
 * anything is fetched.
 */

import { test, expect } from '@playwright/test';

import worker from '../worker.js';

const GAMES = 'https://games.nooutco.me';
const ENV = { WORKER_ENV: 'prod', GITHUB_BRANCH: 'main' };

function savePhoto(imageUrl) {
  return new Request(`${GAMES}/api/save-photo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ personName: 'Synthetic Person', imageUrl }),
  });
}

for (const host of ['evilwikimedia.org', 'notwikipedia.org', 'upload.wikimedia.org.example.invalid']) {
  test(`save-photo refuses ${host} and fetches nothing`, async () => {
    const realFetch = globalThis.fetch;
    const fetched = [];
    globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response('', { status: 500 }); };
    try {
      const res = await worker.fetch(savePhoto(`https://${host}/synthetic.jpg`), ENV);
      expect(res.status).toBe(403);
      expect(fetched).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}
