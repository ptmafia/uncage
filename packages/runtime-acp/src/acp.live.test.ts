import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SpawnSpec } from '@uncage/protocol';
import { CLAUDE_PLANTED_FORBIDDEN, CLAUDE_PLANTED_PROMPT, liveAgentE2e, plantClaudeProject, runtimeLiveSuite } from '@uncage/testkit';
import { acpRuntimeFromPreset } from './runtime.js';

// UNCAGE_LIVE=1 only. The claude preset runs the pinned devDependency claude-agent-acp 0.108.0
// (which starts the Claude Code CLI its Agent SDK ships); ANTHROPIC_MODEL keeps turns on Haiku.

const pkgDir = fileURLToPath(new URL('..', import.meta.url));
/** The pinned bin, resolved only when a live test runs (the file loads without it). */
const claudeAcp = (): SpawnSpec => ({
  file: process.execPath,
  args: [realpathSync(join(pkgDir, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js'))],
});
const CHEAP = { ANTHROPIC_MODEL: 'haiku' };
/** The repository's pnpm store (real path), where the pinned bin and its dependencies live. */
const pnpmStore = (): string => realpathSync(join(pkgDir, '..', '..', 'node_modules', '.pnpm'));

runtimeLiveSuite('acp-claude (claude-agent-acp 0.108.0)', async () => acpRuntimeFromPreset('claude', { command: claudeAcp(), env: CHEAP }), {
  shellNone: false,
  // Observed clean live (Task 9) with the preset's pinned _meta; the capability stays false because
  // claude-agent-acp reads <cwd>/.claude/settings.json itself, but this guards the pins.
  settingsInjection: {
    write: plantClaudeProject,
    prompt: CLAUDE_PLANTED_PROMPT,
    forbidden: CLAUDE_PLANTED_FORBIDDEN,
    expectClean: true,
  },
  // The preset pins Claude Code's `permissions.ask` on Bash, PowerShell, Monitor, WebFetch, WebSearch.
  asksEveryCommand: { monitor: true },
});

liveAgentE2e('acp-claude', new URL('../dist/index.js', import.meta.url).href, {
  id: 'acp-claude',
  options: () => ({ preset: 'claude', command: claudeAcp(), env: CHEAP }),
  // Under the OS sandbox the run reads the pinned bin and the Claude Code its Agent SDK ships from
  // the workspace's pnpm store (a global install lives under the agent's Node prefix instead).
  installPaths: () => [pnpmStore()],
});

// Gemini CLI through npx, opt-in (UNCAGE_LIVE_GEMINI=1): not authenticated on the phase-3 machine.
if (process.env.UNCAGE_LIVE_GEMINI === '1') {
  runtimeLiveSuite('acp-gemini (gemini-cli 0.68.0)', async () => acpRuntimeFromPreset('gemini', { command: ['npx', '-y', '@google/gemini-cli@0.68.0', '--acp'] }), {
    shellNone: false,
  });
}
