import { PGlite } from '@electric-sql/pglite';
import { memoryBus, postgresBus } from '@uncage/hub';
import { pglitePool, pgliteListen, redisBus } from '@uncage/hub/node';
import { randomBytes } from 'node:crypto';
import { describe } from 'vitest';
import { busContract } from './bus-contract.js';

describe('memoryBus', () => {
  busContract(async () => ({ bus: memoryBus() }));
});

describe('postgresBus (PGlite)', () => {
  busContract(async () => {
    const db = new PGlite();
    const pool = pglitePool(db);
    const bus = await postgresBus({ pool, listen: pgliteListen(db) });
    return { bus, cleanup: () => pool.end() };
  });
});

/**
 * Redis pub/sub against a real Redis. Runs only when `UNCAGE_REDIS_URL` is set, e.g.
 * `docker run -d --name uncage-p6-redis -p 127.0.0.1:56379:6379 redis:7-alpine` then
 * `UNCAGE_REDIS_URL=redis://127.0.0.1:56379 pnpm --filter @uncage/testkit test`. Each test gets its own channel.
 */
const redisUrl = process.env.UNCAGE_REDIS_URL;

describe.skipIf(!redisUrl)('redisBus (real Redis)', () => {
  busContract(async () => ({ bus: await redisBus({ url: redisUrl! }, { channel: `uncage:t${randomBytes(6).toString('hex')}` }) }));
});
