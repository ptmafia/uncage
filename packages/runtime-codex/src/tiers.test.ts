import { RUN_PERMISSIONS } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { codexTier, CODEX_PERMISSIONS, nativeMode } from './tiers.js';

const exec = (innerSandbox: boolean, allow: string[] = []) => ({ workspace: '/w', network: { allow }, innerSandbox });

describe('codexTier', () => {
  it('tier table: read/write/grant × innerSandbox → approvalPolicy and sandboxPolicy', () => {
    expect(codexTier('read', exec(true))).toEqual({
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      exact: true,
    });
    expect(codexTier('read', exec(false))).toEqual({
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
      exact: false,
    });
    // read never gets the network, even when the site allows hosts.
    expect(codexTier('read', exec(true, ['example.com'])).sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false });
    expect(codexTier('read', exec(false, ['example.com'])).sandboxPolicy).toEqual({ type: 'externalSandbox', networkAccess: 'restricted' });

    for (const permission of ['write', 'grant'] as const) {
      const approvalPolicy = permission === 'grant' ? 'never' : 'on-request';
      expect(codexTier(permission, exec(true))).toEqual({
        approvalPolicy,
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/w'], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        exact: true,
      });
      expect(codexTier(permission, exec(true, ['example.com'])).sandboxPolicy).toMatchObject({ type: 'workspaceWrite', networkAccess: true });
      expect(codexTier(permission, exec(false))).toEqual({
        approvalPolicy,
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
        exact: true,
      });
      expect(codexTier(permission, exec(false, ['example.com'])).sandboxPolicy).toEqual({ type: 'externalSandbox', networkAccess: 'enabled' });
    }
  });

  it('never sends danger-full-access or dangerFullAccess', () => {
    for (const p of RUN_PERMISSIONS) {
      for (const inner of [true, false]) {
        const t = codexTier(p, exec(inner, ['example.com']));
        expect(t.sandbox).not.toBe('danger-full-access');
        expect(t.sandboxPolicy.type).not.toBe('dangerFullAccess');
      }
    }
  });

  it('capabilities name each tier <sandbox>/<approvalPolicy>; none is exact (inner sandbox off, shared CODEX_HOME)', () => {
    expect(CODEX_PERMISSIONS).toEqual({
      read: { native: 'read-only/on-request', exact: false },
      write: { native: 'workspace-write/on-request', exact: false },
      grant: { native: 'workspace-write/never', exact: false },
    });
    expect(nativeMode(codexTier('grant', exec(false)))).toBe('workspace-write/never');
  });
});
