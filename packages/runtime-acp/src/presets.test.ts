import { fakeAcpCommand } from '@uncage/testkit';
import { describe, expect, it } from 'vitest';
import { ACP_PRESETS } from './presets.js';
import { acpRuntime, acpRuntimeFromPreset } from './runtime.js';

describe('ACP presets', () => {
  it('claude, gemini and opencode with their ACP commands', () => {
    expect(ACP_PRESETS.map((p) => [p.id, p.displayName, p.command, p.installHint])).toEqual([
      ['claude', 'Claude Code (ACP)', ['claude-agent-acp'], 'npm i -g @agentclientprotocol/claude-agent-acp'],
      ['gemini', 'Gemini CLI (ACP)', ['gemini', '--acp'], 'npm i -g @google/gemini-cli'],
      ['opencode', 'OpenCode (ACP)', ['opencode', 'acp'], 'npm i -g opencode-ai'],
    ]);
    for (const p of ACP_PRESETS) expect(p.installUrl).toMatch(/^https:\/\//);
  });

  it('meta: claude as Claude Code, gemini with its keys and hosts, the rest as a custom agent', () => {
    expect(acpRuntimeFromPreset('claude').meta).toEqual({
      id: 'acp-claude',
      displayName: 'Claude Code (ACP)',
      stateEnv: 'CLAUDE_CONFIG_DIR',
      credentialEnv: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'],
      requiredEnv: ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
      modelHosts: ['api.anthropic.com', 'claude.ai', 'console.anthropic.com', 'statsig.anthropic.com'],
      installPaths: ['~/.local/share/claude', '~/.local/bin', '~/.claude/local', '~/.npm-global'],
      credentialPaths: process.platform === 'darwin' ? [] : ['~/.claude/.credentials.json'],
      sharedStatePaths: ['~/.claude', '~/.claude.json'],
    });
    expect(acpRuntimeFromPreset('gemini').meta).toMatchObject({
      id: 'acp-gemini',
      stateEnv: null,
      credentialEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      modelHosts: ['generativelanguage.googleapis.com', 'oauth2.googleapis.com'],
      sharedStatePaths: ['~/.gemini'],
    });
    expect(acpRuntimeFromPreset('opencode').meta).toMatchObject({ id: 'acp-opencode', stateEnv: null, credentialEnv: [], requiredEnv: [], modelHosts: [] });
  });

  it('the default export takes a command or a preset', () => {
    expect(acpRuntime({ id: 'acp-mine', displayName: 'Mine', command: fakeAcpCommand() }).meta).toMatchObject({ id: 'acp-mine', stateEnv: null });
    expect(acpRuntime({ preset: 'gemini', command: ['/opt/gemini', '--acp'] }).meta.id).toBe('acp-gemini');
    expect(() => acpRuntime({} as never)).toThrow(/preset/);
    expect(() => acpRuntimeFromPreset('nope' as never)).toThrow(/Unknown ACP preset/);
  });
});
