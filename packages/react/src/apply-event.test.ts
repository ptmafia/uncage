import type { HubEvent } from '@uncage/client';
import { describe, expect, it } from 'vitest';
import { activeRun, applyEvent, emptySessionState, markApproval } from './apply-event.js';
import type { ApprovalItem, AssistantMessageItem, SessionState, ToolItem, UserMessageItem } from './state.js';

const AT = '2026-11-19T00:00:00.000Z';
const ev = (seq: number, type: string, payload: unknown, runId?: string): HubEvent => ({
  seq,
  sessionId: 'ses_1',
  ...(runId !== undefined ? { runId } : {}),
  type,
  v: [1, 0],
  at: AT,
  payload,
});

const run = (s: SessionState, events: HubEvent[]) => events.reduce(applyEvent, s);
const fresh = () => emptySessionState('ses_1');
const queued = (seq: number, runId = 'run_1', extra: object = {}) =>
  ev(seq, 'run.queued', { run: { id: runId, state: 'queued' }, prompt: 'hi', permission: 'read', ...extra }, runId);
const item = <T>(s: SessionState, kind: string, id: string) => s.items[s.index[`${kind}:${id}`]!] as T;
const ref = { fileId: 'fil_1', name: 'output.txt', mediaType: 'text/plain', bytes: 300_000 };

