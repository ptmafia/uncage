import type { RuntimeMeta } from '@uncage/protocol';

export interface AcpPreset {
  id: 'claude' | 'gemini' | 'opencode';
  displayName: string;
  command: string[];
  installHint: string;
  installUrl: string;
  /** Run end to end against the real agent; otherwise protocol-compatible but unverified. */
  verifiedLive: boolean;
  /** The preset's `RuntimeMeta` facts (state env, credential env, required env, model hosts, sandbox paths). */
  meta: Pick<RuntimeMeta, 'stateEnv' | 'credentialEnv' | 'requiredEnv' | 'modelHosts' | 'installPaths' | 'credentialPaths' | 'sharedStatePaths'>;
  /**
   * `_meta` sent with `session/new` / `load` / `resume` to pin the agent's own permission rules, so
   * that its session mode alone decides what it does without asking (then tiers can be exact).
   */
  sessionMeta?: Record<string, unknown>;
}

/**
 * claude-agent-acp's `_meta.claudeCode.options` (spread over its Claude Agent SDK options, 0.108.0):
 * - `settingSources: []`: nothing from the workspace's or the user's settings (no hooks, permission
 *   rules, MCP servers or CLAUDE.md from `.claude/`);
 * - `permissions.ask` on the shell, Monitor and web tools: Claude Code would otherwise run
 *   read-only commands (even in `plan`), acceptEdits file commands (rm, mv, mkdir, …) and fetches
 *   of preapproved hosts without asking (same fix as `@uncage/runtime-claude`, Task 6);
 * - no inline shell from skills; `bypassPermissions` not offered;
 * - `skills: []` and `disableClaudeAiConnectors`: Claude Code's bundled skills and the user's
 *   claude.ai MCP connectors still load under `settingSources: []` (seen live, Task 9);
 * - MCP servers delivered over stdin, never on the CLI's argv (the site token).
 * Live-verified in phase 3 Task 9 (docs/compatibility.md).
 */
export const CLAUDE_ACP_SESSION_META = {
  claudeCode: {
    options: {
      settingSources: [],
      skills: [],
      settings: {
        disableSkillShellExecution: true,
        disableClaudeAiConnectors: true,
        permissions: { ask: ['Bash', 'PowerShell', 'Monitor', 'WebFetch', 'WebSearch'] },
      },
      allowDangerouslySkipPermissions: false,
      mcpServersDelivery: 'initialize',
    },
  },
};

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
    // claude-agent-acp 0.108.0, live-verified on 1.0 in phase 3 Task 9 (docs/compatibility.md).
    verifiedLive: true,
    meta: {
      stateEnv: 'CLAUDE_CONFIG_DIR',
      credentialEnv: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'],
      requiredEnv: ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
      modelHosts: ['api.anthropic.com', 'claude.ai', 'console.anthropic.com', 'statsig.anthropic.com'],
      // Claude Code's own paths (see @uncage/runtime-claude `claudePaths`); claude-agent-acp itself is
      // an npm global under the agent's Node prefix or a PATH dir. On macOS the login is a keychain
      // item (no credential file): sandboxed runs get the agent broker's token (ledger C1).
      installPaths: ['~/.local/share/claude', '~/.local/bin', '~/.claude/local', '~/.npm-global'],
      credentialPaths: process.platform === 'darwin' ? [] : ['~/.claude/.credentials.json'],
      sharedStatePaths: ['~/.claude', '~/.claude.json'],
    },
    sessionMeta: CLAUDE_ACP_SESSION_META,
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
      // Gemini CLI keeps its login and settings in `~/.gemini` and cannot relocate it (no state env):
      // usable only without an OS sandbox (weak), where `~/.gemini` is its shared state.
      sharedStatePaths: ['~/.gemini'],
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
