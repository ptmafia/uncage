import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MAX_REPORTS, MAX_REPORTS_BODY_BYTES, type Report } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import type { AgentLogger } from './logger.js';
import { COMPACT_MIN_BYTES, MAX_REPORT_BYTES, Outbox, type OutgoingReport } from './outbox.js';

const tmpFile = async () => join(await mkdtemp(join(tmpdir(), 'uncage-outbox-')), 'site', 'outbox.jsonl');
const AT = '2026-11-18T00:00:00.000Z';

const ev = (runId: string | undefined, type: string, payload: Record<string, unknown> = {}): OutgoingReport => ({
  kind: 'event',
  at: AT,
  sessionId: 's1',
  ...(runId ? { runId } : {}),
  type,
  payload,
});
const delta = (runId: string, text = 'x'.repeat(200)) => ev(runId, 'message.delta', { text });
const result = (id: string, data: unknown = null): OutgoingReport => ({ kind: 'commandResult', at: AT, commandId: id, ok: true, data });

function captureLogger(): AgentLogger & { warns: string[] } {
  const warns: string[] = [];
  const noop = () => {};
  return { warns, debug: noop, info: noop, error: noop, warn: (m) => warns.push(m) };
}

const seqs = (rs: Report[]) => rs.map((r) => r.seq);
const lines = async (file: string) => (await readFile(file, 'utf8')).split('\n').filter(Boolean);

