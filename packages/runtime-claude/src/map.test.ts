import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { MAX_EXTENSIONS_BYTES, RuntimeEventSchema, type RuntimeEvent } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import executionError from './fixtures/execution-error.json' with { type: 'json' };
import toolError from './fixtures/tool-error.json' with { type: 'json' };
import unknown from './fixtures/unknown.json' with { type: 'json' };
import { claudeKind, createMapper, withExtensions, type MapperOptions } from './map.js';
import { DENIED_MESSAGE } from './runtime.js';
import { FIXTURES, fixture } from './test-utils.js';

const mapAll = (messages: SDKMessage[], o?: MapperOptions): RuntimeEvent[] => {
  const map = createMapper(o);
  const events = messages.flatMap((m) => map(m));
  for (const e of events) expect(RuntimeEventSchema.safeParse(e).success).toBe(true);
  return events;
};

describe('createMapper', () => {
  it('init → session.ref', () => {
    const events = mapAll(FIXTURES.text);
    const sessions = events.filter((e) => e.type === 'session.ref');
    expect(sessions).toEqual([{ type: 'session.ref', ref: '5f1c2b9e-8a3d-4c7e-9b1a-2d6f0e4c8a17' }]);
  });

  it('emits session.ref only once per run', () => {
    const init = FIXTURES.text.find((m) => m.type === 'system' && m.subtype === 'init')!;
    expect(mapAll([init, init]).filter((e) => e.type === 'session.ref')).toHaveLength(1);
  });

  it('text deltas concatenate', () => {
    const events = mapAll(FIXTURES.text);
    expect(events).toEqual([
      { type: 'session.ref', ref: '5f1c2b9e-8a3d-4c7e-9b1a-2d6f0e4c8a17' },
      { type: 'message.started', messageId: 'msg_01Text' },
      { type: 'message.delta', messageId: 'msg_01Text', text: 'Hello' },
      { type: 'message.delta', messageId: 'msg_01Text', text: ', ' },
      { type: 'message.delta', messageId: 'msg_01Text', text: 'world!' },
      { type: 'message.completed', messageId: 'msg_01Text', text: 'Hello, world!' },
      {
        type: 'run.ended',
        outcome: 'completed',
        extensions: { usage: expect.objectContaining({ input_tokens: expect.any(Number) }), totalCostUsd: expect.any(Number), numTurns: 1 },
      },
    ]);
  });

  it('tool_use/tool_result pair → started/completed same toolId', () => {
    const events = mapAll(FIXTURES.toolWrite);
    const started = events.find((e) => e.type === 'tool.started');
    const completed = events.find((e) => e.type === 'tool.completed');
    expect(started).toMatchObject({
      toolId: 'toolu_01WriteHello',
      name: 'Write',
      title: '/tmp/uncage-fixture/hello.txt',
      kind: 'edit',
      input: { file_path: '/tmp/uncage-fixture/hello.txt', content: 'hi' },
    });
    expect(completed).toMatchObject({
      toolId: 'toolu_01WriteHello',
      output: 'File created successfully at: /tmp/uncage-fixture/hello.txt',
    });
    // The tool-only turn (msg_01Tool) emits no message events; the thinking + text turn does.
    expect(events.filter((e) => e.type.startsWith('message.'))).toEqual([
      { type: 'message.started', messageId: 'msg_02Done' },
      { type: 'message.delta', messageId: 'msg_02Done', text: 'Created ' },
      { type: 'message.delta', messageId: 'msg_02Done', text: 'hello.txt.' },
      { type: 'message.completed', messageId: 'msg_02Done', text: 'Created hello.txt.' },
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'run.ended', outcome: 'completed' });
  });

  it('is_error result → tool.failed', () => {
    const events = mapAll(fixture(toolError));
    expect(events.find((e) => e.type === 'tool.started')).toMatchObject({
      toolId: 'toolu_01BashFail',
      title: 'cat missing.txt',
      kind: 'shell',
    });
    expect(events.find((e) => e.type === 'tool.failed')).toEqual({
      type: 'tool.failed',
      toolId: 'toolu_01BashFail',
      error: 'cat: missing.txt: No such file or directory\nExit code 1',
    });
    expect(events.some((e) => e.type === 'tool.completed')).toBe(false);
  });

  it('a failed result of a tool the adapter denied → tool.failed declined', () => {
    const denied = (content: string): SDKMessage[] =>
      FIXTURES.toolWrite.map((m) =>
        m.type === 'user'
          ? ({
              ...m,
              message: {
                ...m.message,
                content: [{ type: 'tool_result', tool_use_id: 'toolu_01WriteHello', content, is_error: true }],
              },
            } as SDKMessage)
          : m,
      );
    const failed = (events: RuntimeEvent[]) => events.find((e) => e.type === 'tool.failed');
    const ours = { denied: new Set(['toolu_01WriteHello']) };
    expect(failed(mapAll(denied(DENIED_MESSAGE), ours))).toMatchObject({ declined: true });
    expect(failed(mapAll(denied('Not in this repo'), ours))).toMatchObject({ declined: true });
    expect(failed(mapAll(denied('Permission to use Write has been denied.')))).not.toHaveProperty('declined');
  });

  it('a failing tool we never denied is not declined, even if its output looks like a deny', () => {
    const events = mapAll(
      fixture(toolError).map((m) =>
        m.type === 'user'
          ? ({
              ...m,
              message: {
                ...m.message,
                content: [{ type: 'tool_result', tool_use_id: 'toolu_01BashFail', content: 'Run cancelled.', is_error: true }],
              },
            } as SDKMessage)
          : m,
      ),
      { denied: new Set(['toolu_other']) },
    );
    expect(events.find((e) => e.type === 'tool.failed')).not.toHaveProperty('declined');
  });

  it('tool-only and thinking-only turns emit no message events', () => {
    const all = FIXTURES.toolWrite;
    const isStream = (m: SDKMessage, type: string) => m.type === 'stream_event' && m.event.type === type;
    // Turn 1: message_start … tool_use … message_stop.
    const toolTurn = all.slice(all.findIndex((m) => isStream(m, 'message_start')), all.findIndex((m) => isStream(m, 'message_stop')) + 1);
    expect(toolTurn.some((m) => m.type === 'assistant')).toBe(true);
    // Turn 2 without its text block: message_start, thinking block, message_delta, message_stop.
    const second = all.slice(all.findLastIndex((m) => isStream(m, 'message_start')));
    const textBlock = (m: SDKMessage) =>
      (m.type === 'assistant' && m.message.content[0]?.type === 'text') ||
      (m.type === 'stream_event' && 'index' in m.event && m.event.index === 1);
    const thinkingTurn = second.filter((m) => !textBlock(m));
    for (const turn of [toolTurn, thinkingTurn]) {
      expect(mapAll(turn).filter((e) => e.type.startsWith('message.'))).toEqual([]);
    }
  });

  it('a second message_start before message_stop completes the first message', () => {
    const stream = FIXTURES.text.filter((m) => m.type === 'stream_event');
    const start = stream.find((m) => m.type === 'stream_event' && m.event.type === 'message_start')!;
    const retryStart = JSON.parse(JSON.stringify(start).replace('msg_01Text', 'msg_02Retry')) as SDKMessage;
    const deltas = stream.filter((m) => m.type === 'stream_event' && m.event.type === 'content_block_delta');
    const stop = stream.filter((m) => m.type === 'stream_event' && m.event.type === 'message_stop');
    const events = mapAll([start, deltas[0]!, retryStart, ...deltas, ...stop]);
    expect(events).toEqual([
      { type: 'message.started', messageId: 'msg_01Text' },
      { type: 'message.delta', messageId: 'msg_01Text', text: 'Hello' },
      { type: 'message.completed', messageId: 'msg_01Text', text: 'Hello' },
      { type: 'message.started', messageId: 'msg_02Retry' },
      { type: 'message.delta', messageId: 'msg_02Retry', text: 'Hello' },
      { type: 'message.delta', messageId: 'msg_02Retry', text: ', ' },
      { type: 'message.delta', messageId: 'msg_02Retry', text: 'world!' },
      { type: 'message.completed', messageId: 'msg_02Retry', text: 'Hello, world!' },
    ]);
  });

  it('long Bash commands are truncated to 80 chars in the title', () => {
    const cmd = 'echo ' + 'x'.repeat(200);
    const msgs = fixture(toolError).map((m) =>
      m.type === 'assistant'
        ? ({
            ...m,
            message: { ...m.message, content: [{ type: 'tool_use', id: 'toolu_long', name: 'Bash', input: { command: cmd } }] },
          } as SDKMessage)
        : m,
    );
    const started = mapAll(msgs).find((e) => e.type === 'tool.started');
    expect(started).toMatchObject({ title: cmd.slice(0, 80) });
  });

  it('auth error → run.ended failed auth_required', () => {
    const events = mapAll(FIXTURES.authError);
    expect(events.at(-1)).toMatchObject({
      type: 'run.ended',
      outcome: 'failed',
      error: { code: 'auth_required', message: 'Not logged in · Please run /login' },
    });
    expect(events.filter((e) => e.type === 'run.ended')).toHaveLength(1);
  });

  it('result error subtype → run.ended failed runtime_error', () => {
    const last = mapAll(fixture(executionError)).at(-1);
    expect(last).toMatchObject({ type: 'run.ended', outcome: 'failed', error: { code: 'runtime_error', message: 'Claude Code process exited with code 1' } });
  });

  it('a missing conversation is native_session_lost only while resuming', () => {
    expect(mapAll(FIXTURES.resumeMissing, { resuming: true }).at(-1)).toMatchObject({
      type: 'run.ended',
      outcome: 'failed',
      error: { code: 'native_session_lost', message: expect.stringMatching(/No conversation found/) },
    });
    expect(mapAll(FIXTURES.resumeMissing).at(-1)).toMatchObject({ outcome: 'failed', error: { code: 'runtime_error' } });
  });

  it('site tools: kind site, name without the mcp__site__ prefix; other MCP tools: kind mcp', () => {
    const withTool = (name: string) =>
      fixture(toolError).map((m) =>
        m.type === 'assistant' ? ({ ...m, message: { ...m.message, content: [{ type: 'tool_use', id: 'toolu_s', name, input: { a: 1 } }] } } as SDKMessage) : m,
      );
    expect(mapAll(withTool('mcp__site__lookup')).find((e) => e.type === 'tool.started')).toMatchObject({ name: 'lookup', kind: 'site', title: 'lookup' });
    expect(mapAll(withTool('mcp__github__issue')).find((e) => e.type === 'tool.started')).toMatchObject({ name: 'mcp__github__issue', kind: 'mcp' });
  });

  it('oversized extensions are dropped with a warning', () => {
    const big = { blob: 'x'.repeat(MAX_EXTENSIONS_BYTES) };
    const out = withExtensions({ type: 'run.ended', outcome: 'completed' }, big);
    expect(out).toEqual([expect.objectContaining({ type: 'warning', code: 'extensions_dropped' }), { type: 'run.ended', outcome: 'completed' }]);
    expect(withExtensions({ type: 'run.ended', outcome: 'completed' }, { a: 1 })).toEqual([{ type: 'run.ended', outcome: 'completed', extensions: { a: 1 } }]);
  });

  it('unknown message types ignored', () => {
    expect(mapAll(fixture(unknown))).toEqual([]);
  });

  it('subagent stream events do not interleave with the main message', () => {
    const sub = FIXTURES.text
      .filter((m) => m.type === 'stream_event')
      .map((m) => ({ ...m, parent_tool_use_id: 'toolu_task' }) as SDKMessage);
    expect(mapAll(sub)).toEqual([]);
  });
});

describe('claudeKind', () => {
  it.each([
    ['Bash', 'shell'],
    ['PowerShell', 'shell'],
    ['Write', 'edit'],
    ['Edit', 'edit'],
    ['NotebookEdit', 'edit'],
    ['Read', 'read'],
    ['Glob', 'read'],
    ['Grep', 'read'],
    ['WebFetch', 'network'],
    ['WebSearch', 'network'],
    ['mcp__site__echo', 'site'],
    ['mcp__github__create_issue', 'mcp'],
    ['Task', 'other'],
    ['Skill', 'other'],
  ])('%s → %s', (tool, kind) => {
    expect(claudeKind(tool)).toBe(kind);
  });
});
