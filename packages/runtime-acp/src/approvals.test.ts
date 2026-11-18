import type { PermissionOption, RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { permissionDecision, toPermissionResponse } from './approvals.js';
import { acpTier } from './tiers.js';

const options: PermissionOption[] = [
  { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Always', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  { optionId: 'reject-always', name: 'Never', kind: 'reject_always' },
];
const req = (toolCall: Partial<RequestPermissionRequest['toolCall']>, opts = options): RequestPermissionRequest => ({
  sessionId: 's',
  toolCall: { toolCallId: 'c1', ...toolCall },
  options: opts,
});
const MODES = ['default', 'acceptEdits', 'plan'];
const write = { tier: acpTier('write', MODES), siteTools: new Set(['echo']) };
const read = { tier: acpTier('read', MODES), siteTools: new Set(['echo']) };

describe('permissionDecision', () => {
  it('asks the host for a command with its command', () => {
    expect(permissionDecision(req({ title: 'npm test', kind: 'execute', rawInput: { command: 'npm test' } }), write)).toEqual({
      ask: { toolId: 'c1', kind: 'shell', title: 'npm test', command: 'npm test', extensions: { acpKind: 'execute' } },
    });
    expect(permissionDecision(req({ title: 'Fetch', kind: 'fetch', rawInput: { url: 'https://x.dev/a' } }), write)).toMatchObject({
      ask: { kind: 'network', description: 'https://x.dev/a' },
    });
  });

  it('write allows edit / delete / move without asking; read rejects them and commands without asking', () => {
    for (const kind of ['edit', 'delete', 'move'] as const) {
      expect(permissionDecision(req({ kind }), write)).toEqual({ auto: 'allow' });
      expect(permissionDecision(req({ kind }), read)).toEqual({ auto: 'reject' });
    }
    expect(permissionDecision(req({ kind: 'execute' }), read)).toEqual({ auto: 'reject' });
    expect(permissionDecision(req({ kind: 'read', title: 'Read a', locations: [{ path: '/w/a' }] }), read)).toEqual({
      ask: { toolId: 'c1', kind: 'read', title: 'Read a', path: '/w/a', extensions: { acpKind: 'read' } },
    });
  });

  it("the run's site tools are allowed without asking (the host guards the call); a native kind of the same name is not", () => {
    expect(permissionDecision(req({ title: 'mcp__uncage_site__echo', kind: 'other' }), read)).toEqual({ auto: 'allow' });
    expect(permissionDecision(req({ name: 'echo' }), write)).toEqual({ auto: 'allow' });
    expect(permissionDecision(req({ title: 'mcp__uncage_site__echo', kind: 'execute' }), write)).toMatchObject({ ask: { kind: 'shell' } });
    expect(permissionDecision(req({ title: 'mcp__uncage_site__other' }), write)).toMatchObject({ ask: { kind: 'other' } });
    expect(permissionDecision(req({ title: 'mcp__uncage_site__echo' }), { ...write, siteTools: new Set() })).toMatchObject({ ask: {} });
  });

  it('a request without an allow_once option is cancelled', () => {
    expect(permissionDecision(req({ kind: 'edit' }, options.filter((o) => o.kind !== 'allow_once')), write)).toMatchObject({ cancel: expect.any(String) });
  });
});

describe('toPermissionResponse', () => {
  it('picks only "once" options; cancelled otherwise', () => {
    expect(toPermissionResponse('allow', options)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
    expect(toPermissionResponse('reject', options)).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
    expect(toPermissionResponse('cancelled', options)).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(toPermissionResponse('reject', options.filter((o) => o.kind !== 'reject_once'))).toEqual({ outcome: { outcome: 'cancelled' } });
  });
});
