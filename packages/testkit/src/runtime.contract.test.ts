import { fakeRuntime } from './fake-runtime.js';
import { recordingTarget, runtimeContract } from './runtime-contract.js';

// The fake runtime plays the contract scenarios with one real backend process per run (X3); it
// relocates native state through `FAKE_STATE_DIR`, so the suite's stateEnv checks have teeth.
runtimeContract('fake runtime', async () => recordingTarget(fakeRuntime({ meta: { stateEnv: 'FAKE_STATE_DIR' } })));
