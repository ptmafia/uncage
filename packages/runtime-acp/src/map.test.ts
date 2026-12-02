import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { MAX_EXTENSIONS_BYTES, type RuntimeEvent } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { approvalRequest, createAcpMapper, toolKind, toolOutput } from './map.js';

const mapper = (siteTools: string[] = []) => {
  let n = 0;
  return createAcpMapper({ newId: () => `id${++n}`, siteTools: new Set(siteTools) });
};
const chunk = (text: string, messageId?: string, _meta?: Record<string, unknown>): SessionUpdate => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text },
  ...(messageId && { messageId }),
  ...(_meta && { _meta }),
});
const all = (m: ReturnType<typeof mapper>, updates: SessionUpdate[]): RuntimeEvent[] => updates.flatMap((u) => m.update(u));

describe('toolKind', () => {
  it('maps every ACP kind', () => {
    expect(['read', 'search', 'edit', 'delete', 'move', 'execute', 'fetch', 'think', 'switch_mode', 'other', undefined].map((k) => toolKind(k as never))).toEqual([
      'read',
      'read',
      'edit',
      'edit',
      'edit',
      'shell',
      'network',
      'other',
      'other',
      'other',
      'other',
    ]);
    expect(toolKind('other', true)).toBe('site');
  });
});

