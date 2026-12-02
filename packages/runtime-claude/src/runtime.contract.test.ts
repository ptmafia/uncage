import { expect } from 'vitest';
import { recordingTarget, runtimeContract, type ContractTarget } from '@uncage/testkit';
import { createClaudeRuntime, SDK_ENV_ADDITIONS } from './runtime.js';
import { scriptedExecFile, scriptedQuery } from './test-utils.js';

// The scripted query launches a real scripted Claude Code process through the adapter's
// `spawnClaudeCodeProcess` (X5) and plays the contract scenarios; the SDK's own protocol vars are
// the adapter's declared env additions.
runtimeContract('claude (scripted query)', async () => {
  const { query, calls } = scriptedQuery();
  const target: ContractTarget = recordingTarget(createClaudeRuntime({ executable: '/scripted/claude', query, execFile: scriptedExecFile() }), {
    envAdditions: [...SDK_ENV_ADDITIONS],
    // X22: a scripted process never runs hooks; what the contract can show is what the adapter told
    // Claude Code to load (the live suite shows the effect).
    assertSettingsIsolation: async (runId) => {
      // One target per test, so the last run's call is this run's.
      const run = calls.filter((c) => c.prompt !== '').at(-1);
      expect(run, `a query call for ${runId}`).toBeDefined();
      const { options } = run!;
      // No `project`/`local` (nor `user`) source: workspace settings, CLAUDE.md and .claude/skills stay unread.
      expect(options.settingSources).toEqual([]);
    },
    unavailable: () => createClaudeRuntime({ executable: '/scripted/claude', query: scriptedQuery({ command: '/nonexistent/uncage-claude' }).query, execFile: scriptedExecFile() }),
  });
  return target;
});
