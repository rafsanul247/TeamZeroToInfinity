import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_DIR = path.resolve(__dirname, '../src/core');

const FORBIDDEN_IMPORTS = [
  'express',
  'pg',
  'cors',
  'dotenv',
  'js-yaml',
  'zod',
  'node:fs',
  'node:http',
  'node:https',
  'adapters/',
  '../adapters',
];

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('Hexagonal Architecture Boundary: core/ must not import any framework, DB driver, HTTP client, or adapter', () => {
  const files = walkTs(CORE_DIR);
  assert.ok(files.length > 0, 'Expected domain core TypeScript files');

  for (const f of files) {
    const src = fs.readFileSync(f, 'utf-8');
    const rel = path.relative(CORE_DIR, f);
    for (const forbidden of FORBIDDEN_IMPORTS) {
      const rx = new RegExp(`from\\s+['"][^'"]*${forbidden.replace('/', '\\/')}[^'"]*['"]`);
      assert.equal(rx.test(src), false, `Forbidden import "${forbidden}" found in core/${rel}`);
    }
  }
});
