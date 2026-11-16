import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { pglitePool, type PglitePool } from './pglite.js';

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
