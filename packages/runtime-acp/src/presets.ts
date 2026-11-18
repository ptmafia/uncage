import type { RuntimeMeta } from '@uncage/protocol';

export interface AcpPreset {
  id: 'claude' | 'gemini' | 'opencode';
  displayName: string;
  command: string[];
  installHint: string;
  installUrl: string;
  /** Run end to end against the real agent; otherwise protocol-compatible but unverified. */
  verifiedLive: boolean;
  /** The preset's `RuntimeMeta` facts (state env, credential env, required env, model hosts). */
  meta: Pick<RuntimeMeta, 'stateEnv' | 'credentialEnv' | 'requiredEnv' | 'modelHosts'>;
}

/** The facts of an ACP agent Uncage knows nothing about: no state env, no credential env, no hosts. */
export const CUSTOM_META: AcpPreset['meta'] = { stateEnv: null, credentialEnv: [], requiredEnv: [], modelHosts: [] };

/**
 * Well-known ACP agents. Commands match the agents' ACP distributions (`gemini --acp`,
 * `opencode acp`, the `claude-agent-acp` bin of `@agentclientprotocol/claude-agent-acp`). Claude
 * Code's ACP adapter runs Claude Code, so it shares Claude Code's state env, credentials and hosts.
 */
export const ACP_PRESETS: readonly AcpPreset[] = [
  {
    id: 'claude',
    displayName: 'Claude Code (ACP)',
    command: ['claude-agent-acp'],
    installHint: 'npm i -g @agentclientprotocol/claude-agent-acp',
    installUrl: 'https://github.com/agentclientprotocol/claude-agent-acp',
    // claude-agent-acp 0.101.0 under 0.4; 1.0 live verification is phase 3 Task 9.
    verifiedLive: true,
    meta: {
      stateEnv: 'CLAUDE_CONFIG_DIR',
      credentialEnv: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'],
      requiredEnv: ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
      modelHosts: ['api.anthropic.com', 'claude.ai', 'console.anthropic.com', 'statsig.anthropic.com'],
    },
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI (ACP)',
    command: ['gemini', '--acp'],
    installHint: 'npm i -g @google/gemini-cli',
    installUrl: 'https://github.com/google-gemini/gemini-cli',
    verifiedLive: false,
    meta: {
      stateEnv: null,
      credentialEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      requiredEnv: [],
      modelHosts: ['generativelanguage.googleapis.com', 'oauth2.googleapis.com'],
    },
  },
  {
    id: 'opencode',
    displayName: 'OpenCode (ACP)',
    command: ['opencode', 'acp'],
    installHint: 'npm i -g opencode-ai',
    installUrl: 'https://opencode.ai',
    verifiedLive: false,
    meta: CUSTOM_META,
  },
];

export const acpPreset = (id: string): AcpPreset | undefined => ACP_PRESETS.find((p) => p.id === id);
