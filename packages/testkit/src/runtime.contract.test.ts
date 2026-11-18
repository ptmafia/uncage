import { expect } from 'vitest';
import { fakeRuntime } from './fake-runtime.js';
import { recordingTarget, runtimeContract, type ContractTarget } from './runtime-contract.js';

// The fake runtime plays the contract scenarios with one real backend process per run (X3); it
// relocates native state through `FAKE_STATE_DIR`, so the suite's stateEnv checks have teeth.
runtimeContract('fake runtime', async () => {
  const target: ContractTarget = recordingTarget(fakeRuntime({ meta: { stateEnv: 'FAKE_STATE_DIR' } }), {
    // The fake backend has no settings mechanism; its launch is exactly its script plus the run's init.
    assertSettingsIsolation: async (runId) => {
      const obs = await target.observed(runId);
      expect(obs.spawned?.args).toHaveLength(2);
    },
    unavailable: () => fakeRuntime({ file: '/nonexistent/uncage-fake-backend' }),
  });
  return target;
});
