import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pglitePool, pgliteHubStore, type PglitePool } from './pglite.js';

describe('pglitePool', () => {
  let pool: PglitePool;
  afterEach(() => pool.end());

  it('serializes clients: a second connect() and pool.query() wait for release()', async () => {
    pool = pglitePool(new PGlite());
    const order: string[] = [];
    const a = await pool.connect();
    const b = pool.connect().then((c) => (order.push('b'), c));
    const q = pool.query<{ n: number }>('SELECT 1 AS n').then((r) => (order.push('q'), r));
    await a.query('SELECT 1');
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);
    order.push('a-release');
    a.release();
    (await b).release();
    expect((await q).rows).toEqual([{ n: 1 }]);
    expect(order).toEqual(['a-release', 'b', 'q']);
  });

  it('rejects queries on a released client', async () => {
    pool = pglitePool(new PGlite());
    const c = await pool.connect();
    c.release();
    await expect(c.query('SELECT 1')).rejects.toThrow('after release');
  });
});

describe('pgliteHubStore data dir lock', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uncage-hub-lock-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('holds an exclusive lock file with the PID; a second open fails until close()', async () => {
    const lock = join(dir, '.uncage-hub.lock');
    const a = await pgliteHubStore({ dataDir: dir });
    expect((await readFile(lock, 'utf8')).trim()).toBe(String(process.pid));
    await expect(pgliteHubStore({ dataDir: dir })).rejects.toThrow(/already open.*\.uncage-hub\.lock/s);
    await a.close();
    await expect(stat(lock)).rejects.toThrow();
    const b = await pgliteHubStore({ dataDir: dir });
    await b.close();
  });

  it('takes over a stale lock whose PID is not alive', async () => {
    const lock = join(dir, '.uncage-hub.lock');
    await writeFile(lock, '2147483646\n');
    const s = await pgliteHubStore({ dataDir: dir });
    expect((await readFile(lock, 'utf8')).trim()).toBe(String(process.pid));
    await s.close();
  });

  it('creates a missing data dir; in-memory stores take no lock', async () => {
    const nested = join(dir, 'a', 'b');
    const s = await pgliteHubStore({ dataDir: nested });
    await s.close();
    const m1 = await pgliteHubStore();
    const m2 = await pgliteHubStore({ dataDir: 'memory://' });
    await Promise.all([m1.close(), m2.close()]);
  });
});
