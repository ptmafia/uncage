import { pgliteHubStore } from '@uncage/hub/node';
import { describe } from 'vitest';
import { kernelScenarios } from './kernel-scenarios.js';

describe('kernel scenarios (PGlite)', () => {
  kernelScenarios(async () => ({ store: await pgliteHubStore({}) }));
});
