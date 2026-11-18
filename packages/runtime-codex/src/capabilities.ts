import type { RuntimeCapabilities } from '@uncage/protocol';
import type { Model } from './protocol.js';
import { CODEX_PERMISSIONS, CODEX_PERMISSIONS_NOTE } from './tiers.js';

type ModelOption = RuntimeCapabilities['models'][number];

/** Codex's own default model; always offered, first. */
export const DEFAULT_MODEL: ModelOption = { id: 'default', label: 'Default' };
/** The efforts Uncage offers (each a valid `ReasoningEffort` on the wire). */
export const CODEX_EFFORTS = ['low', 'medium', 'high'];
/** Largest image a run accepts (`localImage`). */
export const CODEX_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export function codexCapabilities(o: { models: ModelOption[]; modelsAuthoritative: boolean }): RuntimeCapabilities {
  return {
    // The agent's per-run site MCP server, configured in thread/start `config.mcp_servers.site`.
    siteTools: 'mcp-http',
    approvals: true,
    resume: true,
    cancel: true,
    // Codex has no skill loading Uncage can point at the scratch dir: skills go into the first prompt.
    skills: 'prompt',
    attachments: { images: true, files: false, maxBytes: CODEX_MAX_ATTACHMENT_BYTES },
    models: o.models,
    modelsAuthoritative: o.modelsAuthoritative,
    efforts: [...CODEX_EFFORTS],
    permissions: structuredClone(CODEX_PERMISSIONS),
    // shellNone false: under `on-request` Codex runs commands inside its sandbox without asking, so
    // Uncage cannot refuse every command (§6.4: unavailable for `shell: 'none'` sites).
    // settingsInjectionSafe false until a live check proves a workspace `.codex/config.toml` is ignored.
    enforcement: { shellNone: false, innerSandbox: 'standalone-only', settingsInjectionSafe: false, proxyEnv: true },
    unsupported: {},
    extensions: { permissionsNote: CODEX_PERMISSIONS_NOTE },
  };
}

/** `model/list` rows → options: hidden models dropped, `default` first. */
export function toModelOptions(models: Array<Pick<Model, 'model' | 'displayName' | 'hidden'>>): ModelOption[] {
  const listed = models.filter((m) => !m.hidden && m.model !== DEFAULT_MODEL.id).map((m) => ({ id: m.model, label: m.displayName || m.model }));
  return [DEFAULT_MODEL, ...listed];
}
