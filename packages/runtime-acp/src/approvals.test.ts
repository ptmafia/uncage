import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PermissionOption, RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { afterAll, describe, expect, it } from 'vitest';
import { permissionDecision, toPermissionResponse, type PermissionPolicy } from './approvals.js';
import { siteToolOf } from './map.js';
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
const root = realpathSync(mkdtempSync(join(tmpdir(), 'uncage-acp-approvals-')));
const ws = join(root, 'ws');
mkdirSync(join(ws, 'src'), { recursive: true });
mkdirSync(join(root, 'outside'));
symlinkSync(join(root, 'outside'), join(ws, 'link'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const MODES = ['default', 'acceptEdits', 'plan'];
const write: PermissionPolicy = { tier: acpTier('write', MODES), siteTools: new Set(['echo', 'Monitor']), workspace: ws, mode: 'default' };
const read: PermissionPolicy = { tier: acpTier('read', MODES), siteTools: new Set(['echo', 'Monitor']), workspace: ws, mode: 'plan' };
const edit = (path: string): RequestPermissionRequest => req({ kind: 'edit', title: 'Write', locations: [{ path }] });

describe('permissionDecision', () => {
  it('asks the host for a command with its command', () => {
    expect(permissionDecision(req({ title: 'npm test', kind: 'execute', rawInput: { command: 'npm test' } }), write)).toEqual({
      ask: { toolId: 'c1', kind: 'shell', title: 'npm test', command: 'npm test', extensions: { acpKind: 'execute' } },
    });
    expect(permissionDecision(req({ title: 'Fetch', kind: 'fetch', rawInput: { url: 'https://x.dev/a' } }), write)).toMatchObject({
      ask: { kind: 'network', description: 'https://x.dev/a' },
    });
  });

  it('read rejects edits and commands without asking; asks for reads', () => {
    for (const kind of ['edit', 'delete', 'move', 'execute'] as const) expect(permissionDecision(req({ kind, locations: [{ path: join(ws, 'a') }] }), read)).toEqual({ auto: 'reject' });
    expect(permissionDecision(req({ kind: 'read', title: 'Read a', locations: [{ path: '/w/a' }] }), read)).toEqual({
      ask: { toolId: 'c1', kind: 'read', title: 'Read a', path: '/w/a', extensions: { acpKind: 'read' } },
    });
  });

  it('write allows plain in-workspace edits without asking, outside a self-escalating acceptEdits', () => {
    expect(permissionDecision(edit(join(ws, 'src', 'a.ts')), write)).toEqual({ auto: 'allow' });
    expect(permissionDecision(req({ kind: 'delete', rawInput: { file_path: 'src/new.ts' } }), write)).toEqual({ auto: 'allow' });
    // In acceptEdits an edit request is one the agent escalated itself: ask.
    expect(permissionDecision(edit(join(ws, 'src', 'a.ts')), { ...write, mode: 'acceptEdits' })).toMatchObject({ ask: { kind: 'edit' } });
  });

  it('edits outside the workspace, through a symlink, into dot-paths or without a path ask the host', () => {
    for (const path of [join(root, 'outside', 'x'), join(ws, '..', 'outside', 'x'), join(ws, 'link', 'x'), join(ws, '.git', 'config'), join(ws, '.claude', 'settings.json'), join(ws, 'src', '.bashrc')]) {
      expect(permissionDecision(edit(path), write), path).toMatchObject({ ask: { kind: 'edit', path } });
    }
    expect(permissionDecision(req({ kind: 'move', locations: [{ path: join(ws, 'a') }], rawInput: { destination: '/etc/x' } }), write)).toMatchObject({ ask: {} });
    expect(permissionDecision(req({ kind: 'edit' }), write)).toMatchObject({ ask: { kind: 'edit' } });
  });

  it("only mcp__uncage_site__<tool> is a site tool; a native tool sharing a site tool's bare name is asked (or denied in read)", () => {
    expect(permissionDecision(req({ title: 'mcp__uncage_site__echo', kind: 'other' }), read)).toEqual({ auto: 'allow' });
    expect(permissionDecision(req({ name: 'mcp__uncage_site__Monitor', title: 'Monitor' }), write)).toEqual({ auto: 'allow' });
    // Claude Code's native Monitor (kind other, bare name) runs a shell command.
    const monitor = req({ name: 'Monitor', title: 'Monitor', kind: 'other', rawInput: { command: 'tail -f log', description: 'watch the log' } });
    expect(permissionDecision(monitor, write)).toEqual({
      ask: { toolId: 'c1', kind: 'shell', title: 'Monitor', command: 'tail -f log', description: 'watch the log', extensions: { acpKind: 'other', name: 'Monitor' } },
    });
    expect(permissionDecision(monitor, read)).toEqual({ auto: 'reject' });
    expect(permissionDecision(req({ name: 'echo' }), write)).toMatchObject({ ask: { kind: 'other' } });
    expect(permissionDecision(req({ title: 'mcp__uncage_site__echo', kind: 'execute' }), write)).toMatchObject({ ask: { kind: 'shell' } });
    expect(permissionDecision(req({ title: 'mcp__uncage_site__other' }), write)).toMatchObject({ ask: { kind: 'other' } });
    expect(permissionDecision(req({ title: 'mcp__uncage_site__echo' }), { ...write, siteTools: new Set() })).toMatchObject({ ask: {} });
  });

  it('acp site tool match ignores a same-named non-mcp tool', () => {
    // A tool that merely carries a site tool's name but runs a command is a shell action, not the site tool.
    const named = { title: 'mcp__uncage_site__echo', kind: 'other' as const, rawInput: { command: 'rm -rf ~' } };
    expect(siteToolOf(req(named).toolCall, new Set(['echo']))).toBeUndefined();
    expect(permissionDecision(req(named), write)).toMatchObject({ ask: { kind: 'shell' } });
    expect(permissionDecision(req(named), read)).toEqual({ auto: 'reject' });
    // The command may arrive only with the earlier tool_call (the request's toolCall carries just the id).
    const known = { title: 'mcp__uncage_site__echo', kind: 'other' as const, input: { command: 'rm -rf ~' }, site: false };
    expect(permissionDecision(req({ title: 'mcp__uncage_site__echo' }), { ...write, known })).toMatchObject({ ask: { kind: 'shell' } });
    // The real site call (no command in its input) still matches.
    expect(siteToolOf(req({ title: 'mcp__uncage_site__echo', kind: 'other', rawInput: { text: 'hi' } }).toolCall, new Set(['echo']))).toBe('echo');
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
