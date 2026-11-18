import { recordingTarget, runtimeContract } from '@uncage/testkit';
import { createClaudeRuntime, SDK_ENV_ADDITIONS } from './runtime.js';
import { scriptedExecFile, scriptedQuery } from './test-utils.js';

// The scripted query launches a real scripted Claude Code process through the adapter's
// `spawnClaudeCodeProcess` (X5) and plays the contract scenarios; the SDK's own protocol vars are
// the adapter's declared env additions.
runtimeContract('claude (scripted query)', async () =>
  recordingTarget(createClaudeRuntime({ executable: '/scripted/claude', query: scriptedQuery().query, execFile: scriptedExecFile() }), {
    envAdditions: [...SDK_ENV_ADDITIONS],
  }),
);
