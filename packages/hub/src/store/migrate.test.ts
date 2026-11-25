import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { pglitePool } from '../node/pglite.js';
import { migrateHubStore, sqlHubStore } from './postgres.js';
import { SCHEMA_VERSION, migrations, tableNames } from './sql.js';
import type { SqlPool } from './types.js';

/**
 * Schema upgrades on PGlite, and on a real Postgres when `UNCAGE_PG_URL` is set (e.g.
 * `postgres://postgres:postgres@127.0.0.1:55433/postgres`); each real-PG test uses its own table prefix
 * and drops its tables afterwards.
 */
const url = process.env.UNCAGE_PG_URL;
const realPool = url ? new pg.Pool({ connectionString: url, max: 4 }) : undefined;
afterAll(() => realPool?.end());

type Db = { pool: SqlPool; prefix: string; done: () => Promise<void> };
const backends: Array<[string, () => Promise<Db>]> = [
  [
    'PGlite',
    async () => {
      const pool = pglitePool(new PGlite());
      return { pool, prefix: 'uncage_', done: () => pool.end() };
    },
  ],
];
if (realPool) {
  backends.push([
    'real Postgres',
    async () => {
      const prefix = `m${randomBytes(5).toString('hex')}_`;
      return {
        pool: realPool,
        prefix,
        async done() {
          const { rows } = await realPool.query<{ tablename: string }>(
            `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND starts_with(tablename, $1)`,
            [prefix],
          );
          if (rows.length > 0) await realPool.query(`DROP TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')}`);
        },
      };
    },
  ]);
}

/** Creates the schema up to `version` by hand, as an older hub left it. */
async function schemaAt(pool: SqlPool, prefix: string, version: number): Promise<void> {
  const t = tableNames(prefix);
  await pool.query(`CREATE TABLE ${t.migrations} (version integer PRIMARY KEY, applied_at text NOT NULL)`);
  for (const [i, stmts] of migrations(t).slice(0, version).entries()) {
    for (const s of stmts) await pool.query(s);
    await pool.query(`INSERT INTO ${t.migrations} VALUES ($1, 'x')`, [i + 1]);
  }
}

describe.each(backends)('schema upgrades (%s)', (_name, open) => {
  it('upgrades a version-5 database in place and keeps its rows', async () => {
    const { pool, prefix, done } = await open();
    try {
      const t = tableNames(prefix);
      await schemaAt(pool, prefix, 5);
      await pool.query(
        `INSERT INTO ${t.machines} (id, user_id, token_hash, name, os, agent_version, protocol_major, protocol_minor, created_at, last_seen_at)
         VALUES ('m1', 'u1', 'h', 'laptop', 'darwin', '1', 1, 0, 'c', 'l')`,
      );
      await migrateHubStore(pool, prefix);
      const { rows } = await pool.query<{ v: number }>(`SELECT MAX(version) AS v FROM ${t.migrations}`);
      expect(Number(rows[0]!.v)).toBe(SCHEMA_VERSION);
      const store = sqlHubStore(pool, prefix, false);
      const m = await store.tx((tx) => tx.getMachine('m1'));
      expect(m).toMatchObject({ id: 'm1', name: 'laptop' });
      expect(m?.runtimes).toBeUndefined();
      // Migration 8 keeps the stored last_seen_at and allows null for machines not yet seen.
      expect(m?.lastSeenAt).toBe('l');
      await store.tx((tx) => tx.insertMachine({ ...m!, id: 'm2', tokenHash: 'h2', lastSeenAt: null }));
      expect((await store.tx((tx) => tx.getMachine('m2')))?.lastSeenAt).toBeNull();
      // Migration 9's tables are in place.
      await store.tx((tx) => tx.markBlobOrphans(['a'.repeat(64)], '2026-11-16T00:00:00.000Z'));
      await store.tx((tx) => tx.putPushTickets([{ id: 'tk', token: 'x', sentAt: '2026-11-16T00:00:00.000Z' }], '2026-11-16T00:00:00.000Z'));
      // Migrating again is a no-op.
      await migrateHubStore(pool, prefix);
    } finally {
      await done();
    }
  });

  it('migration 9 rewrites legacy expiries with an offset to UTC Z, so they are purged and refused on time', async () => {
    const { pool, prefix, done } = await open();
    try {
      const t = tableNames(prefix);
      await schemaAt(pool, prefix, 8);
      // Written by an older hub with an offset: 00:02Z. As text, '...T00:02:00+00:00' sorts after
      // '...T00:01:30.000Z', so a text comparison alone would treat it as still live.
      await pool.query(`INSERT INTO ${t.pairCodes} (code_hash, user_id, challenge, callback, expires_at) VALUES ('c1', 'u1', 'x', 'cb', '2026-11-16T09:02:00+09:00')`);
      await pool.query(`INSERT INTO ${t.tickets} (ticket_hash, user_id, expires_at) VALUES ('t1', 'u1', '2026-11-16T00:02:00+00:00')`);
      await pool.query(`INSERT INTO ${t.tickets} (ticket_hash, user_id, expires_at) VALUES ('t2', 'u1', '2026-11-16T00:05:00.000Z')`);
      await migrateHubStore(pool, prefix);
      const { rows: codes } = await pool.query<{ expires_at: string }>(`SELECT expires_at FROM ${t.pairCodes}`);
      expect(codes.map((r) => r.expires_at)).toEqual(['2026-11-16T00:02:00.000Z']);
      const { rows: tickets } = await pool.query<{ ticket_hash: string; expires_at: string }>(`SELECT ticket_hash, expires_at FROM ${t.tickets} ORDER BY ticket_hash`);
      expect(tickets).toEqual([
        { ticket_hash: 't1', expires_at: '2026-11-16T00:02:00.000Z' },
        { ticket_hash: 't2', expires_at: '2026-11-16T00:05:00.000Z' },
      ]);
      // A purge by text comparison now drops the legacy row on time.
      const store = sqlHubStore(pool, prefix, false);
      await store.tx((tx) => tx.insertTicket({ ticketHash: 't3', userId: 'u1', expiresAt: '2026-11-17T00:03:00.000Z' }));
      const { rows: left } = await pool.query<{ ticket_hash: string }>(`SELECT ticket_hash FROM ${t.tickets} ORDER BY ticket_hash`);
      expect(left.map((r) => r.ticket_hash)).toEqual(['t2', 't3']);
    } finally {
      await done();
    }
  });
});

describe.skipIf(!realPool)('expiry purges on real Postgres', () => {
  it('the purge DELETEs use the expires_at indexes (no cast on the column)', async () => {
    const prefix = `e${randomBytes(5).toString('hex')}_`;
    const t = tableNames(prefix);
    try {
      await migrateHubStore(realPool!, prefix);
      const c = await realPool!.connect();
      try {
        await c.query('BEGIN');
        // Planner choice on tiny tables is a seq scan; disable it to see whether the index is usable at all.
        await c.query('SET LOCAL enable_seqscan = off');
        for (const table of [t.pairCodes, t.tickets]) {
          const { rows } = await c.query<{ 'QUERY PLAN': string }>(`EXPLAIN DELETE FROM ${table} WHERE expires_at < $1`, ['2026-11-16T00:00:00.000Z']);
          expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toMatch(new RegExp(`${table}_expires_idx`));
        }
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    } finally {
      const { rows } = await realPool!.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND starts_with(tablename, $1)`,
        [prefix],
      );
      if (rows.length > 0) await realPool!.query(`DROP TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')}`);
    }
  });
});
