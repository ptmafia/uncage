import { PGlite } from '@electric-sql/pglite';
import { postgresHubStore } from '@uncage/hub';
import { pglitePool, pgliteHubStore } from '@uncage/hub/node';
import { describe } from 'vitest';
import { hubStoreContract } from './store-contract.js';

describe('postgresHubStore (PGlite behind a SqlPool)', () => {
  hubStoreContract(async () => {
    const pool = pglitePool(new PGlite());
    const store = await postgresHubStore({ pool, tablePrefix: 'contract_' });
    return { store, cleanup: () => pool.end() };
  });
});

describe('pgliteHubStore', () => {
  hubStoreContract(async () => ({ store: await pgliteHubStore({}) }));
});
