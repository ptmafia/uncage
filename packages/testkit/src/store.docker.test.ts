import { randomBytes } from 'node:crypto';
import { postgresHubStore } from '@uncage/hub';
import pg from 'pg';
import { afterAll, describe } from 'vitest';
import { hubStoreContract } from './store-contract.js';

/**
 * The store contract against a real Postgres. Runs only when `UNCAGE_PG_URL` is set, e.g.
 * `docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=pg postgres:16-alpine` then
 * `UNCAGE_PG_URL=postgres://postgres:pg@localhost:55432/postgres pnpm --filter @uncage/testkit test`.
 * Each test gets its own table prefix and drops its tables afterwards.
 */
const url = process.env.UNCAGE_PG_URL;

describe.skipIf(!url)('postgresHubStore (real Postgres via pg.Pool)', () => {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  afterAll(() => pool.end());

  hubStoreContract(async () => {
    const prefix = `t${randomBytes(6).toString('hex')}_`;
    const store = await postgresHubStore({ pool, tablePrefix: prefix });
    return {
      store,
      async cleanup() {
        const { rows } = await pool.query<{ tablename: string }>(
          `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND starts_with(tablename, $1)`,
          [prefix],
        );
        if (rows.length > 0) await pool.query(`DROP TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')}`);
      },
    };
  });
});
