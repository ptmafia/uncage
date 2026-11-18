import { CLAUDE_PLANTED_FORBIDDEN, CLAUDE_PLANTED_PROMPT, liveAgentE2e, plantClaudeProject, runtimeLiveSuite } from '@uncage/testkit';
import { createClaudeRuntime } from './runtime.js';

// The user's `claude` on PATH (UNCAGE_LIVE=1 only). Haiku keeps every turn cheap. The planted
// project (hooks, env, CLAUDE.md, a skill) and its prompt are shared with the ACP and sandboxed
// live suites (@uncage/testkit).

const CLAUDE_SETTINGS_INJECTION = {
  write: plantClaudeProject,
  forbidden: CLAUDE_PLANTED_FORBIDDEN,
  prompt: CLAUDE_PLANTED_PROMPT,
};

runtimeLiveSuite('claude', async () => createClaudeRuntime(), {
  model: 'haiku',
  shellNone: true,
  settingsInjection: CLAUDE_SETTINGS_INJECTION,
  asksEveryCommand: {},
});

liveAgentE2e('claude', new URL('../dist/index.js', import.meta.url).href, { id: 'claude', model: 'haiku' });
