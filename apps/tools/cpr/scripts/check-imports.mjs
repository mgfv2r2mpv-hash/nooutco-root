#!/usr/bin/env node
/**
 * Fails when code under src/ imports a package that package.json does not
 * list in `dependencies`. A package that only arrives as another package's
 * dependency (uuid via exceljs, DEV-68) builds today and breaks the day that
 * parent drops it.
 *
 * Usage: node scripts/check-imports.mjs   (exit 0 clean, 1 on any undeclared import)
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CPR_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(CPR_ROOT, 'src');
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;
// Static `import ... from 'x'`, bare `import 'x'`, `export ... from 'x'` and dynamic `import('x')`.
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g;

function listCodeFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listCodeFiles(full);
    return entry.isFile() && CODE_FILE_RE.test(entry.name) ? [full] : [];
  });
}

/** 'react-dom/client' -> 'react-dom', '@scope/pkg/sub' -> '@scope/pkg'; null for relative or builtin. */
function packageNameOf(specifier) {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return null;
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function undeclaredImports() {
  const pkg = JSON.parse(readFileSync(path.join(CPR_ROOT, 'package.json'), 'utf8'));
  const declared = new Set(Object.keys(pkg.dependencies || {}));

  return listCodeFiles(SRC_DIR).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    return [...text.matchAll(IMPORT_RE)]
      .map((match) => packageNameOf(match[1]))
      .filter((name) => name && !declared.has(name))
      .map((name) => `${path.relative(CPR_ROOT, file)}: '${name}' is imported but not in dependencies`);
  });
}

const problems = undeclaredImports();
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('ok: every package imported under src/ is declared in dependencies');
