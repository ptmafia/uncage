import { fakeCodexCommand, recordingTarget, runtimeContract } from '@uncage/testkit';
import { createCodexRuntime } from './runtime.js';

// The scripted `codex app-server` (testkit's fake, speaking the 0.170.0 shapes) plays the contract
// scenarios, one real process per run.
runtimeContract('codex (scripted app-server)', async () =>
  recordingTarget(createCodexRuntime({ executable: fakeCodexCommand() }), {
    unavailable: () => createCodexRuntime({ executable: { file: '/nonexistent/uncage-codex', args: [] } }),
  }),
);