describe('createAcpMapper', () => {
  it('a message starts at its first chunk and completes at the next non-message update or the end', () => {
    const m = mapper();
    expect(all(m, [chunk('Hel'), chunk('lo')])).toEqual([
      { type: 'message.started', messageId: 'id1' },
      { type: 'message.delta', messageId: 'id1', text: 'Hel' },
      { type: 'message.delta', messageId: 'id1', text: 'lo' },
    ]);
    expect(m.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'ls', kind: 'execute', status: 'pending', rawInput: { command: 'ls' } })).toEqual([
      { type: 'message.completed', messageId: 'id1', text: 'Hello' },
      { type: 'tool.started', toolId: 't1', name: 'ls', kind: 'shell', title: 'ls', input: { command: 'ls' } },
    ]);
    expect(all(m, [chunk('a', 'n1'), chunk('b', 'n2')]).filter((e) => e.type === 'message.completed')).toEqual([{ type: 'message.completed', messageId: 'n1', text: 'a' }]);
    expect(m.finish('end_turn')).toEqual([{ type: 'message.completed', messageId: 'n2', text: 'b' }, { type: 'run.ended', outcome: 'completed' }]);
  });

  it('tool updates: in_progress content → tool.updated, completed, failed (declined when Uncage rejected it)', () => {
    const m = mapper();
    m.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit a', kind: 'edit' });
    expect(m.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', content: [{ type: 'diff', path: '/w/a', oldText: 'x\n', newText: 'y\n' }] })).toEqual([
      { type: 'tool.updated', toolId: 't1', output: '/w/a\n-x\n+y', replace: true },
    ]);
    expect(m.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })).toEqual([{ type: 'tool.completed', toolId: 't1', output: '/w/a\n-x\n+y' }]);
    // A finished tool never reports again.
    expect(m.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed' })).toEqual([]);

    m.update({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'rm', kind: 'execute' });
    m.markDeclined('t2');
    expect(m.update({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' })).toEqual([{ type: 'tool.failed', toolId: 't2', error: 'Declined', declined: true }]);
    m.update({ sessionUpdate: 'tool_call', toolCallId: 't3', title: 'x' });
    expect(m.update({ sessionUpdate: 'tool_call_update', toolCallId: 't3', status: 'failed' })).toEqual([{ type: 'tool.failed', toolId: 't3', error: 'Tool failed' }]);
  });

  it('an opaque other tool that carries a command (Claude Code Monitor) is a shell tool', () => {
    expect(mapper(['Monitor']).update({ sessionUpdate: 'tool_call', toolCallId: 'm', title: 'Monitor', name: 'Monitor', kind: 'other', rawInput: { command: 'tail -f x' } })).toEqual([
      { type: 'tool.started', toolId: 'm', name: 'Monitor', kind: 'shell', title: 'Monitor', input: { command: 'tail -f x' } },
    ]);
  });

  it("a call of the run's site server is kind site, named by the tool", () => {
    const m = mapper(['echo']);
    expect(m.update({ sessionUpdate: 'tool_call', toolCallId: 's1', title: 'mcp__uncage_site__echo', kind: 'other' })).toEqual([
      { type: 'tool.started', toolId: 's1', name: 'echo', kind: 'site', title: 'mcp__uncage_site__echo' },
    ]);
    expect(m.update({ sessionUpdate: 'tool_call', toolCallId: 's2', title: 'mcp__other__echo', kind: 'other' })).toEqual([
      expect.objectContaining({ name: 'mcp__other__echo', kind: 'other' }),
    ]);
  });

  it('a plan is one Plan step with the checklist; a later plan opens a new step', () => {
    const m = mapper();
    const plan = (status: 'pending' | 'completed'): SessionUpdate => ({ sessionUpdate: 'plan', entries: [{ content: 'read', priority: 'high', status }] });
    expect(m.update(plan('pending'))).toEqual([{ type: 'tool.started', toolId: 'plan_id1', name: 'Plan', kind: 'other', title: 'Plan' }]);
    expect(m.update(plan('completed'))).toEqual([{ type: 'tool.updated', toolId: 'plan_id1', output: '- [x] read', replace: true }]);
    expect(m.update(chunk('ok'))[0]).toEqual({ type: 'tool.completed', toolId: 'plan_id1', output: '- [x] read' });
    m.flush();
    expect(m.update(plan('pending'))[0]).toMatchObject({ type: 'tool.started', toolId: 'plan_id3' });
  });

  it('thoughts, commands and mode updates are dropped; usage goes to run.ended; _meta goes to extensions', () => {
    const m = mapper();
    expect(
      all(m, [
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } },
        { sessionUpdate: 'available_commands_update', availableCommands: [] },
        { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
        { sessionUpdate: 'usage_update', used: 5, size: 10, _meta: { x: 1 } },
      ]),
    ).toEqual([]);
    expect(m.update(chunk('a', undefined, { vendor: { k: 1 } }))[1]).toEqual({ type: 'message.delta', messageId: 'id1', text: 'a', extensions: { vendor: { k: 1 } } });
    const big = m.update(chunk('b', undefined, { blob: 'x'.repeat(MAX_EXTENSIONS_BYTES) }));
    expect(big).toEqual([expect.objectContaining({ type: 'warning', code: 'extensions_dropped' }), { type: 'message.delta', messageId: 'id1', text: 'b' }]);
    expect(m.finish('end_turn').at(-1)).toEqual({ type: 'run.ended', outcome: 'completed', extensions: { usage: { used: 5, size: 10 } } });
  });

  it('stop reasons: limits and refusal warn then complete; cancelled ends nothing', () => {
    for (const r of ['max_tokens', 'max_turn_requests', 'refusal'] as const) {
      expect(mapper().finish(r)).toEqual([expect.objectContaining({ type: 'warning', code: `acp_${r}` }), { type: 'run.ended', outcome: 'completed' }]);
    }
    expect(mapper().finish('cancelled')).toEqual([]);
  });
});

describe('approvalRequest and toolOutput', () => {
  it('takes fields from the request, falling back to what the tool call said', () => {
    expect(approvalRequest({ toolCallId: 't', kind: 'edit' }, { title: 'Write a', kind: 'edit', input: { file_path: '/w/a' }, site: false })).toEqual({
      toolId: 't',
      kind: 'edit',
      title: 'Write a',
      path: '/w/a',
      extensions: { acpKind: 'edit' },
    });
    expect(approvalRequest({ toolCallId: 't', title: 'git', kind: 'execute', rawInput: { command: ['git', 'status'] } }, undefined)).toMatchObject({ command: 'git status' });
  });

  it('flattens content, resources and diffs; ignores terminals', () => {
    expect(toolOutput([{ type: 'content', content: { type: 'text', text: 'a' } }, { type: 'terminal', terminalId: 't' }, { type: 'content', content: { type: 'resource_link', uri: 'file:///x', name: 'x' } }])).toBe(
      'a\nfile:///x',
    );
    expect(toolOutput([])).toBeUndefined();
  });
});
