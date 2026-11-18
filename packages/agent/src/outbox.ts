import { appendFile, chmod, readFile } from 'node:fs/promises';
import { MAX_REPORTS, MAX_REPORTS_BODY_BYTES, type Report } from '@uncage/protocol';
import { writeFileAtomic } from './fsutil.js';
import { silentLogger, type AgentLogger } from './logger.js';

/** `Omit` that distributes over a union, so each member keeps its own discriminated fields. */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A report before the outbox assigns its `seq`. */
export type OutgoingReport = DistributiveOmit<Report, 'seq'>;

/** Incremental event types the outbox may drop (if never sent) when over a bound (spec §8.3). */
export const DROPPABLE_EVENT_TYPES = ['message.delta', 'tool.updated'] as const;

/** Event types that end a run; for a run that lost reports they become `run.incomplete`. */
export const TERMINAL_RUN_EVENTS = ['run.completed', 'run.failed', 'run.cancelled', 'run.incomplete'] as const;

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Rewrite the file once this many bytes of it are acked lines (or more than half of it). */
const COMPACT_DEAD_BYTES = 8 * 1024 * 1024;
/** Envelope slack counted on top of the JSON report array in `next()`. */
const ENVELOPE_SLACK = 64;
/** Over the byte bound, drop down to this fraction of it, so a full outbox is not rewritten on every enqueue. */
const LOW_WATER = 0.9;

const droppable: ReadonlySet<string> = new Set(DROPPABLE_EVENT_TYPES);
const terminal: ReadonlySet<string> = new Set(TERMINAL_RUN_EVENTS);

