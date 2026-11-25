import { randomBytes } from 'node:crypto';
import { postgresBus, postgresHubStore, type PgListen } from '@uncage/hub';
import pg from 'pg';
import { afterAll, describe } from 'vitest';
import { busContract } from './bus-contract.js';
import { kernelScenarios } from './kernel-scenarios.js';
import { hubStoreContract, type StoreFactory } from './store-contract.js';

/**
 * Contracts and kernel scenarios against a real Postgres. Run only when `UNCAGE_PG_URL` is set, e.g.
 * `docker run --rm -d --name uncage-p6-pg -p 127.0.0.1:55433:5432 -e POSTGRES_PASSWORD=pg postgres:16-alpine` then
 * `UNCAGE_PG_URL=postgres://postgres:pg@127.0.0.1:55433/postgres pnpm --filter @uncage/testkit test`.
 * Each test gets its own table prefix (and bus channel) and drops its tables afterwards.
 */
const url = process.env.UNCAGE_PG_URL;

/** `PgListen` over a dedicated `pg.Client` (LISTEN cannot share a pooled connection). */
function pgClientListen(connectionString: string): PgListen {
  return async (channel, onPayload) => {
    const client = new pg.Client({ connectionString });
    await client.connect();
    client.on('notification', (n) => {
      if (n.channel === channel && n.payload !== undefined) onPayload(n.payload);
    });
    await client.query(`LISTEN ${client.escapeIdentifier(channel)}`);
    return async () => {
      await client.query(`UNLISTEN ${client.escapeIdentifier(channel)}`).catch(() => undefined);
      await client.end();
    };
  };
}

describe.skipIf(!url)('real Postgres (pg.Pool)', () => {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  afterAll(() => pool.end());

  const freshStore: StoreFactory = async () => {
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
  };

  describe('postgresHubStore', () => {
    hubStoreContract(freshStore);
  });

  describe('postgresBus (LISTEN/NOTIFY over pg.Client)', () => {
    busContract(async () => ({
      bus: await postgresBus({ pool, listen: pgClientListen(url!), channel: `uncage_t${randomBytes(6).toString('hex')}` }),
    }));
  });

  describe('hub kernel scenarios over postgresHubStore', () => {
    kernelScenarios(freshStore);
  });
});
