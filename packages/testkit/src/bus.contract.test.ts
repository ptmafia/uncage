import { PGlite } from '@electric-sql/pglite';
import { memoryBus, postgresBus } from '@uncage/hub';
import { pglitePool, pgliteListen } from '@uncage/hub/node';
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