type Entry = {
  /** Internal id, increasing in enqueue order (never renumbered). */
  id: number;
  /** Enqueue time (ms). */
  t: number;
  r: Report;
  json: string;
  size: number;
  live: boolean;
  /** Bytes of this entry's line currently in the file (0 when not written yet). */
  onDisk: number;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isDroppable = (r: Report): boolean => r.kind === 'event' && droppable.has(r.type);

/**
 * Durable, bounded outbox of reports for one site (`outbox.jsonl`), numbered with a contiguous `seq`.
 *
 * File format: a header line `{"base":<acked>,"lossy":{<runId>:<n>}}`, then one `{"t":<ms>,"r":<report>}`
 * line per report and `{"ack":<n>}` markers. The file is rewritten atomically after every drop, after
 * `adopt`, and when acked lines exceed half the file (or 8 MiB).
 *
 * In-memory state changes synchronously in each call; writes are serialized. If a write fails the
 * promise rejects, memory keeps the change, and the next write rewrites the whole file. `next()` only
 * hands out reports under a numbering that is on disk, so a restart never reuses a seq the hub saw.
 */
export class Outbox {
  private base = 0;
  private entries: Entry[] = [];
  private lossy = new Map<string, number>();
  private inflightHigh = 0;
  private bytes = 0;
  private dropped = 0;
  private nextId = 1;
  private warnedOver = false;
  /** Live droppable entries, and how many of them are in flight. */
  private droppables = 0;
  private inflightDroppables = 0;

  private chain: Promise<void> = Promise.resolve();
  private dirty = false;
  private flushQueued: Promise<void> | undefined;
  /** Entries with `id <=` this were captured (or already gone) at the last rewrite. */
  private snapshotMaxId = 0;
  private fileBytes = 0;
  private deadBytes = 0;

  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;
  private readonly log: AgentLogger;

  private constructor(
    private readonly file: string,
    opts: { maxBytes?: number; maxAgeMs?: number; now?: () => number; logger?: AgentLogger },
  ) {
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? silentLogger;
  }

  /** Open (or create) the outbox at `file`, replaying it. A torn or unparsable line is ignored. */
  static async open(
    file: string,
    opts: { maxBytes?: number; maxAgeMs?: number; now?: () => number; logger?: AgentLogger } = {},
  ): Promise<Outbox> {
    const o = new Outbox(file, opts);
    let raw: string | undefined;
    try {
      raw = await readFile(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (raw === undefined) o.dirty = true;
    else o.replay(raw);
    if (o.dirty) await o.rewrite();
    return o;
  }

  /** Last acknowledged seq. */
  get cursor(): number {
    return this.base;
  }

  /** Unacked report count and bytes, enqueue time of the oldest, and how many were dropped since open. */
  stats(): { count: number; bytes: number; oldestAt?: number; dropped: number } {
    return { count: this.entries.length, bytes: this.bytes, oldestAt: this.entries[0]?.t, dropped: this.dropped };
  }

  /**
   * Assign the next `seq`, append the report and enforce the bounds. Resolves with the report's seq
   * once it is on disk (0 if the bounds dropped it right away).
   */
  async enqueue(report: OutgoingReport): Promise<number> {
    const seq = this.base + this.entries.length + 1;
    let r = { ...report, seq } as Report;
    if (this.isLossyTerminal(r)) r = this.convert(r);
    const json = JSON.stringify(r);
    const e: Entry = { id: this.nextId++, t: this.now(), r, json, size: Buffer.byteLength(json), live: true, onDisk: 0 };
    this.entries.push(e);
    this.bytes += e.size;
    if (isDroppable(r)) this.droppables++;
    if (this.enforce()) await this.requestRewrite();
    else await this.run(() => this.appendEntry(e));
    return e.live ? e.r.seq : 0;
  }

  /**
   * The oldest unacknowledged reports (from `cursor + 1`), at most `count` (≤ `MAX_REPORTS`) and
   * `bytes` (≤ `MAX_REPORTS_BODY_BYTES`, counting the JSON array plus envelope slack). At least one
   * report is returned when any is pending. Returned reports are in flight until `ack`/`adopt`.
   *
   * Waits for queued writes first and only returns reports whose current seq is on disk. If the
   * latest numbering cannot be written (one retry), it logs a warning and returns `[]`.
   */
  async next(max: { count?: number; bytes?: number } = {}): Promise<Report[]> {
    for (let i = 0; i < 3; i++) {
      await this.chain;
      if (!this.dirty) return this.take(max);
      try {
        await this.run(async () => {
          if (this.dirty) await this.rewrite();
        });
      } catch (err) {
        this.log.warn('outbox: cannot persist the outbox; sending nothing', { error: String(err) });
        return [];
      }
    }
    this.log.warn('outbox: numbering kept changing while persisting; sending nothing this time');
    return [];
  }

  private take(max: { count?: number; bytes?: number }): Report[] {
    const countCap = Math.min(max.count ?? MAX_REPORTS, MAX_REPORTS);
    const byteCap = Math.min(max.bytes ?? MAX_REPORTS_BODY_BYTES, MAX_REPORTS_BODY_BYTES);
    const out: Report[] = [];
    let total = ENVELOPE_SLACK + 2;
    for (const e of this.entries) {
      if (out.length >= countCap || e.onDisk === 0) break;
      const add = e.size + (out.length > 0 ? 1 : 0);
      if (out.length > 0 && total + add > byteCap) break;
      out.push(e.r);
      total += add;
    }
    if (out.length === 1 && total > byteCap) {
      this.log.warn('outbox: report exceeds the batch byte limit', { seq: out[0]?.seq, bytes: total, limit: byteCap });
    }
    const last = out.at(-1);
    if (last && last.seq > this.inflightHigh) {
      this.inflightHigh = last.seq;
      let n = 0;
      for (let i = 0; i < out.length; i++) if (isDroppable((this.entries[i] as Entry).r)) n++;
      this.inflightDroppables = n;
    }
    return out;
  }

  /** Drop reports `<= cursor` (confirmed by the hub) and clear the in-flight mark. */
  ack(cursor: number): Promise<void> {
    this.clearInflight();
    if (cursor <= this.base) return Promise.resolve();
    this.removeThrough(cursor);
    this.base = cursor;
    return this.run(async () => {
      if (this.dirty) return this.rewrite();
      const line = `${JSON.stringify({ ack: cursor })}\n`;
      await this.append(line);
      this.deadBytes += Buffer.byteLength(line);
      if (this.deadBytes > this.fileBytes / 2 || this.deadBytes > COMPACT_DEAD_BYTES) await this.rewrite();
    });
  }

  /**
   * After a hello (nothing in flight): ack `<= hubCursor`, clear in-flight marks and renumber the rest
   * contiguously from `hubCursor + 1`. Safe because the hub applied nothing above its cursor.
   * Resolves once the new numbering is on disk; rejects if it cannot be written.
   */
  adopt(hubCursor: number): Promise<void> {
    this.clearInflight();
    const before = this.base;
    if (hubCursor > this.base) this.removeThrough(hubCursor);
    this.base = hubCursor;
    const renumbered = this.renumberFrom(0);
    if (hubCursor === before && !renumbered && !this.dirty) return this.chain;
    return this.requestRewrite();
  }

  private clearInflight(): void {
    this.inflightHigh = 0;
    this.inflightDroppables = 0;
  }

  /** Resolve once every queued write has finished. */
  flush(): Promise<void> {
    return this.chain;
  }

  // ---- bounds ---------------------------------------------------------------------------------

  /** Index of the first entry that was never handed out by `next()` (only those may change). */
  private unsentStart(): number {
    return Math.max(0, Math.min(this.entries.length, this.inflightHigh - this.base));
  }

  /** Apply the byte and age bounds; returns whether anything was dropped or rewritten. */
  private enforce(): boolean {
    const start = this.unsentStart();
    const cutoff = this.now() - this.maxAgeMs;
    const first = this.entries[start];
    const over = this.bytes > this.maxBytes;
    if (!over && !(first && first.t < cutoff)) {
      this.warnedOver = false;
      return false;
    }
    const canDrop = this.droppables - this.inflightDroppables > 0;
    const target = over ? Math.floor(this.maxBytes * LOW_WATER) : Infinity;
    let changed = false;
    for (let pass = 0; canDrop && pass < 4; pass++) {
      const dropped = this.dropPass(start, target, cutoff);
      if (dropped === 0) break;
      changed = true;
      this.convertPass(start);
      if (this.bytes <= this.maxBytes) break;
    }
    if (changed) this.renumberFrom(start);
    if (this.bytes > this.maxBytes) {
      if (!this.warnedOver) {
        this.warnedOver = true;
        this.log.warn('outbox: over bound with only non-droppable or in-flight reports left', {
          bytes: this.bytes,
          maxBytes: this.maxBytes,
          count: this.entries.length,
        });
      }
    } else {
      this.warnedOver = false;
    }
    return changed;
  }

  /** Drop the oldest droppable entries from `start` while over `target` bytes or older than `cutoff`. */
  private dropPass(start: number, target: number, cutoff: number): number {
    const keep: Entry[] = this.entries.slice(0, start);
    let n = 0;
    let done = false;
    for (let i = start; i < this.entries.length; i++) {
      const e = this.entries[i] as Entry;
      if (!done && isDroppable(e.r)) {
        if (this.bytes > target || e.t < cutoff) {
          e.live = false;
          this.bytes -= e.size;
          this.dropped++;
          this.droppables--;
          n++;
          const runId = e.r.kind === 'event' ? e.r.runId : undefined;
          if (runId) this.lossy.set(runId, (this.lossy.get(runId) ?? 0) + 1);
          continue;
        }
        done = true; // later droppables are newer and we are under the byte target
      }
      keep.push(e);
    }
    if (n > 0) this.entries = keep;
    return n;
  }

  /** Rewrite unsent terminal events of lossy runs in place as `run.incomplete`. */
  private convertPass(start: number): void {
    if (this.lossy.size === 0) return;
    for (let i = start; i < this.entries.length; i++) {
      const e = this.entries[i] as Entry;
      if (!this.isLossyTerminal(e.r)) continue;
      this.setReport(e, this.convert(e.r));
    }
  }

  private isLossyTerminal(r: Report): boolean {
    return r.kind === 'event' && terminal.has(r.type) && r.runId !== undefined && this.lossy.has(r.runId);
  }

  /** The `run.incomplete` form of a lossy run's terminal event; consumes the run's lossy count. */
  private convert(r: Report): Report {
    if (r.kind !== 'event' || r.runId === undefined) return r;
    const n = this.lossy.get(r.runId) ?? 0;
    this.lossy.delete(r.runId);
    const orig = isRecord(r.payload) ? r.payload : {};
    if (r.type === 'run.incomplete') {
      const prev = typeof orig.droppedReports === 'number' ? orig.droppedReports : 0;
      return { ...r, payload: { ...orig, droppedReports: prev + n } };
    }
    return {
      ...r,
      type: 'run.incomplete',
      payload: { ...orig, runId: r.runId, reason: 'outbox_overflow', droppedReports: n, outcome: r.type },
    };
  }

  // ---- in-memory helpers -----------------------------------------------------------------------

  private setReport(e: Entry, r: Report): void {
    this.bytes -= e.size;
    e.r = r;
    e.json = JSON.stringify(r);
    e.size = Buffer.byteLength(e.json);
    this.bytes += e.size;
  }

  /** Renumber entries from index `start` contiguously after the base. */
  private renumberFrom(start: number): boolean {
    let changed = false;
    for (let i = start; i < this.entries.length; i++) {
      const e = this.entries[i] as Entry;
      const seq = this.base + 1 + i;
      if (e.r.seq !== seq) {
        this.setReport(e, { ...e.r, seq });
        changed = true;
      }
    }
    return changed;
  }

  /** Remove entries with `seq <= cursor` (acked). */
  private removeThrough(cursor: number): void {
    const n = Math.max(0, Math.min(this.entries.length, cursor - this.base));
    for (const e of this.entries.slice(0, n)) {
      e.live = false;
      this.bytes -= e.size;
      this.deadBytes += e.onDisk;
      if (isDroppable(e.r)) this.droppables--;
    }
    this.entries = this.entries.slice(n);
  }

  // ---- persistence ----------------------------------------------------------------------------

  private run(fn: () => Promise<void>): Promise<void> {
    const p = this.chain.then(fn);
    this.chain = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  /** Mark the file stale and queue one full rewrite (coalesced with any already queued). */
  private requestRewrite(): Promise<void> {
    this.dirty = true;
    this.flushQueued ??= this.run(async () => {
      this.flushQueued = undefined;
      if (this.dirty) await this.rewrite();
    });
    return this.flushQueued;
  }

  private async appendEntry(e: Entry): Promise<void> {
    if (!e.live || e.id <= this.snapshotMaxId) return;
    if (this.dirty) return this.rewrite();
    const line = `{"t":${e.t},"r":${e.json}}\n`;
    await this.append(line);
    e.onDisk = Buffer.byteLength(line);
  }

  private async append(line: string): Promise<void> {
    try {
      await appendFile(this.file, line, { mode: 0o600 });
      this.fileBytes += Buffer.byteLength(line);
    } catch (err) {
      this.dirty = true;
      throw err;
    }
  }

  private async rewrite(): Promise<void> {
    this.dirty = false;
    const header = `${JSON.stringify({ base: this.base, lossy: Object.fromEntries(this.lossy) })}\n`;
    const parts = [header];
    const written: Array<[Entry, number]> = [];
    for (const e of this.entries) {
      const line = `{"t":${e.t},"r":${e.json}}\n`;
      parts.push(line);
      written.push([e, Buffer.byteLength(line)]);
    }
    const data = parts.join('');
    const maxId = this.nextId - 1;
    try {
      await writeFileAtomic(this.file, data);
      if (process.platform !== 'win32') await chmod(this.file, 0o600);
    } catch (err) {
      this.dirty = true;
      throw err;
    }
    this.snapshotMaxId = Math.max(this.snapshotMaxId, maxId);
    for (const [e, n] of written) e.onDisk = n;
    this.fileBytes = Buffer.byteLength(data);
    this.deadBytes = 0;
  }

  /** Rebuild memory from the file. Anything inconsistent marks the file for a rewrite on open. */
  private replay(raw: string): void {
    const lines = raw.split('\n');
    const torn = lines.pop();
    if (torn) this.dirty = true; // last line without a newline
    let first = true;
    for (const line of lines) {
      if (!line) continue;
      let v: unknown;
      try {
        v = JSON.parse(line);
      } catch {
        this.dirty = true;
        continue;
      }
      if (!isRecord(v)) {
        this.dirty = true;
        continue;
      }
      if (first && typeof v.base === 'number') {
        first = false;
        this.base = v.base;
        if (isRecord(v.lossy)) {
          for (const [k, n] of Object.entries(v.lossy)) if (typeof n === 'number') this.lossy.set(k, n);
        }
        continue;
      }
      first = false;
      if (typeof v.ack === 'number') {
        this.deadBytes += Buffer.byteLength(line) + 1;
        if (v.ack > this.base) {
          this.removeThrough(v.ack);
          this.base = v.ack;
        }
        continue;
      }
      if (typeof v.t === 'number' && isRecord(v.r) && typeof v.r.kind === 'string') {
        const r = v.r as Report;
        // a terminal event in the file for a lossy run was converted when it was enqueued
        if (r.kind === 'event' && terminal.has(r.type) && r.runId !== undefined) this.lossy.delete(r.runId);
        const seq = this.base + this.entries.length + 1;
        const fixed = r.seq === seq ? r : ({ ...r, seq } as Report);
        if (fixed !== r) {
          this.dirty = true;
          this.log.warn('outbox: renumbered a stored report on replay', { stored: r.seq, seq });
        }
        const json = JSON.stringify(fixed);
        const onDisk = Buffer.byteLength(line) + 1;
        this.entries.push({ id: this.nextId++, t: v.t, r: fixed, json, size: Buffer.byteLength(json), live: true, onDisk });
        this.bytes += Buffer.byteLength(json);
        if (isDroppable(fixed)) this.droppables++;
        continue;
      }
      this.dirty = true;
    }
    this.fileBytes = Buffer.byteLength(raw);
    this.snapshotMaxId = this.nextId - 1;
  }
}
