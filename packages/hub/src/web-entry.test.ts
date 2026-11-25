import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WEB_ENTRIES, checkWebEntry } from '../scripts/web-entry-check.mjs';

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
    ['ioredis import', 'import "ioredis";', /ioredis/],
  ])('fails on %s', async (_n, code, re) => {
    const found = await offences(code);
    expect(found.length).toBeGreaterThan(0);
    expect(found.join('\n')).toMatch(re);
  });
});

describe('web-entry check on the built hub entries', () => {
  it('checks the built file of every package.json export outside ./node', async () => {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
      exports: Record<string, { import: string }>;
    };
    const web = Object.entries(pkg.exports)
      .filter(([sub]) => sub !== './node' && !sub.startsWith('./node/'))
      .map(([, e]) => e.import.replace(/^\.\//, ''));
    expect([...WEB_ENTRIES].sort()).toEqual(web.sort());
  });

  it('check-web-entry.mjs exits 1 on an entry that breaks the rule and 0 on a clean one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'web-entry-cli-'));
    const bad = join(dir, 'bad.js');
    const good = join(dir, 'good.js');
    await writeFile(bad, 'import Redis from "ioredis"; export const x = [Redis, Buffer.from("a")];');
    await writeFile(good, 'export const x = new TextEncoder().encode("a");');
    const script = fileURLToPath(new URL('../scripts/check-web-entry.mjs', import.meta.url));
    const run = (file: string) =>
      new Promise<{ code: number | null; stderr: string }>((r) => {
        const child = execFile(process.execPath, [script, file], (_e, _out, stderr) => r({ code: child.exitCode, stderr }));
      });
    const failed = await run(bad);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toMatch(/forbidden package ioredis/);
    expect(failed.stderr).toMatch(/Buffer/);
    expect((await run(good)).code).toBe(0);
  });
});
