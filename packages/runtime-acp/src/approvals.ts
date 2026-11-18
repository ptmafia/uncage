import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PermissionOption, RequestPermissionRequest, RequestPermissionResponse, ToolCallUpdate } from '@agentclientprotocol/sdk';
import type { ApprovalRequest } from '@uncage/protocol';
import { approvalRequest, effectiveKind, siteToolOf, type KnownTool } from './map.js';
import type { AcpTier } from './tiers.js';

export const NO_ALLOW_ONCE_WARNING = 'acp_no_allow_once';

/**
 * What to do with a `session/request_permission`:
 * - `allow` a call of one of the run's site tools without asking (the host's `callSiteTool`
 *   guards, confirms and audits it, so asking here would ask twice);
 * - `reject` the tier's auto-deny kinds without asking;
 * - `allow` an auto-allow kind (edit / delete / move) without asking only when the agent is not in
 *   `acceptEdits` (there, a request that still arrives is one the agent escalated itself: outside
 *   the workspace or a protected path) and every path it touches is a plain in-workspace path
 *   (`editsInWorkspace`);
 * - `ask` the host otherwise;
 * - `cancel` when the agent offers no `allow_once` option (Uncage never selects an "always" one).
 */
export type PermissionDecision = { auto: 'allow' | 'reject' } | { ask: ApprovalRequest } | { cancel: string };

export type PermissionPolicy = {
  tier: AcpTier;
  siteTools: ReadonlySet<string>;
  /** The run's workspace (real path). */
  workspace: string;
  /** The agent's current session mode, if any. */
  mode?: string | undefined;
  known?: KnownTool;
};

export function permissionDecision(req: RequestPermissionRequest, o: PermissionPolicy): PermissionDecision {
  if (!req.options.some((x) => x.kind === 'allow_once')) {
    return { cancel: 'The agent asked for a permission without an "allow once" choice; Uncage declined it.' };
  }
  const call = req.toolCall;
  if (siteToolOf(call, o.siteTools, o.known) !== undefined) return { auto: 'allow' };
  const input = call.rawInput !== undefined ? call.rawInput : o.known?.input;
  const kind = effectiveKind(call.kind ?? o.known?.kind, input);
  if (kind && o.tier.autoDenyKinds.includes(kind)) return { auto: 'reject' };
  if (kind && o.tier.autoAllowKinds.includes(kind) && o.mode !== 'acceptEdits' && editsInWorkspace(call, input, o.workspace)) return { auto: 'allow' };
  return { ask: approvalRequest(call, o.known) };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** The paths an edit request touches: its locations and the usual path fields of its input. */
function editPaths(call: ToolCallUpdate, input: unknown): string[] {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const fromInput = ['path', 'file_path', 'filePath', 'notebook_path', 'source', 'destination', 'old_path', 'new_path', 'from', 'to'].flatMap((k) => str(raw[k]) ?? []);
  return [...(call.locations ?? []).map((l) => l.path), ...fromInput];
}

/** `p` with symlinks resolved as far as it exists (the rest appended), so a link cannot leave the workspace unseen. */
function realish(p: string): string {
  let head = p;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      const parent = dirname(head);
      if (parent === head) return p;
      tail.push(basename(head));
      head = parent;
    }
  }
}

/**
 * Whether every path the edit touches is known and lies inside `workspace` (resolved, symlinks
 * followed) without passing through a dot-folder or dot-file (`.git`, `.claude`, `.vscode`,
 * `.bashrc`, …: config an agent or tool loads and runs). False when the request names no path.
 */
export function editsInWorkspace(call: ToolCallUpdate, input: unknown, workspace: string): boolean {
  const paths = editPaths(call, input);
  if (paths.length === 0) return false;
  const root = realish(resolve(workspace));
  return paths.every((p) => {
    const rel = relative(root, realish(resolve(root, p)));
    if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return false;
    return rel.split(sep).every((seg) => !seg.startsWith('.'));
  });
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
