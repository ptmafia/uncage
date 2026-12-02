import type { RuntimeEvent } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import error401 from './fixtures/error-401.json' with { type: 'json' };
import { createMapper, isAuthError, isResumeNotFound } from './map.js';

const T = { threadId: 'thr_1', turnId: 'turn_1' };
const started = (item: object) => ['item/started', { ...T, item, startedAtMs: 1 }] as const;
const completed = (item: object) => ['item/completed', { ...T, item, completedAtMs: 2 }] as const;
const delta = (itemId: string, d: string) => ['item/agentMessage/delta', { ...T, itemId, delta: d }] as const;
const turnDone = (status: string, error: object | null = null, id = 'turn_1') => ['turn/completed', { threadId: 'thr_1', turn: { id, status, error } }] as const;

function feed(map: ReturnType<typeof createMapper>, ...msgs: ReadonlyArray<readonly [string, unknown]>): RuntimeEvent[] {
  return msgs.flatMap(([m, p]) => map.notification(m, p));
}

const cmd = (status: string, extra: object = {}) => ({
  type: 'commandExecution',
  id: 'c1',
  command: 'ls -la',
  cwd: '/w',
  status,
  aggregatedOutput: null,
  exitCode: null,
  durationMs: null,
  ...extra,
});

describe('createMapper', () => {
  it('agent message: started on the first text, deltas, completed with the joined text', () => {
    const map = createMapper();
    const events = feed(
      map,
      started({ type: 'agentMessage', id: 'm1', text: '' }),
      delta('m1', 'Hel'),
      delta('m1', ''),
      delta('m1', 'lo'),
      completed({ type: 'agentMessage', id: 'm1', text: 'Hello' }),
    );
    expect(events).toEqual([
      { type: 'message.started', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', text: 'Hel' },
      { type: 'message.delta', messageId: 'm1', text: 'lo' },
      { type: 'message.completed', messageId: 'm1', text: 'Hello' },
    ]);
  });

  it('agent message never streamed: the completed text is streamed once; an empty one emits nothing', () => {
    const map = createMapper();
    expect(feed(map, started({ type: 'agentMessage', id: 'm1', text: '' }), completed({ type: 'agentMessage', id: 'm1', text: 'Hi' }))).toEqual([
      { type: 'message.started', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', text: 'Hi' },
      { type: 'message.completed', messageId: 'm1', text: 'Hi' },
    ]);
    expect(feed(map, started({ type: 'agentMessage', id: 'm2', text: '' }), completed({ type: 'agentMessage', id: 'm2', text: '' }))).toEqual([]);
  });

  it('command execution: shell tool with the command as title, output updates, completed / failed / declined', () => {
    const map = createMapper();
    expect(feed(map, started(cmd('inProgress')), ['item/commandExecution/outputDelta', { ...T, itemId: 'c1', delta: 'a\n' }])).toEqual([
      { type: 'tool.started', toolId: 'c1', name: 'shell', kind: 'shell', title: 'ls -la' },
      { type: 'tool.updated', toolId: 'c1', output: 'a\n' },
    ]);
    expect(feed(map, completed(cmd('completed', { aggregatedOutput: 'a\n', exitCode: 0, durationMs: 7 })))).toEqual([
      { type: 'tool.completed', toolId: 'c1', output: 'a\n', durationMs: 7 },
    ]);
    expect(feed(createMapper(), started(cmd('inProgress')), completed(cmd('failed', { exitCode: 2 })))).toContainEqual({ type: 'tool.failed', toolId: 'c1', error: 'exit 2' });
    expect(feed(createMapper(), started(cmd('inProgress')), completed(cmd('declined')))).toContainEqual({ type: 'tool.failed', toolId: 'c1', error: 'declined', declined: true });
  });

  it('a tool completed without item/started still starts first', () => {
    const events = feed(createMapper(), completed(cmd('completed', { exitCode: 0, durationMs: 1 })));
    expect(events.map((e) => e.type)).toEqual(['tool.started', 'tool.completed']);
  });

  it('file change: edit tool with the paths', () => {
    const item = { type: 'fileChange', id: 'f1', changes: [{ path: 'a.txt', kind: { type: 'add' }, diff: '' }], status: 'inProgress' };
    const map = createMapper();
    expect(feed(map, started(item))).toEqual([{ type: 'tool.started', toolId: 'f1', name: 'edit', kind: 'edit', title: 'a.txt', input: { paths: ['a.txt'] } }]);
    expect(map.tool('f1')).toEqual({ kind: 'edit', title: 'a.txt', input: { paths: ['a.txt'] } });
    expect(feed(map, completed({ ...item, status: 'completed' }))).toEqual([{ type: 'tool.completed', toolId: 'f1', durationMs: expect.any(Number) }]);
    expect(feed(createMapper(), completed({ ...item, status: 'declined' }))).toContainEqual({ type: 'tool.failed', toolId: 'f1', error: 'declined', declined: true });
  });

  it('mcp tool calls: server site → kind site named by the tool; other servers → kind mcp <server>.<tool>', () => {
    const base = { type: 'mcpToolCall', id: 'x1', tool: 'echo', status: 'inProgress', arguments: { text: 'hi' }, result: null, error: null, durationMs: null };
    const map = createMapper();
    expect(feed(map, started({ ...base, server: 'uncage_site' }))).toEqual([
      { type: 'tool.started', toolId: 'x1', name: 'echo', kind: 'site', title: 'echo', input: { text: 'hi' } },
    ]);
    expect(
      feed(map, completed({ ...base, server: 'uncage_site', status: 'completed', durationMs: 3, result: { content: [{ type: 'text', text: 'echo: hi' }], structuredContent: null, _meta: null } })),
    ).toEqual([{ type: 'tool.completed', toolId: 'x1', output: 'echo: hi', durationMs: 3 }]);
    expect(feed(createMapper(), started({ ...base, server: 'github' }))).toEqual([
      { type: 'tool.started', toolId: 'x1', name: 'github.echo', kind: 'mcp', title: 'github.echo', input: { text: 'hi' } },
    ]);
    expect(feed(createMapper(), completed({ ...base, server: 'uncage_site', status: 'failed', error: { message: 'boom' } }))).toContainEqual({
      type: 'tool.failed',
      toolId: 'x1',
      error: 'boom',
    });
  });

  it("only the run's configured site server is kind site: a user server named site, or none configured, is kind mcp", () => {
    const base = { type: 'mcpToolCall', id: 'x1', tool: 'echo', status: 'inProgress', arguments: {}, result: null, error: null, durationMs: null };
    expect(feed(createMapper(), started({ ...base, server: 'site' }))[0]).toMatchObject({ kind: 'mcp', name: 'site.echo' });
    expect(feed(createMapper({ siteServer: null }), started({ ...base, server: 'uncage_site' }))[0]).toMatchObject({ kind: 'mcp', name: 'uncage_site.echo' });
  });

  it('turn completed: run.ended completed with the last token usage and the unmapped native data', () => {
    const map = createMapper();
    const usage = { total: { totalTokens: 3 }, last: { totalTokens: 3 }, modelContextWindow: null };
    const events = feed(
      map,
      ['thread/fakeNative/updated', { ...T }],
      started({ type: 'reasoning', id: 'r1', summary: [], content: [] }),
      completed({ type: 'reasoning', id: 'r1', summary: [], content: [] }),
      ['thread/tokenUsage/updated', { ...T, tokenUsage: usage }],
      turnDone('completed'),
    );
    expect(events).toEqual([
      {
        type: 'run.ended',
        outcome: 'completed',
        extensions: { usage, unmapped: { items: { reasoning: 1 }, notifications: { 'thread/fakeNative/updated': 1 } } },
      },
    ]);
  });

  it('turn completed failed: unauthorized (or HTTP 401) → auth_required, else runtime_error', () => {
    const fail = (codexErrorInfo: unknown) => feed(createMapper(), turnDone('failed', { message: 'nope', codexErrorInfo, additionalDetails: null }))[0];
    expect(fail('unauthorized')).toMatchObject({ type: 'run.ended', outcome: 'failed', error: { code: 'auth_required', message: 'nope' } });
    expect(fail({ responseStreamConnectionFailed: { httpStatusCode: 401 } })).toMatchObject({ error: { code: 'auth_required' } });
    expect(fail('usageLimitExceeded')).toMatchObject({ error: { code: 'runtime_error' }, extensions: { codexErrorInfo: 'usageLimitExceeded' } });
  });

  it('an auth error notification (seen live: 401 with willRetry) ends the run auth_required at once; other errors wait for the turn', () => {
    const map = createMapper();
    map.turnId = 'turn_1';
    const [ended, ...rest] = feed(map, [error401.method, error401.params]);
    expect(rest).toEqual([]);
    expect(ended).toMatchObject({
      type: 'run.ended',
      outcome: 'failed',
      // The notice ("Reconnecting... 2/5") is not the reason; the details are.
      error: { code: 'auth_required', message: error401.params.error.additionalDetails },
      extensions: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } } },
    });
    const other = { ...error401.params, error: { ...error401.params.error, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } } } };
    expect(feed(createMapper(), ['error', other])).toEqual([]);
    expect(feed(createMapper(), ['error', { ...error401.params, threadId: 'thr_other' }]).length).toBe(1);
    const known = createMapper();
    known.threadId = 'thr_1';
    expect(feed(known, ['error', { ...error401.params, threadId: 'thr_other' }])).toEqual([]);
  });

  it('turn interrupted: nothing after our cancel, runtime_error otherwise; open messages are completed', () => {
    let cancelled = true;
    const map = createMapper({ cancelled: () => cancelled });
    expect(feed(map, delta('m1', 'part'), turnDone('interrupted'))).toEqual([
      { type: 'message.started', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', text: 'part' },
      { type: 'message.completed', messageId: 'm1', text: 'part' },
    ]);
    cancelled = false;
    expect(feed(map, turnDone('interrupted'))).toEqual([{ type: 'run.ended', outcome: 'failed', error: { code: 'runtime_error', message: 'Codex interrupted the turn' } }]);
  });

  it('ignores other threads and other turns once they are known', () => {
    const map = createMapper();
    map.threadId = 'thr_1';
    map.turnId = 'turn_1';
    expect(map.notification('item/agentMessage/delta', { threadId: 'thr_sub', turnId: 't', itemId: 'm', delta: 'x' })).toEqual([]);
    expect(feed(map, turnDone('completed', null, 'turn_0'))).toEqual([]);
    expect(feed(map, turnDone('completed'))).toEqual([{ type: 'run.ended', outcome: 'completed' }]);
  });

  it('helpers', () => {
    expect(isAuthError(null)).toBe(false);
    expect(isAuthError('badRequest')).toBe(false);
    expect(isResumeNotFound('thread not found: thr_x')).toBe(true);
    expect(isResumeNotFound('no rollout found for thread id thr_x')).toBe(true);
    expect(isResumeNotFound('Not initialized')).toBe(false);
    // Only a missing thread clears the stored ref, not any other "not found".
    expect(isResumeNotFound('config profile not found')).toBe(false);
    expect(isResumeNotFound('MCP server site not found')).toBe(false);
  });
});
