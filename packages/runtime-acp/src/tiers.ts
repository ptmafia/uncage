import type { ToolKind as AcpToolKind } from '@agentclientprotocol/sdk';
import type { PermissionMapping, RunPermission } from '@uncage/protocol';

export type { AcpToolKind };

/**
 * How a tier reaches an ACP agent: the session mode to switch to (`session/set_mode`, null when
 * the agent offers neither the tier's mode nor `default`), the tool kinds whose permission
 * requests Uncage may answer itself without asking (allow / reject once; auto-allow further needs
 * in-workspace paths, see `permissionDecision`), and whether the tier's mode is the one it prefers
 * (`exact`; capabilities report it exact only when the agent's own rules are pinned too).
 * Everything else is asked through the host.
 */
export type AcpTier = { mode: string | null; autoAllowKinds: AcpToolKind[]; autoDenyKinds: AcpToolKind[]; exact: boolean };

/** The mode each tier prefers; `default` when the agent does not offer it. */
export const TIER_MODES: Record<RunPermission, string> = { read: 'plan', write: 'acceptEdits', grant: 'acceptEdits' };

const EDIT_KINDS: AcpToolKind[] = ['edit', 'delete', 'move'];

/**
 * The tier table:
 *
 * | Tier    | Mode (if offered)          | Auto-allow           | Auto-deny                         | `exact`              |
 * | ------- | -------------------------- | -------------------- | --------------------------------- | -------------------- |
 * | `read`  | `plan`, else `default`     | —                    | `edit`, `delete`, `move`, `execute` | only with `plan`     |
 * | `write` | `acceptEdits`, else `default` | `edit`, `delete`, `move` | —                            | only with `acceptEdits` |
 * | `grant` | as `write`                 | as `write`           | —                                 | as `write`           |
 *
 * Under `grant` the host auto-allows what is asked (guard-checked); the adapter behaves as `write`.
 */
export function acpTier(permission: RunPermission, modes: readonly string[]): AcpTier {
  const preferred = TIER_MODES[permission];
  const mode = modes.includes(preferred) ? preferred : modes.includes('default') ? 'default' : null;
  const exact = mode === preferred;
  if (permission === 'read') return { mode, autoAllowKinds: [], autoDenyKinds: [...EDIT_KINDS, 'execute'], exact };
  return { mode, autoAllowKinds: [...EDIT_KINDS], autoDenyKinds: [], exact };
}

/**
 * How much a session mode lets the agent do without asking. Unknown modes count as looser than any
 * known one: Uncage cannot tell what they allow.
 */
const MODE_LOOSENESS: Record<string, number> = { plan: 0, default: 1, acceptEdits: 2, auto: 3, dontAsk: 3, bypassPermissions: 4 };

export const isKnownMode = (mode: string): boolean => mode in MODE_LOOSENESS;
export const looseness = (mode: string): number => MODE_LOOSENESS[mode] ?? Number.POSITIVE_INFINITY;

/**
 * `capabilities().permissions`: the session mode id each tier runs under (ledger ruling, Tasks
 * 5/7/8). `modes` are the session modes the agent last offered; null before any session was seen,
 * when each tier reports its preferred mode, not exact (whether the agent offers it is unknown).
 * `pinned`: Uncage pins the agent's own permission rules (the claude preset's session meta);
 * without it no tier is exact, whatever the mode.
 */
export function acpPermissions(modes: readonly string[] | null, pinned = false): Record<RunPermission, PermissionMapping> {
  const out = {} as Record<RunPermission, PermissionMapping>;
  for (const p of ['read', 'write', 'grant'] as const) {
    if (modes === null) {
      out[p] = { native: TIER_MODES[p], exact: false };
      continue;
    }
    const t = acpTier(p, modes);
    out[p] = { native: t.mode ?? 'default', exact: t.exact && pinned };
  }
  return out;
}
