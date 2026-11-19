import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { pglitePool } from '../node/pglite.js';
import { migrateHubStore, sqlHubStore } from './postgres.js';
import { SCHEMA_VERSION, migrations, tableNames } from './sql.js';

describe('migrations 6 to 8 are additive', () => {
  it('upgrades a version-5 database in place and keeps its rows', async () => {
    const pool = pglitePool(new PGlite());
    const t = tableNames('uncage_');
    await pool.query(`CREATE TABLE ${t.migrations} (version integer PRIMARY KEY, applied_at text NOT NULL)`);
    const old = migrations(t).slice(0, 5);
    for (const [i, stmts] of old.entries()) {
      for (const s of stmts) await pool.query(s);
      await pool.query(`INSERT INTO ${t.migrations} VALUES ($1, 'x')`, [i + 1]);
    }
    await pool.query(
      `INSERT INTO ${t.machines} (id, user_id, token_hash, name, os, agent_version, protocol_major, protocol_minor, created_at, last_seen_at)
       VALUES ('m1', 'u1', 'h', 'laptop', 'darwin', '1', 1, 0, 'c', 'l')`,
    );
    await migrateHubStore(pool);
    const { rows } = await pool.query<{ v: number }>(`SELECT MAX(version) AS v FROM ${t.migrations}`);
    expect(Number(rows[0]!.v)).toBe(SCHEMA_VERSION);
    const store = sqlHubStore(pool, 'uncage_', false);
    const m = await store.tx((tx) => tx.getMachine('m1'));
    expect(m).toMatchObject({ id: 'm1', name: 'laptop' });
    expect(m?.runtimes).toBeUndefined();
    // Migration 8 keeps the stored last_seen_at and allows null for machines not yet seen.
    expect(m?.lastSeenAt).toBe('l');
    await store.tx((tx) => tx.insertMachine({ ...m!, id: 'm2', tokenHash: 'h2', lastSeenAt: null }));
    expect((await store.tx((tx) => tx.getMachine('m2')))?.lastSeenAt).toBeNull();
    await pool.end();
  });
});