describe('applyEvent: every 1.0 event type', () => {
  it('session.created and session.updated merge the session fields', () => {
    const s = run(fresh(), [
      ev(1, 'session.created', { session: { id: 'ses_1', title: 'T', machineId: 'mac_1', runtime: 'fake', status: 'pending' } }),
      ev(2, 'session.updated', { session: { id: 'ses_1', status: 'ready' } }),
      ev(3, 'session.updated', { session: { id: 'ses_1', settings: { model: 'm' } } }),
    ]);
    expect(s.session).toEqual({ id: 'ses_1', title: 'T', machineId: 'mac_1', runtime: 'fake', status: 'ready', settings: { model: 'm' } });
    expect(s.cursor).toBe(3);
  });

  it('run.queued adds the run and its user message with permission and attachments', () => {
    const att = { fileId: 'fil_a', name: 'a.png', mediaType: 'image/png', bytes: 3, sha256: 'a'.repeat(64) };
    const s = run(fresh(), [queued(1, 'run_1', { attachments: [att] })]);
    expect(s.runs.run_1).toMatchObject({ id: 'run_1', state: 'queued', prompt: 'hi', permission: 'read', attachments: [att], queuedAt: AT });
    expect(s.runOrder).toEqual(['run_1']);
    expect(s.items).toEqual([{ kind: 'user', id: 'run_1', runId: 'run_1', seq: 1, at: AT, text: 'hi', permission: 'read', attachments: [att] }]);
    expect(activeRun(s)?.id).toBe('run_1');
  });

  it('run.started, run.completed', () => {
    const s = run(fresh(), [queued(1), ev(2, 'run.started', { run: { id: 'run_1', sessionId: 'ses_1' } }, 'run_1')]);
    expect(s.runs.run_1!.state).toBe('running');
    const done = applyEvent(s, ev(3, 'run.completed', { runId: 'run_1', durationMs: 5 }, 'run_1'));
    expect(done.runs.run_1).toMatchObject({ state: 'completed', durationMs: 5, endedAt: AT });
    expect(activeRun(done)).toBeUndefined();
  });

  it('run.failed keeps the error; run.cancelled; run.incomplete keeps the reason', () => {
    const error = { code: 'runtime_error', message: 'boom' };
    expect(run(fresh(), [queued(1), ev(2, 'run.failed', { runId: 'run_1', error }, 'run_1')]).runs.run_1).toMatchObject({ state: 'failed', error });
    expect(run(fresh(), [queued(1), ev(2, 'run.cancelled', { runId: 'run_1' }, 'run_1')]).runs.run_1!.state).toBe('cancelled');
    const inc = run(fresh(), [queued(1), ev(2, 'run.incomplete', { reason: 'machine_revoked', droppedReports: 0 }, 'run_1')]);
    expect(inc.runs.run_1).toMatchObject({ state: 'incomplete', incompleteReason: 'machine_revoked' });
  });

  it('a lifecycle event without an envelope runId uses the payload', () => {
    const s = run(fresh(), [queued(1), ev(2, 'run.cancelled', { runId: 'run_1' })]);
    expect(s.runs.run_1!.state).toBe('cancelled');
  });

  it('a late event never moves an ended run back', () => {
    const s = run(fresh(), [queued(1), ev(2, 'run.cancelled', { runId: 'run_1' }, 'run_1'), ev(3, 'run.started', { run: { id: 'run_1', sessionId: 'ses_1' } }, 'run_1')]);
    expect(s.runs.run_1!.state).toBe('cancelled');
  });

  it('message.started, message.delta, message.completed', () => {
    let s = run(fresh(), [queued(1), ev(2, 'message.started', { messageId: 'm1', role: 'assistant' }, 'run_1')]);
    expect(item<AssistantMessageItem>(s, 'assistant', 'm1')).toMatchObject({ kind: 'assistant', text: '', streaming: true, seq: 2 });
    s = run(s, [ev(3, 'message.delta', { messageId: 'm1', chunkIndex: 0, text: 'Hel' }, 'run_1'), ev(4, 'message.delta', { messageId: 'm1', chunkIndex: 1, text: 'lo' }, 'run_1')]);
    expect(item<AssistantMessageItem>(s, 'assistant', 'm1').text).toBe('Hello');
    s = applyEvent(s, ev(5, 'message.completed', { messageId: 'm1', text: 'Hello!' }, 'run_1'));
    expect(item<AssistantMessageItem>(s, 'assistant', 'm1')).toMatchObject({ text: 'Hello!', streaming: false });
    expect(s.chunks.m1).toBeUndefined();
  });

  it('a message.started with role user is a user message', () => {
    const s = applyEvent(fresh(), ev(1, 'message.started', { messageId: 'u1', role: 'user' }, 'run_1'));
    expect(item<UserMessageItem>(s, 'user', 'u1')).toMatchObject({ kind: 'user', text: '' });
  });

  it('dedupes and orders user deltas, and ignores them once the user message is complete', () => {
    const s = run(fresh(), [
      ev(1, 'message.started', { messageId: 'u', role: 'user' }),
      ev(2, 'message.delta', { messageId: 'u', chunkIndex: 2, text: 'C' }),
      ev(3, 'message.delta', { messageId: 'u', chunkIndex: 0, text: 'A' }),
      ev(4, 'message.delta', { messageId: 'u', chunkIndex: 2, text: 'duplicate' }),
      ev(5, 'message.delta', { messageId: 'u', chunkIndex: 1, text: 'B' }),
    ]);
    expect(item<UserMessageItem>(s, 'user', 'u').text).toBe('ABC');
    const completed = run(s, [
      ev(6, 'message.completed', { messageId: 'u', text: 'ABC!' }),
      ev(7, 'message.delta', { messageId: 'u', chunkIndex: 3, text: 'late' }),
    ]);
    expect(item<UserMessageItem>(completed, 'user', 'u').text).toBe('ABC!');
  });

  it('out-of-order chunks are assembled by chunkIndex', () => {
    const s = run(fresh(), [
      ev(1, 'message.delta', { messageId: 'm1', chunkIndex: 1, text: 'B' }),
      ev(2, 'message.delta', { messageId: 'm1', chunkIndex: 0, text: 'A' }),
      ev(3, 'message.delta', { messageId: 'm1', chunkIndex: 2, text: 'C' }),
    ]);
    expect(item<AssistantMessageItem>(s, 'assistant', 'm1').text).toBe('ABC');
  });

  it('duplicate delta chunk ignored', () => {
    const s = run(fresh(), [
      ev(1, 'message.delta', { messageId: 'm1', chunkIndex: 0, text: 'A' }),
      ev(2, 'message.delta', { messageId: 'm1', chunkIndex: 1, text: 'B' }),
      // The same chunk reported again under a new seq (an agent retry): keyed by messageId + chunkIndex.
      ev(3, 'message.delta', { messageId: 'm1', chunkIndex: 1, text: 'B' }),
    ]);
    expect(item<AssistantMessageItem>(s, 'assistant', 'm1').text).toBe('AB');
    expect(s.cursor).toBe(3);
  });

  it('an event at or below the cursor is ignored', () => {
    const s = run(fresh(), [ev(1, 'message.delta', { messageId: 'm1', chunkIndex: 0, text: 'A' }), ev(2, 'message.delta', { messageId: 'm1', chunkIndex: 1, text: 'B' })]);
    expect(applyEvent(s, ev(2, 'message.delta', { messageId: 'm1', chunkIndex: 2, text: 'X' }))).toBe(s);
  });

  it('a delta after message.completed does not change the text', () => {
    const s = run(fresh(), [
      ev(1, 'message.completed', { messageId: 'm1', text: 'Done' }),
      ev(2, 'message.delta', { messageId: 'm1', chunkIndex: 5, text: 'late' }),
    ]);
    expect(item<AssistantMessageItem>(s, 'assistant', 'm1').text).toBe('Done');
  });

  it('tool.started, tool.updated, tool.completed', () => {
    let s = run(fresh(), [queued(1), ev(2, 'tool.started', { toolId: 't1', name: 'Bash', title: 'ls', input: { command: 'ls' } }, 'run_1')]);
    expect(item<ToolItem>(s, 'tool', 't1')).toMatchObject({ kind: 'tool', name: 'Bash', title: 'ls', input: { command: 'ls' }, status: 'running', runId: 'run_1' });
    s = run(s, [ev(3, 'tool.updated', { toolId: 't1', output: 'a' }, 'run_1'), ev(4, 'tool.updated', { toolId: 't1', output: 'b' }, 'run_1')]);
    expect(item<ToolItem>(s, 'tool', 't1').output).toBe('ab');
    s = applyEvent(s, ev(5, 'tool.completed', { toolId: 't1', output: 'final', durationMs: 3 }, 'run_1'));
    expect(item<ToolItem>(s, 'tool', 't1')).toMatchObject({ status: 'completed', output: 'final', durationMs: 3 });
  });

  it('tool.updated with replace: cumulative (ACP-style) output renders once', () => {
    let s = run(fresh(), [queued(1), ev(2, 'tool.started', { toolId: 't1', name: 'Edit' }, 'run_1')]);
    s = run(s, [
      ev(3, 'tool.updated', { toolId: 't1', output: 'a', replace: true }, 'run_1'),
      ev(4, 'tool.updated', { toolId: 't1', output: 'ab', replace: true }, 'run_1'),
    ]);
    expect(item<ToolItem>(s, 'tool', 't1').output).toBe('ab');
  });

  it('tool.failed: failed or declined', () => {
    const s = run(fresh(), [
      ev(1, 'tool.started', { toolId: 't1', name: 'Bash' }),
      ev(2, 'tool.started', { toolId: 't2', name: 'Write' }),
      ev(3, 'tool.failed', { toolId: 't1', error: 'exit 1' }),
      ev(4, 'tool.failed', { toolId: 't2', error: 'denied', declined: true }),
    ]);
    expect(item<ToolItem>(s, 'tool', 't1')).toMatchObject({ status: 'failed', error: 'exit 1' });
    expect(item<ToolItem>(s, 'tool', 't2')).toMatchObject({ status: 'declined', error: 'denied' });
  });

  it('approval.requested then approval.resolved', () => {
    let s = run(fresh(), [queued(1), ev(2, 'approval.requested', { approval: { id: 'apr_1', runId: 'run_1', title: 'Run ls?', detail: { command: 'ls' } } }, 'run_1')]);
    expect(item<ApprovalItem>(s, 'approval', 'apr_1')).toMatchObject({ kind: 'approval', title: 'Run ls?', detail: { command: 'ls' }, state: 'pending', runId: 'run_1' });
    s = applyEvent(s, ev(3, 'approval.resolved', { approval: { id: 'apr_1', runId: 'run_1', state: 'allow' }, approvalId: 'apr_1', decision: 'allow', decidedBy: 'u1' }, 'run_1'));
    expect(item<ApprovalItem>(s, 'approval', 'apr_1')).toMatchObject({ state: 'allow', decidedBy: 'u1', title: 'Run ls?' });
  });

  it('system.warning is kept as lastWarning', () => {
    const s = run(fresh(), [queued(1), ev(2, 'system.warning', { code: 'setting_reset', message: 'Model reset' }, 'run_1')]);
    expect(s.lastWarning).toEqual({ code: 'setting_reset', message: 'Model reset', runId: 'run_1' });
  });

  it('items stay in seq order across kinds', () => {
    const s = run(fresh(), [
      queued(1),
      ev(2, 'message.started', { messageId: 'm1', role: 'assistant' }, 'run_1'),
      ev(3, 'tool.started', { toolId: 't1', name: 'Bash' }, 'run_1'),
      ev(4, 'approval.requested', { approval: { id: 'apr_1', runId: 'run_1', title: 'ok?' } }, 'run_1'),
      ev(5, 'message.delta', { messageId: 'm1', chunkIndex: 0, text: 'x' }, 'run_1'),
    ]);
    expect(s.items.map((i) => `${i.kind}:${i.id}`)).toEqual(['user:run_1', 'assistant:m1', 'tool:t1', 'approval:apr_1']);
  });

  it('a run that ends settles its streaming messages, running tools and pending approvals', () => {
    const s = run(fresh(), [
      queued(1),
      ev(2, 'message.delta', { messageId: 'm1', chunkIndex: 0, text: 'x' }, 'run_1'),
      ev(3, 'tool.started', { toolId: 't1', name: 'Bash' }, 'run_1'),
      ev(4, 'approval.requested', { approval: { id: 'apr_1', runId: 'run_1', title: 'ok?' } }, 'run_1'),
      ev(5, 'run.cancelled', { runId: 'run_1' }, 'run_1'),
    ]);
    expect(item<AssistantMessageItem>(s, 'assistant', 'm1').streaming).toBe(false);
    expect(item<ToolItem>(s, 'tool', 't1').status).toBe('failed');
    expect(item<ApprovalItem>(s, 'approval', 'apr_1').state).toBe('expired');
  });
});

