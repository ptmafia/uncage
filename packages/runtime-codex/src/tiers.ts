import type { PermissionMapping, RunExec, RunPermission } from '@uncage/protocol';
import type { SandboxMode, SandboxPolicy } from './protocol.js';

/**
 * How a tier reaches Codex: `sandbox` and `approvalPolicy` on `thread/start` / `thread/resume`,
 * `sandboxPolicy` and `approvalPolicy` on `turn/start`. `exact` says whether Codex itself keeps
 * the run inside the tier under this exec.
 */
export type CodexTier = {
  approvalPolicy: 'on-request' | 'never';
  sandboxPolicy: SandboxPolicy;
  sandbox: Extract<SandboxMode, 'read-only' | 'workspace-write'>;
  exact: boolean;
};

/**
 * The tier table. With the inner sandbox on, Codex's own sandbox bounds what it does without
 * asking: `readOnly` for `read`, `workspaceWrite` on the workspace (network only when the site
 * allows hosts) for `write` and `grant`. With it off (the agent's OS sandbox is the boundary),
 * Codex runs as `externalSandbox`. `on-request` asks only for escalations out of the sandbox;
 * `grant` never asks. `danger-full-access` / `dangerFullAccess` are never sent.
 *
 * Every tier also runs with `approvalsReviewer: 'user'` and config `web_search: 'disabled'`
 * (runtime.ts `codexConfig`): Codex's reviewer subagent never decides an approval, and its native
 * web search (which never asks and bypasses the sandbox network flag and the proxy) is off.
 *
 * `read` with the inner sandbox off is not exact: `externalSandbox` lets Codex write without
 * asking, so read-only rests on the OS sandbox (phase 4).
 */
export function codexTier(permission: RunPermission, exec: Pick<RunExec, 'workspace' | 'network' | 'innerSandbox'>): CodexTier {
  const network = exec.network.allow.length > 0;
  if (permission === 'read') {
    return exec.innerSandbox
      ? { approvalPolicy: 'on-request', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false }, exact: true }
      : { approvalPolicy: 'on-request', sandbox: 'read-only', sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' }, exact: false };
  }
  const sandboxPolicy: SandboxPolicy = exec.innerSandbox
    ? { type: 'workspaceWrite', writableRoots: [exec.workspace], networkAccess: network, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
    : { type: 'externalSandbox', networkAccess: network ? 'enabled' : 'restricted' };
  return { approvalPolicy: permission === 'grant' ? 'never' : 'on-request', sandbox: 'workspace-write', sandboxPolicy, exact: true };
}

/** `<sandbox>/<approvalPolicy>`: how a tier's native mode is named (ledger ruling, Tasks 5/7/8). */
export const nativeMode = (t: Pick<CodexTier, 'sandbox' | 'approvalPolicy'>): string => `${t.sandbox}/${t.approvalPolicy}`;

/**
 * `capabilities().permissions`. Capabilities do not know the run's exec, so each tier reports the
 * least exact of its two inner-sandbox cases: `read` is not exact (without the inner sandbox Codex
 * can write without asking).
 */
export const CODEX_PERMISSIONS: Record<RunPermission, PermissionMapping> = (() => {
  const out = {} as Record<RunPermission, PermissionMapping>;
  for (const p of ['read', 'write', 'grant'] as const) {
    const on = codexTier(p, { workspace: '/', network: { allow: [] }, innerSandbox: true });
    const off = codexTier(p, { workspace: '/', network: { allow: [] }, innerSandbox: false });
    out[p] = { native: nativeMode(on), exact: on.exact && off.exact };
  }
  return out;
})();
