import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkWebEntry } from '../scripts/web-entry-check.mjs';

async function offences(code: string): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), 'web-entry-'));
  const file = join(dir, 'entry.js');
  await writeFile(file, code);
  return checkWebEntry(file);
}

describe('web-entry check', () => {
  it('passes a clean entry, including typeof and optional globalThis feature checks', async () => {
    expect(await offences('export const a = typeof process; export const b = globalThis.process?.env; export const c = "Buffer process";')).toEqual([]);
  });

  it.each([
    ['bare Buffer', 'export const x = Buffer.from("a");', /Buffer/],
    ['bare process', 'export const x = process.env.X;', /process/],
    ['globalThis.process', 'export const x = globalThis.process.env.X;', /globalThis\.process/],
    ['globalThis.Buffer', 'export const x = globalThis.Buffer.from("a");', /globalThis\.Buffer/],
    ['require', 'export const x = require("x");', /require/],
    ['node: import', 'import { createHash } from "node:crypto"; export const x = createHash;', /node:crypto/],
    ['pg import', 'import "pg";', /pg/],
    ['pglite import', 'import "@electric-sql/pglite";', /pglite/],
    ['ws import', 'import "ws";', /ws/],
  ])('fails on %s', async (_n, code, re) => {
    const found = await offences(code);
    expect(found.length).toBeGreaterThan(0);
    expect(found.join('\n')).toMatch(re);
  });
});

describe('web-entry check on the built hub entries', () => {
  it('lists the s3 subpath next to the root entry', async () => {
    const src = await readFile(new URL('../scripts/check-web-entry.mjs', import.meta.url), 'utf8');
    expect(src).toContain("'dist/index.js'");
    expect(src).toContain("'dist/s3.js'");
    expect(src).toContain("'dist/push-expo.js'");
    expect(src).toContain("'dist/app-tokens.js'");
  });
});
