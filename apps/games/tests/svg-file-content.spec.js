import { test, expect } from '@playwright/test';
import { openSync, readSync, closeSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * A file named .svg is served as image/svg+xml, so a browser that gets JPEG
 * bytes under that name shows nothing. Three matching animal images shipped
 * that way (DEV-1). This walks the games tree on disk and fails on any .svg
 * whose first bytes are the JPEG start-of-image marker.
 */

const GAMES_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIPPED_DIRS = new Set(['node_modules', 'test-results', 'playwright-report', '.wrangler']);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

function listSvgFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return SKIPPED_DIRS.has(entry.name) ? [] : listSvgFiles(path.join(dir, entry.name));
    }
    return entry.isFile() && entry.name.toLowerCase().endsWith('.svg')
      ? [path.join(dir, entry.name)]
      : [];
  });
}

function readHead(file, length) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const read = readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

test('no .svg file under apps/games holds JPEG bytes', () => {
  const svgFiles = listSvgFiles(GAMES_ROOT);
  expect(svgFiles.length, 'the walk should find svg files').toBeGreaterThan(0);

  const jpegNamedSvg = svgFiles
    .filter((file) => readHead(file, JPEG_MAGIC.length).equals(JPEG_MAGIC))
    .map((file) => path.relative(GAMES_ROOT, file));

  expect(jpegNamedSvg).toEqual([]);
});
