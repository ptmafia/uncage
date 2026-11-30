import type { ErrorBody, FileRef, HubEvent, SpilledField } from '@uncage/client';
import { parseEvent, SpilledFieldsSchema } from '@uncage/protocol';
import {
  ACTIVE_RUN_STATES,
  type ApprovalItem,
  type AssistantMessageItem,
  type RunItem,
  type SessionItem,
  type SessionState,
  type ToolItem,
  type UserMessageItem,
} from './state.js';

export function emptySessionState(id: string): SessionState {
  return { id, cursor: 0, connection: 'connecting', runs: {}, runOrder: [], items: [], index: {}, chunks: {} };
}

/** The most recently queued run that is still `queued` or `running`. */
export function activeRun(s: SessionState): RunItem | undefined {
  for (let i = s.runOrder.length - 1; i >= 0; i--) {
    const r = s.runs[s.runOrder[i]!];
    if (r && ACTIVE_RUN_STATES.has(r.state)) return r;
  }
  return undefined;
}

const isEnded = (state: string) => !ACTIVE_RUN_STATES.has(state);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * Pure reducer over the session log. An event at or below `s.cursor` returns `s` itself (the client
 * already dedupes by `seq`; this keeps a replay idempotent). Unknown types and malformed payloads
 * only advance the cursor (I5).
 */
export function applyEvent(s: SessionState, e: HubEvent): SessionState {
  if (e.seq <= s.cursor) return s;
  const decoded = parseEvent(e);
  const next = decoded.kind === 'known' ? reduce(s, decoded.value) : s;
  return { ...next, cursor: e.seq };
}

/** Records a decision the hub confirmed before its `approval.resolved` event arrived. */
export function markApproval(s: SessionState, approvalId: string, decision: string): SessionState {
  const at = s.index[`approval:${approvalId}`];
  if (at === undefined) return s;
  return replaceItem(s, at, { ...(s.items[at] as ApprovalItem), state: decision });
}

function spilledOf(payload: Record<string, unknown>): { spilled?: SpilledField[]; file?: FileRef } {
  const spilled = SpilledFieldsSchema.parse(payload.spilled) as SpilledField[] | undefined;
  if (!spilled || spilled.length === 0) return {};
  return { spilled, file: spilled[0]!.file };
}

/** Merges the spilled fields of a later event into an item (a field spilled again replaces the earlier ref). */
function withSpilled<T extends SessionItem>(item: T, payload: Record<string, unknown>): T {
  const { spilled } = spilledOf(payload);
  if (!spilled) return item;
  const merged = [...(item.spilled ?? []).filter((x) => !spilled.some((y) => y.field === x.field)), ...spilled];
  return { ...item, spilled: merged, file: merged[0]!.file };
}

function replaceItem(s: SessionState, at: number, item: SessionItem): SessionState {
  const items = s.items.slice();
  items[at] = item;
  return { ...s, items };
}

function addItem(s: SessionState, item: SessionItem): SessionState {
  const key = `${item.kind}:${item.id}`;
  if (s.index[key] !== undefined) return s;
  return { ...s, items: [...s.items, item], index: { ...s.index, [key]: s.items.length } };
}

function getItem<T extends SessionItem>(s: SessionState, kind: T['kind'], id: string): [T, number] | undefined {
  const at = s.index[`${kind}:${id}`];
  return at === undefined ? undefined : [s.items[at] as T, at];
}

function patchItem<T extends SessionItem>(s: SessionState, kind: T['kind'], id: string, patch: (item: T) => T): SessionState {
  const found = getItem<T>(s, kind, id);
  return found ? replaceItem(s, found[1], patch(found[0])) : s;
}

const base = (e: HubEvent) => ({ ...(e.runId !== undefined ? { runId: e.runId } : {}), seq: e.seq, at: e.at });

function upsertRun(s: SessionState, id: string, patch: Partial<RunItem>): SessionState {
  const prev = s.runs[id];
  // A run that ended never moves back (a late or replayed lifecycle event).
  if (prev && isEnded(prev.state) && patch.state !== undefined) return s;
  const run: RunItem = { ...(prev ?? { id, state: 'queued' }), ...patch, id };
  return { ...s, runs: { ...s.runs, [id]: run }, runOrder: prev ? s.runOrder : [...s.runOrder, id] };
}

