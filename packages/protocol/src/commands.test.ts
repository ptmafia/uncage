import { describe, expect, it } from 'vitest';
import { CommandArgsSchemas } from './commands.js';

const startRun = {
  sessionId: 's1',
  runId: 'run_1',
  prompt: 'Find order 42',
  permission: 'write',
  tools: [
    {
      name: 'lookup',
      description: 'Look up an order',
      inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
      requiresConfirmation: true,
    },
    { name: 'ping', description: 'No input', inputSchema: { type: 'object' } },
  ],
};

describe('CommandArgsSchemas.startRun', () => {
  it('accepts args with tool descriptors and keeps them as sent (skills default to [])', () => {
    const r = CommandArgsSchemas.startRun.safeParse(startRun);
    expect(r.success).toBe(true);
    expect(r.data).toEqual({ ...startRun, skills: [] });
  });

  it('accepts an empty tool list and tolerates extra fields', () => {
    const r = CommandArgsSchemas.startRun.safeParse({ ...startRun, tools: [], future: 1 });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ tools: [], future: 1 });
    const t = CommandArgsSchemas.startRun.safeParse({ ...startRun, tools: [{ ...startRun.tools[0], extra: 'x' }] });
    expect(t.success).toBe(true);
  });

  it('rejects a bad tool descriptor, permission or missing tools', () => {
    for (const bad of [
      { ...startRun, tools: [{ description: 'no name', inputSchema: {} }] },
      { ...startRun, tools: [{ ...startRun.tools[0], requiresConfirmation: 'yes' }] },
      { ...startRun, permission: 'root' },
      { sessionId: 's1', runId: 'r', prompt: 'p', permission: 'read' },
    ]) {
      expect(CommandArgsSchemas.startRun.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('CommandArgsSchemas.startRun runtime and settings', () => {
  it('accepts optional runtime and settings and rejects wrong types', () => {
    const ok = { ...startRun, runtime: 'fake', settings: { model: 'x' } };
    expect(CommandArgsSchemas.startRun.safeParse(ok).data).toEqual({ ...ok, skills: [] });
    expect(CommandArgsSchemas.startRun.safeParse(startRun).success).toBe(true);
    expect(CommandArgsSchemas.startRun.safeParse({ ...startRun, runtime: 1 }).success).toBe(false);
    expect(CommandArgsSchemas.startRun.safeParse({ ...startRun, settings: 'x' }).success).toBe(false);
  });
});

describe('CommandArgsSchemas ids', () => {
  it('accept hub-style ids and refuse path-like or oversized ids', () => {
    expect(CommandArgsSchemas.startRun.safeParse({ ...startRun, runId: 'run_AbC9-x' }).success).toBe(true);
    for (const bad of ['', '..', '../../..', 'a/b', 'a\\b', '/etc', 'a.b', 'x'.repeat(129)]) {
      expect(CommandArgsSchemas.startRun.safeParse({ ...startRun, runId: bad }).success, bad).toBe(false);
      expect(CommandArgsSchemas.startRun.safeParse({ ...startRun, sessionId: bad }).success, bad).toBe(false);
      expect(CommandArgsSchemas.cancelRun.safeParse({ runId: bad }).success, bad).toBe(false);
      expect(CommandArgsSchemas.decide.safeParse({ approvalId: bad, decision: 'allow' }).success, bad).toBe(false);
      expect(CommandArgsSchemas.toolResult.safeParse({ toolCallId: bad, ok: true }).success, bad).toBe(false);
      expect(CommandArgsSchemas.createSession.safeParse({ sessionId: bad, runtime: 'x' }).success, bad).toBe(false);
      expect(CommandArgsSchemas.updateSettings.safeParse({ sessionId: bad, settings: {} }).success, bad).toBe(false);
    }
  });
});

describe('CommandArgsSchemas.grantUpdate and revoke', () => {
  it('grantUpdate takes { version, hash } and keeps unknown fields', () => {
    expect(CommandArgsSchemas.grantUpdate!.parse({ version: 2, hash: 'sha256:ab', x: 1 })).toEqual({ version: 2, hash: 'sha256:ab', x: 1 });
    expect(CommandArgsSchemas.grantUpdate!.safeParse({}).success).toBe(true);
    expect(CommandArgsSchemas.grantUpdate!.safeParse({ version: 'two' }).success).toBe(false);
  });
  it('revoke takes an optional reason', () => {
    expect(CommandArgsSchemas.revoke!.safeParse({}).success).toBe(true);
    expect(CommandArgsSchemas.revoke!.safeParse({ reason: 'user' }).success).toBe(true);
    expect(CommandArgsSchemas.revoke!.safeParse({ reason: 1 }).success).toBe(false);
  });
});

describe('startRun attachments', () => {
  const att = { fileId: 'f', name: 'n', mediaType: 'x/y', bytes: 1, sha256: 'a' };
  const parse = (v: unknown) => CommandArgsSchemas.startRun.parse(v) as { attachments?: unknown };
  it('keeps attachments, accepts their absence, drops unreadable ones', () => {
    expect(parse({ ...startRun, attachments: [att] }).attachments).toEqual([att]);
    expect(parse(startRun).attachments).toBeUndefined();
    expect(parse({ ...startRun, attachments: 'x' }).attachments).toBeUndefined();
  });
});
