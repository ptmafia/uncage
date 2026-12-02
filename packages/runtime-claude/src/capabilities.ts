import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import type { RuntimeCapabilities } from '@uncage/protocol';
import { CLAUDE_PERMISSIONS } from './tiers.js';

type ModelOption = RuntimeCapabilities['models'][number];

/**
 * Used until (or whenever) `supportedModels()` can't be read: the CLI default plus the model
 * aliases the SDK documents (`Options.model`).
 */
export const CLAUDE_FALLBACK_MODELS: ModelOption[] = [
  { id: 'default', label: 'Default' },
  { id: 'fable', label: 'Fable' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
];

/** Largest attachment a run accepts. */
export const CLAUDE_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** The Anthropic API rejects images over 5 MB. */
export const CLAUDE_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export function claudeCapabilities(o: { models: ModelOption[]; modelsAuthoritative: boolean }): RuntimeCapabilities {
  return {
    // The site tools run as the in-process `site` MCP server (site-tools.ts).
    siteTools: 'in-process',
    approvals: true,
    resume: true,
    cancel: true,
    // Skills reach Claude Code as a local plugin under the run's scratch dir (plugin.ts).
    skills: 'native',
    attachments: { images: true, files: true, maxBytes: CLAUDE_MAX_ATTACHMENT_BYTES },
    models: o.models,
    modelsAuthoritative: o.modelsAuthoritative,
    efforts: [...CLAUDE_EFFORTS],
    permissions: structuredClone(CLAUDE_PERMISSIONS),
    // Shell tools leave the tool list when the site has no shell; `settingSources: []` loads
    // nothing from the workspace; Claude Code's own sandbox cannot run inside another one.
    enforcement: { shellNone: true, innerSandbox: 'standalone-only', settingsInjectionSafe: true, proxyEnv: true },
    extensions: { maxImageBytes: CLAUDE_MAX_IMAGE_BYTES },
  };
}

/** Maps `supportedModels()` rows; `default` (the CLI's own choice) is always offered, first. */
export function toModelOptions(infos: Array<Pick<ModelInfo, 'value' | 'displayName'>>): ModelOption[] {
  const models = infos.map((m) => ({ id: m.value, label: m.displayName || m.value }));
  return models.some((m) => m.id === 'default') ? models : [CLAUDE_FALLBACK_MODELS[0]!, ...models];
}