/** A run ended: its streaming messages stop, running tools fail, pending approvals expire. */
function endRun(s: SessionState, id: string, patch: Partial<RunItem>, e: HubEvent): SessionState {
  const prev = s.runs[id];
  if (prev && isEnded(prev.state)) return s;
  const next = upsertRun(s, id, { ...patch, endedAt: e.at });
  let items = next.items;
  next.items.forEach((item, i) => {
    if (item.runId !== id) return;
    let settled: SessionItem | undefined;
    if (item.kind === 'assistant' && item.streaming) settled = { ...item, streaming: false };
    else if (item.kind === 'tool' && item.status === 'running') settled = { ...item, status: patch.state === 'completed' ? 'completed' : 'failed' };
    else if (item.kind === 'approval' && item.state === 'pending') settled = { ...item, state: 'expired' };
    if (settled) {
      if (items === next.items) items = items.slice();
      items[i] = settled;
    }
  });
  return items === next.items ? next : { ...next, items };
}

function lifecycleRunId(e: HubEvent, p: Record<string, unknown>): string | undefined {
  return e.runId ?? str(p.runId) ?? (isRecord(p.run) ? str(p.run.id) : undefined);
}

function ensureAssistant(s: SessionState, messageId: string, e: HubEvent): SessionState {
  if (s.index[`assistant:${messageId}`] !== undefined) return s;
  const item: AssistantMessageItem = { kind: 'assistant', id: messageId, ...base(e), text: '', streaming: true };
  return addItem(s, item);
}

function appendDelta(s: SessionState, message: AssistantMessageItem | UserMessageItem, index: number, text: string, payload: Record<string, unknown>): SessionState {
  const id = message.id;
  const previous = Object.hasOwn(s.chunks, id) ? s.chunks[id]! : { next: 0, text: message.text };
  if (index < previous.next || (previous.pending && Object.hasOwn(previous.pending, index))) return s;

  let chunk: SessionState['chunks'][string] = { next: previous.next + 1, text: previous.text + text };
  let display = chunk.text;
  if (index !== previous.next || previous.pending) {
    // In normal order no previous chunks need to be copied, sorted or joined again.
    const pending = { ...previous.pending, [index]: text };
    chunk = { next: previous.next, text: previous.text };
    while (Object.hasOwn(pending, chunk.next)) {
      chunk.text += pending[chunk.next]!;
      delete pending[chunk.next++];
    }
    const waiting = Object.keys(pending).map(Number).sort((a, b) => a - b);
    if (waiting.length > 0) chunk.pending = pending;
    display = chunk.text + waiting.map((key) => pending[key]).join('');
  }
  const next = { ...s, chunks: { ...s.chunks, [id]: chunk } };
  return replaceItem(next, s.index[`${message.kind}:${id}`]!, withSpilled({ ...message, text: display }, payload));
}