describe('Outbox', () => {
  it('enqueue numbers contiguously and survives reopen', async () => {
    const file = await tmpFile();
    const o = await Outbox.open(file);
    expect(o.cursor).toBe(0);
    expect(await o.enqueue(result('c1'))).toBe(1);
    expect(await o.enqueue(ev('r1', 'run.started'))).toBe(2);
    expect(await o.enqueue(delta('r1'))).toBe(3);
    expect(o.stats().count).toBe(3);
    const r = await Outbox.open(file);
    const got = await r.next();
    expect(seqs(got)).toEqual([1, 2, 3]);
    expect(got[0]).toEqual({ ...result('c1'), seq: 1 });
    expect(await r.enqueue(result('c2'))).toBe(4);
    const st = r.stats();
    expect(st.bytes).toBe(got.reduce((n, x) => n + Buffer.byteLength(JSON.stringify(x)), 0) + Buffer.byteLength(JSON.stringify({ ...result('c2'), seq: 4 })));
    expect(typeof st.oldestAt).toBe('number');
    expect(st.dropped).toBe(0);
  });

  it('ack and reopen keep only unacked reports; compaction rewrites the file', async () => {
    const file = await tmpFile();
    const o = await Outbox.open(file);
    // 1.5 MiB in all: above COMPACT_MIN_BYTES, where acked lines are compacted away
    for (let i = 1; i <= 10; i++) await o.enqueue(result(`c${i}`, 'x'.repeat(150 * 1024)));
    expect(seqs(await o.next())).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await o.ack(2);
    expect(o.cursor).toBe(2);
    // two acked lines out of eleven: no compaction yet, an ack marker is appended
    expect(await lines(file)).toHaveLength(12);
    expect(JSON.parse((await lines(file)).at(-1) as string)).toEqual({ ack: 2 });
    await o.ack(8);
    expect(o.cursor).toBe(8);
    // more than half the file is acked: rewritten to header + two reports
    const ls = await lines(file);
    expect(ls).toHaveLength(3);
    expect(JSON.parse(ls[0] as string)).toEqual({ base: 8, lossy: {} });
    const r = await Outbox.open(file);
    expect(r.cursor).toBe(8);
    expect(seqs(await r.next())).toEqual([9, 10]);
    expect(await r.enqueue(result('c11'))).toBe(11);
    await r.ack(11);
    const r2 = await Outbox.open(file);
    expect(r2.cursor).toBe(11);
    expect(await r2.next()).toEqual([]);
    expect(r2.stats()).toMatchObject({ count: 0, bytes: 0, oldestAt: undefined });
  });

  it('next() respects MAX_REPORTS and the byte limit', async () => {
    const log = captureLogger();
    const o = await Outbox.open(await tmpFile(), { logger: log });
    for (let i = 0; i < MAX_REPORTS + 5; i++) await o.enqueue(result(`c${i}`));
    expect(await o.next()).toHaveLength(MAX_REPORTS);
    expect(await o.next({ count: 3 })).toHaveLength(3);
    expect(await o.next({ count: 5000 })).toHaveLength(MAX_REPORTS);
    const small = await o.next({ bytes: 1000 });
    expect(small.length).toBeGreaterThan(1);
    expect(Buffer.byteLength(JSON.stringify(small)) + 64).toBeLessThanOrEqual(1000);
    const plus1 = await o.next({ count: small.length + 1 });
    expect(Buffer.byteLength(JSON.stringify(plus1)) + 64).toBeGreaterThan(1000);

    // default byte cap is MAX_REPORTS_BODY_BYTES
    const big = await Outbox.open(await tmpFile(), { logger: log });
    const mb = 'y'.repeat(1_200_000);
    for (let i = 0; i < 5; i++) await big.enqueue(result(`b${i}`, mb));
    const batch = await big.next();
    expect(batch).toHaveLength(3);
    expect(Buffer.byteLength(JSON.stringify(batch)) + 64).toBeLessThanOrEqual(MAX_REPORTS_BODY_BYTES);

    // a report at the size limit fits a batch of one
    const huge = await Outbox.open(await tmpFile(), { logger: log });
    await huge.enqueue(result('h', 'z'.repeat(MAX_REPORT_BYTES - 200)));
    await huge.enqueue(result('h2', 'z'.repeat(100_000)));
    const one = await huge.next();
    expect(seqs(one)).toEqual([1]);
    expect(Buffer.byteLength(JSON.stringify(one)) + 64).toBeLessThanOrEqual(MAX_REPORTS_BODY_BYTES);
  });

  it('a report over MAX_REPORT_BYTES is truncated (events and command results) or refused (tool calls)', async () => {
    const log = captureLogger();
    const file = await tmpFile();
    const o = await Outbox.open(file, { logger: log });
    const big = 'o'.repeat(5 * 1024 * 1024);
    await o.enqueue(ev('r1', 'run.started'));
    await o.enqueue(ev('r1', 'tool.completed', { toolId: 't1', output: big, durationMs: 3, extra: { blob: big } }));
    await o.enqueue(result('c1', { blob: big }));
    await expect(
      o.enqueue({ kind: 'toolCall', at: AT, toolCallId: 'tc1', sessionId: 's1', runId: 'r1', name: 'x', input: big }),
    ).rejects.toThrow(/tool call report/);
    await o.enqueue(ev('r1', 'run.completed', { runId: 'r1' }));
    const all = await o.next();
    expect(seqs(all)).toEqual([1, 2, 3, 4]);
    expect(all.every((r) => Buffer.byteLength(JSON.stringify(r)) < 4096)).toBe(true);
    const tool = all[1];
    expect(tool?.kind === 'event' && tool.payload).toEqual({
      toolId: 't1',
      output: '',
      durationMs: 3,
      truncated: true,
      originalBytes: expect.any(Number),
    });
    expect(all[2]).toMatchObject({ kind: 'commandResult', commandId: 'c1', data: { truncated: true, originalBytes: expect.any(Number) } });
    // the truncated event's run is lossy: its terminal event ends it incomplete
    expect(all[3]).toMatchObject({ type: 'run.incomplete', payload: { reason: 'outbox_overflow', droppedReports: 1, outcome: 'run.completed' } });
    expect(log.warns.filter((w) => w.includes('truncated'))).toHaveLength(2);
    expect(await (await Outbox.open(file)).next()).toEqual(all);
  });

  it('an ack that empties a small outbox appends a marker; a large one is rewritten', async () => {
    const file = await tmpFile();
    const o = await Outbox.open(file);
    await o.enqueue(result('c1', 'secret'));
    await o.ack((await o.next()).at(-1)?.seq ?? 0);
    // small file: one appended marker, no rewrite
    expect((await lines(file)).map((l) => JSON.parse(l) as unknown)).toEqual([
      { base: 0, lossy: {} },
      expect.objectContaining({ r: expect.objectContaining({ seq: 1 }) }),
      { ack: 1 },
    ]);
    const re = await Outbox.open(file);
    expect(re.cursor).toBe(1);
    expect(await re.next()).toEqual([]);

    // past COMPACT_MIN_BYTES the emptying ack rewrites the file to its header alone
    const big = await Outbox.open(await tmpFile());
    const chunk = 'x'.repeat(200 * 1024);
    for (let i = 0; i < Math.ceil(COMPACT_MIN_BYTES / chunk.length) + 1; i++) await big.enqueue(result(`b${i}`, `secret ${chunk}`));
    let last = 0;
    for (let sent = await big.next(); sent.length > 0; sent = await big.next()) {
      last = sent.at(-1)?.seq ?? 0;
      await big.ack(last);
    }
    await big.flush();
    const bigFile = (big as unknown as { file: string }).file;
    expect(await lines(bigFile)).toEqual([JSON.stringify({ base: last, lossy: {} })]);
    expect(await readFile(bigFile, 'utf8')).not.toContain('secret');
  });

  it('after reopen, overflow before adopt keeps every report from the previous process', async () => {
    const file = await tmpFile();
    const o = await Outbox.open(file, { maxBytes: 4096 });
    for (let i = 0; i < 10; i++) await o.enqueue(delta('r1', `old ${i} ${'x'.repeat(200)}`));
    // The process posts them and dies before the reply: the hub may hold (or still apply) seqs 1..10.
    const posted = await o.next();
    expect(seqs(posted)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const r = await Outbox.open(file, { maxBytes: 4096 });
    // Overflow in the new process before its first hello/adopt.
    for (let i = 0; i < 40; i++) await r.enqueue(delta('r1', `new ${i} ${'x'.repeat(200)}`));
    expect(r.stats().dropped).toBeGreaterThan(0);
    const now = await r.next();
    expect(now.slice(0, 10)).toEqual(posted);
    expect(seqs(now)).toEqual(now.map((_, i) => i + 1));
  });

  it('a run is no longer lossy once its terminal event is acked', async () => {
    const file = await tmpFile();
    const o = await Outbox.open(file, { maxBytes: 2048 });
    const done = await o.enqueue(ev('r1', 'run.completed'));
    expect(seqs(await o.next())).toEqual([done]); // in flight: never converted
    for (let i = 0; i < 30; i++) await o.enqueue(delta('r1'));
    expect(o.stats().dropped).toBeGreaterThan(0);
    await o.ack(done);
    await o.enqueue(ev('r1', 'run.cancelled'));
    expect((await o.next()).at(-1)).toMatchObject({ type: 'run.cancelled' });
    const re = await Outbox.open(file, { maxBytes: 2048 });
    await re.enqueue(ev('r1', 'run.failed'));
    expect((await re.next()).at(-1)).toMatchObject({ type: 'run.failed' });
  });

  it('an ack marker past the last entry replays as empty', async () => {
    const file = await tmpFile();
    await mkdir(dirname(file), { recursive: true });
    const r1 = JSON.stringify({ ...result('c1'), seq: 1 });
    await writeFile(file, `${JSON.stringify({ base: 0, lossy: {} })}\n{"t":1,"r":${r1}}\n${JSON.stringify({ ack: 5 })}\n`);
    const o = await Outbox.open(file);
    expect(o.cursor).toBe(5);
    expect(o.stats().count).toBe(0);
    expect(await o.next()).toEqual([]);
    expect(await o.enqueue(result('c2'))).toBe(6);
  });

  it('a batch the hub applies late after a timeout never collides with renumbered reports', async () => {
    // A tiny in-memory hub with the real ingest rules: skip seq <= cursor, else continue it without a gap.
    const hub = { cursor: 0, stored: [] as string[] };
    const apply = (from: number, batch: Report[]): { cursor: number } | { gap: number } => {
      if (from > hub.cursor) return { gap: hub.cursor };
      const fresh = batch.filter((r) => r.seq > hub.cursor);
      if (fresh.some((r, i) => r.seq !== hub.cursor + 1 + i)) return { gap: hub.cursor };
      for (const r of fresh) hub.stored.push(String((r.kind === 'event' && (r.payload as { id?: string }).id) || ''));
      hub.cursor += fresh.length;
      return { cursor: hub.cursor };
    };
    const o = await Outbox.open(await tmpFile(), { maxBytes: 4096 });
    const enqueued: string[] = [];
    let n = 0;
    const add = async (type: string) => {
      const id = `e${n++}`;
      enqueued.push(id);
      await o.enqueue(ev('r1', type, { id, text: 'x'.repeat(150) }));
    };
    await add('run.started');
    for (let i = 0; i < 10; i++) await add('message.delta');
    // The post of this batch times out on the agent's side, but the hub is still applying it.
    const stale = await o.next();
    const staleFrom = o.cursor;
    // The link reconnects: hello says the hub cursor is still 0.
    await o.adopt(0);
    // Meanwhile the run goes on and overflows the bound.
    for (let i = 0; i < 40; i++) await add(i % 5 === 0 ? 'message.completed' : 'message.delta');
    expect(o.stats().dropped).toBeGreaterThan(0);
    // The stale batch lands at the hub now.
    expect(apply(staleFrom, stale)).toEqual({ cursor: stale.length });
    // The flush loop goes on as the site link does: post, ack, or adopt on a gap.
    const idOf = (r: Report) => (r.kind === 'event' ? (r.payload as { id: string }).id : '');
    const handedOut = new Set(stale.map(idOf));
    for (let guard = 0; guard < 20 && o.stats().count > 0; guard++) {
      const batch = await o.next();
      for (const r of batch) handedOut.add(idOf(r));
      const r = apply(o.cursor, batch);
      if ('gap' in r) await o.adopt(r.gap);
      else await o.ack(r.cursor);
    }
    expect(o.stats().count).toBe(0);
    // Every report is stored exactly once, or was dropped (and counted) before it was ever sent.
    expect(new Set(hub.stored).size).toBe(hub.stored.length);
    expect([...handedOut].filter((id) => !hub.stored.includes(id))).toEqual([]);
    const missing = enqueued.filter((id) => !hub.stored.includes(id));
    expect(missing.length).toBe(o.stats().dropped);
    expect(missing.every((id) => !handedOut.has(id))).toBe(true);
    expect(hub.stored.slice(0, stale.length)).toEqual(stale.map(idOf));
  });

  it('adopt renumbers from the hub cursor when the hub is behind or ahead', async () => {
    const file = await tmpFile();
    const o = await Outbox.open(file);
    for (let i = 1; i <= 7; i++) await o.enqueue(result(`c${i}`));
    await o.next();
    await o.ack(4);
    expect(seqs(await o.next())).toEqual([5, 6, 7]);
    // hub behind: adopt clears in-flight marks and renumbers from 1
    await o.adopt(0);
    expect(o.cursor).toBe(0);
    const got = await o.next();
    expect(seqs(got)).toEqual([1, 2, 3]);
    expect(got.map((r) => (r.kind === 'commandResult' ? r.commandId : ''))).toEqual(['c5', 'c6', 'c7']);
    const re = await Outbox.open(file);
    expect(re.cursor).toBe(0);
    expect(seqs(await re.next())).toEqual([1, 2, 3]);

    // hub ahead
    const f2 = await tmpFile();
    const p = await Outbox.open(f2);
    for (let i = 1; i <= 7; i++) await p.enqueue(result(`c${i}`));
    await p.next();
    await p.ack(4);
    await p.adopt(9);
    expect(p.cursor).toBe(9);
    expect(await p.next()).toEqual([]);
    expect(await p.enqueue(result('c8'))).toBe(10);
    const pr = await Outbox.open(f2);
    expect(pr.cursor).toBe(9);
    expect(seqs(await pr.next())).toEqual([10]);

    // hub between: acks up to it, renumbers the rest after it
    const q = await Outbox.open(await tmpFile());
    for (let i = 1; i <= 5; i++) await q.enqueue(result(`c${i}`));
    await q.next();
    await q.adopt(2);
    expect(seqs(await q.next())).toEqual([3, 4, 5]);
  });

  it('overflow drops oldest unsent deltas and converts the terminal event', async () => {
    const file = await tmpFile();
    const maxBytes = 4096;
    const o = await Outbox.open(file, { maxBytes });
    await o.enqueue(ev('r1', 'run.started'));
    for (let i = 0; i < 5; i++) await o.enqueue(delta('r1'));
    await o.enqueue(ev('r1', 'run.completed', { usage: { tokens: 3 } }));
    expect(o.stats().dropped).toBe(0);
    await o.enqueue(ev('r2', 'run.started'));
    for (let i = 0; i < 200; i++) await o.enqueue(delta('r2'));
    await o.enqueue(ev('r2', 'run.completed'));

    const st = o.stats();
    expect(st.bytes).toBeLessThanOrEqual(maxBytes);
    expect(st.dropped).toBeGreaterThan(0);
    const all = await o.next();
    expect(all.length).toBe(st.count);
    expect(seqs(all)).toEqual(all.map((_, i) => i + 1));
    // non-droppable events all kept
    const types = all.map((r) => (r.kind === 'event' ? `${r.runId}:${r.type}` : r.kind));
    expect(types.filter((t) => t === 'r1:run.started' || t === 'r2:run.started')).toHaveLength(2);
    // r1's run.completed was already in the outbox: rewritten in place
    const t1 = all.find((r) => r.kind === 'event' && r.runId === 'r1' && r.type === 'run.incomplete');
    expect(t1?.kind === 'event' && t1.payload).toEqual({
      usage: { tokens: 3 },
      runId: 'r1',
      reason: 'outbox_overflow',
      droppedReports: 5,
      outcome: 'run.completed',
    });
    // r2's run.completed arrived after the overflow: converted at enqueue
    const t2 = all.find((r) => r.kind === 'event' && r.runId === 'r2' && r.type === 'run.incomplete');
    expect(t2?.kind === 'event' && t2.payload).toMatchObject({ runId: 'r2', reason: 'outbox_overflow', outcome: 'run.completed' });
    const n2 = t2?.kind === 'event' ? (t2.payload as { droppedReports: number }).droppedReports : 0;
    expect(n2).toBeGreaterThan(0);
    expect(5 + n2).toBe(st.dropped);
    expect(all.some((r) => r.kind === 'event' && r.type === 'run.completed')).toBe(false);

    // the file was rewritten after the drops: bounded on disk too
    const header = (await lines(file))[0] as string;
    const perLine = '{"t":1763424000000,"r":}\n'.length;
    expect((await stat(file)).size).toBeLessThanOrEqual(maxBytes + header.length + 1 + st.count * perLine);
    expect((await stat(file)).size).toBeLessThanOrEqual(maxBytes + 1024);
    const re = await Outbox.open(file, { maxBytes });
    expect(await re.next()).toEqual(all);
  });

  it('in-flight reports are never dropped or renumbered', async () => {
    const log = captureLogger();
    const o = await Outbox.open(await tmpFile(), { maxBytes: 2048, logger: log });
    for (let i = 0; i < 5; i++) await o.enqueue(delta('r1'));
    const sent = await o.next();
    expect(seqs(sent)).toEqual([1, 2, 3, 4, 5]);
    for (let i = 0; i < 30; i++) await o.enqueue(delta('r1'));
    const again = await o.next();
    // the in-flight prefix is intact; unsent ones follow contiguously
    expect(again.slice(0, 5)).toEqual(sent);
    expect(seqs(again)).toEqual(again.map((_, i) => i + 1));
    expect(o.stats().dropped).toBeGreaterThan(0);
    // everything left is in flight and still over the bound: kept, warned once
    for (let i = 0; i < 20; i++) await o.enqueue(result(`c${i}`, 'q'.repeat(300)));
    expect(o.stats().bytes).toBeGreaterThan(2048);
    expect((await o.next()).slice(0, 5)).toEqual(sent);
    expect(log.warns.filter((w) => w.includes('over bound'))).toHaveLength(1);
    // after the ack the remaining unsent deltas become droppable again
    await o.ack(again.at(-1)?.seq ?? 0);
    expect((await o.next()).every((r) => r.seq > (again.at(-1)?.seq ?? 0))).toBe(true);
  });

  it('a terminal event enqueued after overflow is converted', async () => {
    const o = await Outbox.open(await tmpFile(), { maxBytes: 2048 });
    for (let i = 0; i < 30; i++) await o.enqueue(delta('r1'));
    expect(o.stats().dropped).toBeGreaterThan(0);
    await o.enqueue(ev('r1', 'run.failed', { error: { code: 'x' }, outcome: 'ignored' }));
    // enqueueing the terminal may drop more deltas; those count too
    const dropped = o.stats().dropped;
    const last = (await o.next()).at(-1);
    expect(last?.kind === 'event' && last.type).toBe('run.incomplete');
    expect(last?.kind === 'event' && last.payload).toEqual({
      error: { code: 'x' },
      outcome: 'run.failed',
      runId: 'r1',
      reason: 'outbox_overflow',
      droppedReports: dropped,
    });
    // the run is no longer lossy: a later terminal for it is untouched
    await o.enqueue(ev('r1', 'run.cancelled'));
    const l2 = (await o.next()).at(-1);
    expect(l2?.kind === 'event' && l2.type).toBe('run.cancelled');

    // a run.incomplete terminal keeps its reason and gains the dropped count
    const p = await Outbox.open(await tmpFile(), { maxBytes: 2048 });
    for (let i = 0; i < 30; i++) await p.enqueue(delta('r2'));
    await p.enqueue(ev('r2', 'run.incomplete', { reason: 'agent_restart', droppedReports: 2 }));
    const d2 = p.stats().dropped;
    const l3 = (await p.next()).at(-1);
    expect(l3?.kind === 'event' && l3.payload).toEqual({ reason: 'agent_restart', droppedReports: 2 + d2 });

    // a dropped report without a run id only counts in stats
    const q = await Outbox.open(await tmpFile(), { maxBytes: 2048 });
    for (let i = 0; i < 30; i++) await q.enqueue(ev(undefined, 'tool.updated', { text: 'x'.repeat(200) }));
    expect(q.stats().dropped).toBeGreaterThan(0);
  });

  it('age bound drops deltas older than maxAgeMs', async () => {
    let now = 1_000_000;
    const file = await tmpFile();
    const o = await Outbox.open(file, { maxAgeMs: 1000, now: () => now });
    await o.enqueue(ev('r1', 'run.started'));
    for (let i = 0; i < 3; i++) await o.enqueue(delta('r1'));
    now += 500;
    await o.enqueue(delta('r1'));
    expect(o.stats()).toMatchObject({ count: 5, dropped: 0, oldestAt: 1_000_000 });
    now += 600; // the first three deltas are now 1100 ms old, the fourth 600 ms
    await o.enqueue(ev('r1', 'run.completed'));
    expect(o.stats()).toMatchObject({ count: 3, dropped: 3, oldestAt: 1_000_000 });
    const all = await o.next();
    expect(all.map((r) => (r.kind === 'event' ? r.type : ''))).toEqual(['run.started', 'message.delta', 'run.incomplete']);
    expect(seqs(all)).toEqual([1, 2, 3]);
    expect(all[2]?.kind === 'event' && all[2].payload).toMatchObject({ droppedReports: 3, outcome: 'run.completed' });
    const re = await Outbox.open(file, { maxAgeMs: 1000, now: () => now });
    expect(await re.next()).toEqual(all);
  });

  it('a torn last line is ignored on open', async () => {
    const file = await tmpFile();
    const o = await Outbox.open(file);
    await o.enqueue(result('c1'));
    await o.enqueue(result('c2'));
    await appendFile(file, '{"t":1,"r":{"seq":3,"kind":"comm');
    const r = await Outbox.open(file);
    expect(seqs(await r.next())).toEqual([1, 2]);
    expect(await r.enqueue(result('c3'))).toBe(3);
    const r2 = await Outbox.open(file);
    expect(seqs(await r2.next())).toEqual([1, 2, 3]);
    expect((await lines(file)).every((l) => JSON.parse(l) !== undefined)).toBe(true);
  });

  it('a lossy run is remembered across reopen until its terminal event is converted', async () => {
    const file = await tmpFile();
    const o = await Outbox.open(file, { maxBytes: 2048 });
    for (let i = 0; i < 30; i++) await o.enqueue(delta('r1'));
    const dropped = o.stats().dropped;
    const r = await Outbox.open(file, { maxBytes: 2048 });
    await r.enqueue(ev('r1', 'run.completed'));
    const last = (await r.next()).at(-1);
    expect(last?.kind === 'event' && last.payload).toMatchObject({ droppedReports: dropped + r.stats().dropped, outcome: 'run.completed' });
    // after reopen the converted terminal consumed the lossy entry
    const r2 = await Outbox.open(file, { maxBytes: 2048 });
    await r2.enqueue(ev('r1', 'run.cancelled'));
    const l2 = (await r2.next()).at(-1);
    expect(l2?.kind === 'event' && l2.type).toBe('run.cancelled');
  });

  it('concurrent enqueues, acks and drops leave a file that replays to the same state', async () => {
    const file = await tmpFile();
    const o = await Outbox.open(file, { maxBytes: 3000 });
    const ps: Promise<unknown>[] = [];
    for (let i = 0; i < 60; i++) ps.push(o.enqueue(i % 7 === 0 ? result(`c${i}`) : delta(`r${i % 3}`)));
    const sent = await o.next({ count: 4 });
    ps.push(o.ack(sent.at(-1)?.seq ?? 0));
    for (let i = 0; i < 20; i++) ps.push(o.enqueue(delta('r9')));
    await Promise.all(ps);
    await o.flush();
    expect(o.cursor).toBe(4);
    const re = await Outbox.open(file, { maxBytes: 3000 });
    expect(re.cursor).toBe(o.cursor);
    expect(await re.next()).toEqual(await o.next());
  });

  it('next() waits for the rewrite after a drop, so a reopen shows the same numbering', async () => {
    const file = await tmpFile();
    const o = await Outbox.open(file, { maxBytes: 2048 });
    const ps: Promise<number>[] = [];
    for (let i = 0; i < 30; i++) ps.push(o.enqueue(delta('r1')));
    ps.push(o.enqueue(result('c1')));
    const got = await o.next();
    expect(got.length).toBe(o.stats().count);
    expect(seqs(got)).toEqual(got.map((_, i) => i + 1));
    const re = await Outbox.open(file, { maxBytes: 2048 });
    expect(await re.next()).toEqual(got);
    await Promise.all(ps);
  });

  it('next() sends nothing while a renumbering is not on disk', async () => {
    const log = captureLogger();
    const file = await tmpFile();
    const o = await Outbox.open(file, { maxBytes: 2048, logger: log });
    for (let i = 0; i < 5; i++) await o.enqueue(delta('r1'));
    const before = await o.next({ count: 0 });
    expect(before).toEqual([]);
    // a non-empty directory at the outbox path: appends and the atomic rewrite (rename) now fail
    await rename(file, `${file}.saved`);
    await mkdir(file);
    await writeFile(join(file, 'block'), '');
    try {
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => o.enqueue(delta('r1'))));
      expect(results.some((r) => r.status === 'rejected')).toBe(true);
      expect(o.stats().dropped).toBeGreaterThan(0);
      expect(await o.next()).toEqual([]);
      expect(await o.next()).toEqual([]);
      // warned once per outage, not on every attempt
      expect(log.warns.filter((w) => w.includes('cannot persist'))).toHaveLength(1);
      await expect(o.adopt(0)).rejects.toThrow();
      // whatever is on disk was never handed out, so the hub cannot hold any of its seqs
    } finally {
      await rm(file, { recursive: true });
      await rename(`${file}.saved`, file);
    }
    const got = await o.next();
    expect(got.length).toBe(o.stats().count);
    const re = await Outbox.open(file, { maxBytes: 2048 });
    expect(await re.next()).toEqual(got);
  });
});
