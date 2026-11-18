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
 * Why no Codex tier is exact (`capabilities().extensions.permissionsNote`): with a shared
 * `CODEX_HOME` (the default, and every machine without `CODEX_API_KEY` / `OPENAI_API_KEY`), Codex
 * loads the user's own config, so the user's MCP servers and exec-policy rules can act without
 * asking Uncage.
 */
export const CODEX_PERMISSIONS_NOTE =
  "not exact: with a shared CODEX_HOME Codex applies the user's own config, so the user's MCP servers and exec-policy rules may act without asking (Uncage answers only what Codex asks)";

/**
 * `capabilities().permissions`. Capabilities do not know the run's exec or isolation, so each tier
 * reports its least exact case: `read` without the inner sandbox lets Codex write without asking,
 * and with a shared `CODEX_HOME` (`CODEX_PERMISSIONS_NOTE`) no tier is exact.
 */
export const CODEX_PERMISSIONS: Record<RunPermission, PermissionMapping> = (() => {
  const out = {} as Record<RunPermission, PermissionMapping>;
  for (const p of ['read', 'write', 'grant'] as const) {
    out[p] = { native: nativeMode(codexTier(p, { workspace: '/', network: { allow: [] }, innerSandbox: true })), exact: false };
  }
  return out;
})();