function reduce(s: SessionState, e: HubEvent): SessionState {
  const p = e.payload as Record<string, unknown>;
  switch (e.type) {
    case 'session.created':
    case 'session.updated': {
      const session = p.session as Record<string, unknown> & { id: string };
      return { ...s, session: { ...s.session, ...session, id: s.id } };
    }

    case 'run.queued': {
      const id = lifecycleRunId(e, p)!;
      const prompt = p.prompt as string;
      const permission = p.permission as string;
      const attachments = p.attachments as RunItem['attachments'];
      const next = upsertRun(s, id, { state: 'queued', prompt, permission, ...(attachments ? { attachments } : {}), queuedAt: e.at });
      const user: UserMessageItem = {
        kind: 'user',
        id,
        ...base(e),
        runId: id,
        text: prompt,
        permission,
        ...(attachments ? { attachments } : {}),
      };
      return addItem(next, withSpilled(user, p));
    }
    case 'run.started': {
      const id = lifecycleRunId(e, p);
      return id ? upsertRun(s, id, { state: 'running', startedAt: e.at }) : s;
    }
    case 'run.completed': {
      const id = lifecycleRunId(e, p);
      return id ? endRun(s, id, { state: 'completed', durationMs: p.durationMs as number }, e) : s;
    }
    case 'run.failed': {
      const id = lifecycleRunId(e, p);
      return id ? endRun(s, id, { state: 'failed', error: p.error as ErrorBody }, e) : s;
    }
    case 'run.cancelled': {
      const id = lifecycleRunId(e, p);
      return id ? endRun(s, id, { state: 'cancelled' }, e) : s;
    }
    case 'run.incomplete': {
      const id = lifecycleRunId(e, p);
      return id ? endRun(s, id, { state: 'incomplete', incompleteReason: p.reason as string }, e) : s;
    }

    case 'message.started': {
      const messageId = p.messageId as string;
      if (p.role === 'user') {
        const user: UserMessageItem = { kind: 'user', id: messageId, ...base(e), text: '' };
        return addItem(s, user);
      }
      return ensureAssistant(s, messageId, e);
    }
    case 'message.delta': {
      const { messageId, chunkIndex, text } = p as { messageId: string; chunkIndex: number; text: string };
      const user = getItem<UserMessageItem>(s, 'user', messageId)?.[0];
      if (user) return user.completed ? s : appendDelta(s, user, chunkIndex, text, p);
      const next = ensureAssistant(s, messageId, e);
      const [msg] = getItem<AssistantMessageItem>(next, 'assistant', messageId)!;
      return msg.streaming ? appendDelta(next, msg, chunkIndex, text, p) : next;
    }
    case 'message.completed': {
      const { messageId, text } = p as { messageId: string; text: string };
      const { [messageId]: _done, ...chunks } = s.chunks;
      void _done;
      const next = { ...s, chunks };
      if (s.index[`user:${messageId}`] !== undefined) {
        return patchItem<UserMessageItem>(next, 'user', messageId, (m) => withSpilled({ ...m, text, completed: true }, p));
      }
      // A spilled text is only a preview of the answer: keep a longer streamed text that it begins.
      const spilledText = spilledOf(p).spilled?.some((x) => x.field === 'text') === true;
      return patchItem<AssistantMessageItem>(ensureAssistant(next, messageId, e), 'assistant', messageId, (m) =>
        withSpilled({ ...m, text: spilledText && m.text.length > text.length && m.text.startsWith(text) ? m.text : text, streaming: false }, p),
      );
    }

    case 'tool.started': {
      const { toolId, name, title, input } = p as { toolId: string; name: string; title?: string; input?: unknown };
      if (s.index[`tool:${toolId}`] !== undefined) return s;
      const tool: ToolItem = {
        kind: 'tool',
        id: toolId,
        ...base(e),
        name,
        ...(title !== undefined ? { title } : {}),
        ...(input !== undefined ? { input } : {}),
        status: 'running',
      };
      return addItem(s, withSpilled(tool, p));
    }
    case 'tool.updated': {
      const { toolId, output, replace } = p as { toolId: string; output?: string; replace?: boolean };
      return patchItem<ToolItem>(s, 'tool', toolId, (t) =>
        withSpilled(output === undefined ? t : { ...t, output: replace === true ? output : (t.output ?? '') + output }, p),
      );
    }
    case 'tool.completed': {
      const { toolId, output, durationMs } = p as { toolId: string; output?: string; durationMs?: number };
      return patchItem<ToolItem>(s, 'tool', toolId, (t) =>
        withSpilled(
          { ...t, status: 'completed', ...(output !== undefined ? { output } : {}), ...(durationMs !== undefined ? { durationMs } : {}) },
          p,
        ),
      );
    }
    case 'tool.failed': {
      const { toolId, error, declined } = p as { toolId: string; error: string; declined?: boolean };
      return patchItem<ToolItem>(s, 'tool', toolId, (t) => withSpilled({ ...t, status: declined ? 'declined' : 'failed', error }, p));
    }

    case 'approval.requested': {
      const a = p.approval as { id: string; runId?: string; title?: string; detail?: unknown };
      const runId = e.runId ?? a.runId;
      const ended = runId !== undefined && s.runs[runId] !== undefined && isEnded(s.runs[runId]!.state);
      const approval: ApprovalItem = {
        kind: 'approval',
        id: a.id,
        ...base(e),
        ...(runId !== undefined ? { runId } : {}),
        title: a.title ?? 'Approval needed',
        ...(a.detail !== undefined ? { detail: a.detail } : {}),
        state: ended ? 'expired' : 'pending',
      };
      return addItem(s, withSpilled(approval, p));
    }
    case 'approval.resolved': {
      const a = p.approval as { id: string; state?: string };
      const decision = str(p.decision) ?? a.state ?? 'resolved';
      const decidedBy = str(p.decidedBy);
      return patchItem<ApprovalItem>(s, 'approval', a.id, (x) => ({ ...x, state: decision, ...(decidedBy !== undefined ? { decidedBy } : {}) }));
    }

    case 'system.warning': {
      const { code, message } = p as { code: string; message: string };
      const runId = e.runId ?? s.runOrder.at(-1);
      return { ...s, lastWarning: { code, message, ...(runId !== undefined ? { runId } : {}) } };
    }

    default:
      return s;
  }
}
