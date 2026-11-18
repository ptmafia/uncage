import type { PermissionOption, RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { ApprovalRequest } from '@uncage/protocol';
import { approvalRequest, siteToolOf, type KnownTool } from './map.js';
import type { AcpTier } from './tiers.js';

export const NO_ALLOW_ONCE_WARNING = 'acp_no_allow_once';

/**
 * What to do with a `session/request_permission`:
 * - `allow` / `reject` without asking: a call of one of the run's site tools is allowed (the host's
 *   `callSiteTool` guards, confirms and audits it, so asking here would ask twice); the tier's
 *   auto-allow / auto-deny kinds;
 * - `ask` the host otherwise;
 * - `cancel` when the agent offers no `allow_once` option (Uncage never selects an "always" one).
 */
export type PermissionDecision = { auto: 'allow' | 'reject' } | { ask: ApprovalRequest } | { cancel: string };

export function permissionDecision(req: RequestPermissionRequest, o: { tier: AcpTier; siteTools: ReadonlySet<string>; known?: KnownTool }): PermissionDecision {
  if (!req.options.some((x) => x.kind === 'allow_once')) {
    return { cancel: 'The agent asked for a permission without an "allow once" choice; Uncage declined it.' };
  }
  const call = req.toolCall;
  if (siteToolOf(call, o.siteTools, o.known) !== undefined) return { auto: 'allow' };
  const kind = call.kind ?? o.known?.kind;
  if (kind && o.tier.autoDenyKinds.includes(kind)) return { auto: 'reject' };
  if (kind && o.tier.autoAllowKinds.includes(kind)) return { auto: 'allow' };
  return { ask: approvalRequest(call, o.known) };
}

export const CANCELLED: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };

/**
 * The permission answer: allow → the `allow_once` option, reject → `reject_once`, cancelled →
 * `cancelled`. `allow_always` / `reject_always` are never selected (the agent may persist them
 * outside the session); without the matching "once" option the answer is `cancelled`.
 */
export function toPermissionResponse(answer: 'allow' | 'reject' | 'cancelled', options: PermissionOption[]): RequestPermissionResponse {
  const kind = answer === 'allow' ? 'allow_once' : answer === 'reject' ? 'reject_once' : undefined;
  const option = kind && options.find((x) => x.kind === kind);
  return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : CANCELLED;
}