describe('applyEvent: I5 tolerance', () => {
  it('unknown types are ignored but advance the cursor', () => {
    const s = applyEvent(fresh(), ev(1, 'future.thing', { anything: true }));
    expect(s.items).toEqual([]);
    expect(s.cursor).toBe(1);
  });

  it('a malformed payload of a known type is ignored, never thrown', () => {
    const s = run(fresh(), [ev(1, 'message.delta', { messageId: 7 }), ev(2, 'tool.started', null), ev(3, 'run.queued', 'x')]);
    expect(s.items).toEqual([]);
    expect(s.cursor).toBe(3);
  });

  it('unknown payload fields are tolerated', () => {
    const s = applyEvent(fresh(), ev(1, 'tool.started', { toolId: 't1', name: 'Bash', futureField: { x: 1 } }));
    expect(item<ToolItem>(s, 'tool', 't1').name).toBe('Bash');
  });
});

describe('spilled fields', () => {
  it('spilled tool output exposes the file ref', () => {
    const s = run(fresh(), [
      ev(1, 'tool.started', { toolId: 't1', name: 'Bash' }),
      ev(2, 'tool.completed', { toolId: 't1', output: 'preview…', spilled: [{ field: 'output', file: ref }] }),
    ]);
    const tool = item<ToolItem>(s, 'tool', 't1');
    expect(tool.output).toBe('preview…');
    expect(tool.file).toEqual(ref);
    expect(tool.spilled).toEqual([{ field: 'output', file: ref }]);
  });

  it('a spilled message text and spilled tool input expose the file too', () => {
    const s = run(fresh(), [
      ev(1, 'message.completed', { messageId: 'm1', text: 'pre', spilled: [{ field: 'text', file: ref }] }),
      ev(2, 'tool.started', { toolId: 't1', name: 'Write', input: 'pre', spilled: [{ field: 'input', file: ref }] }),
    ]);
    expect(item<AssistantMessageItem>(s, 'assistant', 'm1').file).toEqual(ref);
    expect(item<ToolItem>(s, 'tool', 't1').file).toEqual(ref);
  });

  it('a spilled completed text does not shrink a longer streamed answer to its preview', () => {
    const s = run(fresh(), [
      ev(1, 'message.started', { messageId: 'm1', role: 'assistant' }),
      ev(2, 'message.delta', { messageId: 'm1', chunkIndex: 0, text: 'preview and ' }),
      ev(3, 'message.delta', { messageId: 'm1', chunkIndex: 1, text: 'the rest' }),
      ev(4, 'message.completed', { messageId: 'm1', text: 'preview', spilled: [{ field: 'text', file: ref }] }),
    ]);
    const m = item<AssistantMessageItem>(s, 'assistant', 'm1');
    expect(m.text).toBe('preview and the rest');
    expect(m.streaming).toBe(false);
    expect(m.file).toEqual(ref);
    // Without a spill, the completed text is authoritative.
    const t = run(fresh(), [
      ev(1, 'message.delta', { messageId: 'm2', chunkIndex: 0, text: 'draft text' }),
      ev(2, 'message.completed', { messageId: 'm2', text: 'final' }),
    ]);
    expect(item<AssistantMessageItem>(t, 'assistant', 'm2').text).toBe('final');
  });

  it('an unreadable spilled entry is dropped', () => {
    const s = applyEvent(fresh(), ev(1, 'tool.started', { toolId: 't1', name: 'Bash', spilled: [{ field: 'output', file: { fileId: 3 } }] }));
    const tool = item<ToolItem>(s, 'tool', 't1');
    expect(tool.file).toBeUndefined();
    expect(tool.spilled).toBeUndefined();
  });
});

describe('markApproval', () => {
  it('records a decision answered by the hub before its event arrives', () => {
    const s = applyEvent(fresh(), ev(1, 'approval.requested', { approval: { id: 'apr_1', title: 'ok?' } }));
    expect(item<ApprovalItem>(markApproval(s, 'apr_1', 'deny'), 'approval', 'apr_1').state).toBe('deny');
    expect(markApproval(s, 'apr_x', 'deny')).toBe(s);
  });
});
