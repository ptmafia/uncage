import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  FILE_CHUNK_BYTES,
  SPILL_FIELD_BYTES,
  SPILL_PREVIEW_BYTES,
  chunkCount,
  type AttachmentRef,
  type ErrorBody,
  type Report,
  type RunAttachment,
  type RuntimeCapabilities,
  type SpilledField,
} from '@uncage/protocol';
import { ensureDir, writeFileAtomic } from './fsutil.js';
import { silentLogger, type AgentLogger } from './logger.js';
import { DROPPABLE_EVENT_TYPES, spilledIds, type OutgoingReport } from './outbox.js';
import type { HubFiles } from './transport/files.js';
import { TransportError } from './transport/types.js';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/* ---------------------------------------------------------------- attachments in */

/** A run's attachment cannot be taken: the run fails with `error` (never runs without it). */
export class AttachmentError extends Error {
  readonly error: ErrorBody;
  constructor(error: ErrorBody) {
    super(error.message);
    this.name = 'AttachmentError';
    this.error = error;
  }
}

/** The first `max` bytes of `s` as UTF-8, never splitting a character. */
export function utf8Prefix(s: string, max: number): string {
  const buf = Buffer.from(s, 'utf8');
  if (buf.byteLength <= max) return s;
  let end = max;
  // Back off to a character boundary (never end on a continuation byte's lead).
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** Control characters, bidi overrides/isolates, zero-width marks and the BOM. */
const UNSAFE_CHARS = new RegExp(
  `[${[[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]]
    .map(([a, b]) => `${String.fromCharCode(a!)}-${String.fromCharCode(b!)}`)
    .join('')}]`,
  'g',
);
/** Characters some filesystems refuse in a name. */
const RESERVED_CHARS = /[<>:"|?*]/g;
/** Room for the `<n>-` prefix within a 255-byte file name. */
const NAME_BYTES = 240;

/** A file name safe to show and write: its basename, unsafe characters stripped, at most 240 bytes. */
export function safeAttachmentName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? '').replace(UNSAFE_CHARS, '').replace(RESERVED_CHARS, '_').trim();
  // Trailing dots and spaces go too: Win32 silently drops them (`a.` would become `a`).
  const cut = utf8Prefix(base, NAME_BYTES).replace(/[. ]+$/, '');
  return cut === '' ? 'attachment' : cut;
}

/** The on-disk name of the `index`-th attachment: `<index>-<sanitized name>`. */
export function attachmentFileName(index: number, name: string): string {
  return `${index}-${safeAttachmentName(name)}`;
}

const baseType = (mediaType: string): string => mediaType.split(';')[0]!.trim().toLowerCase();
const isImage = (mediaType: string): boolean => baseType(mediaType).startsWith('image/');

/**
 * Whether runtime `runtime` takes every attachment (`capabilities.attachments`): images need `images`,
 * any other type `files`, and each must fit `maxBytes`. Returns the `invalid_request` error naming the
 * first one it cannot take, or null.
 */
export function checkAttachments(refs: AttachmentRef[], caps: RuntimeCapabilities['attachments'], runtime: string): ErrorBody | null {
  for (const r of refs) {
    const name = safeAttachmentName(r.name);
    const why = isImage(r.mediaType)
      ? !caps.images && `it takes no images (${baseType(r.mediaType)})`
      : !caps.files && `it takes no file attachments (${baseType(r.mediaType)})`;
    const tooBig = r.bytes > caps.maxBytes && `it takes at most ${caps.maxBytes} bytes per attachment (this one is ${r.bytes})`;
    const reason = why || tooBig;
    if (reason) return { code: 'invalid_request', message: `attachment "${name}" not supported by ${runtime}: ${reason}` };
  }
  return null;
}

/**
 * Downloads a run's attachments into `dir` (created 0700; it lives in the run's scratch dir, which the
 * sandbox lets the run read): `<dir>/<n>-<sanitized name>` (0600, `n` from 1, created exclusively, so
 * never through a link), each checked against its announced size and SHA-256. A ref over `maxBytes`
 * is refused before anything is fetched. Rejects with `AttachmentError` (the file written so far is
 * removed); an aborted `signal` rejects with its reason.
 */
export async function downloadAttachments(
  link: Pick<HubFiles, 'download'>,
  refs: AttachmentRef[],
  dir: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<RunAttachment[]> {
  for (const r of refs) {
    if (r.bytes > maxBytes) {
      throw new AttachmentError({
        code: 'invalid_request',
        message: `attachment "${safeAttachmentName(r.name)}" is ${r.bytes} bytes, over the runtime's limit of ${maxBytes}`,
      });
    }
  }
  await ensureDir(dir);
  const root = resolve(dir);
  const out: RunAttachment[] = [];
  for (const [i, r] of refs.entries()) {
    const name = safeAttachmentName(r.name);
    const path = join(root, attachmentFileName(i + 1, r.name));
    if (dirname(path) !== root) throw new AttachmentError({ code: 'invalid_request', message: `attachment "${name}" has an unusable name` });
    const fail = (why: string): never => {
      throw new AttachmentError({ code: 'invalid_request', message: `attachment "${name}" ${why}` });
    };
    let res: Response;
    try {
      res = await link.download(r.fileId, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      if (e instanceof TransportError && e.kind === 'rejected') return fail(`could not be fetched from the hub (${e.message})`);
      throw new AttachmentError({ code: 'internal', message: `attachment "${name}" could not be fetched from the hub: ${errMessage(e)}` });
    }
    const fh = await open(path, 'wx', 0o600);
    let ok = false;
    try {
      const hash = createHash('sha256');
      let bytes = 0;
      const reader = res.body?.getReader();
      for (;;) {
        if (!reader) break;
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > r.bytes) {
          await reader.cancel().catch(() => undefined);
          fail(`is larger than its announced ${r.bytes} bytes`);
        }
        hash.update(value);
        await fh.write(value);
      }
      if (bytes !== r.bytes) fail(`has ${bytes} bytes, not the announced ${r.bytes}`);
      if (hash.digest('hex') !== r.sha256.toLowerCase()) fail('does not match its announced SHA-256');
      ok = true;
    } finally {
      await fh.close();
      if (!ok) await rm(path, { force: true });
    }
    out.push({ name, mediaType: r.mediaType, path });
  }
  return out;
}

/* ---------------------------------------------------------------- large outputs out */

/** A spilled field waiting to be uploaded: `<spool>/<fileId>` holds its bytes, `<fileId>.json` this. */
export type SpoolEntry = {
  fileId: string;
  sessionId: string;
  runId?: string;
  name: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  /** The payload field the file holds. */
  field: string;
};

const droppable: ReadonlySet<string> = new Set(DROPPABLE_EVENT_TYPES);
const SPILL_MEDIA_TYPE = 'text/plain';
const FILE_ID = /^file_[0-9a-f]{32}$/;

/** True when `s` is over `SPILL_FIELD_BYTES` as UTF-8 (cheap for most strings). */
function overSpill(s: string): boolean {
  if (s.length > SPILL_FIELD_BYTES) return true;
  if (s.length * 3 <= SPILL_FIELD_BYTES) return false;
  return Buffer.byteLength(s) > SPILL_FIELD_BYTES;
}

/**
 * The site's spool of oversized report fields (`sites/<key>/spool`). Before a report is enqueued,
 * each top-level string field of an event payload over `SPILL_FIELD_BYTES` is written here and
 * replaced by its UTF-8-safe preview (`SPILL_PREVIEW_BYTES`) plus a `spilled[]` entry naming the file.
 * The sender uploads each pending entry (create → chunks → complete, resumable after a restart: the
 * entries are read back on open) before it sends a report that names it, then removes the entry.
 *
 * Only events with a session are spilled (a file belongs to a session), and never the droppable
 * incremental types (`message.delta`, `tool.updated`): the outbox may drop those, which would orphan
 * the file.
 */
export type SpoolOptions = {
  /** The most bytes the pending entries may hold together. Default `SPOOL_MAX_BYTES`. */
  maxBytes?: number;
  /**
   * An entry was evicted to make room (its bytes are gone). The caller reports it like an upload that
   * failed after its retries: `Outbox.unspill(fileId, field, null, bytes)` (preview kept, marked
   * truncated, the run `run.incomplete`), so no report names a file that never arrives.
   */
  onEvict?: (e: SpoolEntry) => Promise<void> | void;
};

/** Default bound of a site's spool: 512 MiB. */
export const SPOOL_MAX_BYTES = 512 * 1024 * 1024;

export class Spool {
  private readonly pending = new Map<string, SpoolEntry>();
  /** Bytes the pending entries hold. */
  private total = 0;
  private readonly lostIds: string[] = [];
  private readonly maxBytes: number;

  private constructor(
    private readonly dir: string,
    private readonly log: AgentLogger,
    private readonly opts: SpoolOptions,
  ) {
    this.maxBytes = opts.maxBytes ?? SPOOL_MAX_BYTES;
  }

  /**
   * Opens the spool at `dir`, reading back pending entries; a data file without its meta is removed
   * (its report was never queued). An entry that cannot be read back is removed and listed in `lost()`:
   * its report is queued and names it, so the caller reports it as gone (review M9).
   */
  static async open(dir: string, logger: AgentLogger = silentLogger, opts: SpoolOptions = {}): Promise<Spool> {
    const s = new Spool(dir, logger, opts);
    await ensureDir(dir);
    const names = await readdir(dir);
    const metas = new Set(names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)));
    const found: Array<{ e: SpoolEntry; at: number }> = [];
    for (const n of names) {
      if (n.endsWith('.json')) {
        const id = n.slice(0, -5);
        const got = await s.readEntry(id);
        if (got) found.push(got);
        else {
          await s.drop(id);
          if (FILE_ID.test(id)) s.lostIds.push(id);
        }
      } else if (!metas.has(n)) {
        // Written, but the agent stopped before the entry was recorded (its report never enqueued).
        await rm(join(dir, n), { force: true, recursive: true });
      }
    }
    // Oldest first (the order their reports were queued in), by the data file's write time.
    for (const { e } of found.sort((a, b) => a.at - b.at)) s.add(e);
    return s;
  }

  /** Ids of entries dropped at `open` because they could not be read back. */
  lost(): string[] {
    return [...this.lostIds];
  }

  /** Bytes the pending entries hold. */
  bytes(): number {
    return this.total;
  }

  private add(e: SpoolEntry): void {
    this.pending.set(e.fileId, e);
    this.total += e.bytes;
  }

  /**
   * Evicts the oldest pending entries (other than `keep`) until `bytes` more fit `maxBytes`, reporting
   * each through `onEvict` before it is deleted. False when they cannot fit even with every other
   * entry gone; rejects (keeping the entry) when `onEvict` does.
   */
  private async makeRoom(bytes: number, keep: ReadonlySet<string>): Promise<boolean> {
    let kept = 0;
    for (const id of keep) kept += this.pending.get(id)?.bytes ?? 0;
    if (kept + bytes > this.maxBytes) return false;
    for (const e of [...this.pending.values()]) {
      if (this.total + bytes <= this.maxBytes) break;
      if (keep.has(e.fileId)) continue;
      this.log.warn('spool: over its size limit; the oldest spilled field is dropped (its report marked truncated)', {
        fileId: e.fileId,
        bytes: e.bytes,
        limit: this.maxBytes,
      });
      // Report first, then delete: a failure or crash between the two leaves an orphan file, never a
      // report naming a file that is gone (review M1). A failing report keeps the entry.
      await this.opts.onEvict?.(e);
      await this.remove(e);
    }
    return true;
  }

  private async readEntry(id: string): Promise<{ e: SpoolEntry; at: number } | null> {
    if (!FILE_ID.test(id)) return null;
    try {
      const v = JSON.parse(await readFile(join(this.dir, `${id}.json`), 'utf8')) as unknown;
      if (!isRecord(v) || v.fileId !== id) return null;
      const { sessionId, runId, name, mediaType, bytes, sha256, field } = v;
      if (typeof sessionId !== 'string' || typeof name !== 'string' || typeof mediaType !== 'string') return null;
      if (typeof bytes !== 'number' || typeof sha256 !== 'string' || typeof field !== 'string') return null;
      const st = await stat(join(this.dir, id));
      if (st.size !== bytes) return null;
      return { e: { fileId: id, sessionId, ...(typeof runId === 'string' && { runId }), name, mediaType, bytes, sha256, field }, at: st.mtimeMs };
    } catch (e) {
      this.log.warn('spool: unreadable entry dropped', { fileId: id, error: errMessage(e) });
      return null;
    }
  }

  /** Whether `fileId` is a pending entry. */
  has(fileId: string): boolean {
    return this.pending.has(fileId);
  }

  /** Pending entries, oldest first. */
  entries(): SpoolEntry[] {
    return [...this.pending.values()];
  }

  /** Whether `r` would be spilled (synchronous; most reports answer at once). */
  needsSpill(r: OutgoingReport): boolean {
    if (r.kind !== 'event' || droppable.has(r.type) || !r.sessionId || !isRecord(r.payload)) return false;
    return Object.values(r.payload).some((v) => typeof v === 'string' && overSpill(v));
  }

  /** Whether `r` names a file not uploaded yet (it must wait). */
  blocks(r: Report): boolean {
    if (this.pending.size === 0) return false;
    return r.kind === 'event' && spilledIds(r.payload).some((id) => this.pending.has(id));
  }

  /**
   * Writes each oversized field of `r` to the spool and returns `r` with previews and `spilled[]`.
   * Rejects when the spool cannot be written; then nothing stays recorded for `r` (fields already
   * written are removed again, since the caller sends `r` as it is and no report would name them).
   */
  async spill(r: OutgoingReport): Promise<OutgoingReport> {
    if (!this.needsSpill(r) || r.kind !== 'event' || !isRecord(r.payload) || !r.sessionId) return r;
    const payload: Record<string, unknown> = { ...r.payload };
    const spilled: SpilledField[] = Array.isArray(payload.spilled) ? [...(payload.spilled as SpilledField[])] : [];
    const written: SpoolEntry[] = [];
    for (const [field, v] of Object.entries(r.payload)) {
      if (typeof v !== 'string' || !overSpill(v)) continue;
      const data = Buffer.from(v, 'utf8');
      let room: boolean;
      try {
        room = await this.makeRoom(data.byteLength, new Set(written.map((w) => w.fileId)));
      } catch (err) {
        for (const w of written) await this.remove(w).catch(() => {});
        throw err;
      }
      if (!room) {
        for (const w of written) await this.remove(w).catch(() => {});
        throw new Error(`a spilled field of ${data.byteLength} bytes does not fit the spool's ${this.maxBytes} bytes`);
      }
      const e: SpoolEntry = {
        fileId: `file_${randomBytes(16).toString('hex')}`,
        sessionId: r.sessionId,
        ...(r.runId !== undefined && { runId: r.runId }),
        name: `${r.type}.${field}.txt`,
        mediaType: SPILL_MEDIA_TYPE,
        bytes: data.byteLength,
        sha256: createHash('sha256').update(data).digest('hex'),
        field,
      };
      try {
        await this.write(e, data);
      } catch (err) {
        for (const w of written) await this.remove(w).catch(() => {});
        throw err;
      }
      this.add(e);
      written.push(e);
      payload[field] = utf8Prefix(v, SPILL_PREVIEW_BYTES);
      spilled.push({ field, file: { fileId: e.fileId, name: e.name, mediaType: e.mediaType, bytes: e.bytes } });
    }
    payload.spilled = spilled;
    return { ...r, payload };
  }

  /** Data first (fsynced), then the meta (atomic): a meta on disk means its data is complete. */
  private async write(e: SpoolEntry, data: Buffer): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const path = join(this.dir, e.fileId);
    try {
      const fh = await open(path, 'wx', 0o600);
      try {
        await fh.writeFile(data);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await writeFileAtomic(join(this.dir, `${e.fileId}.json`), JSON.stringify(e));
    } catch (err) {
      await this.drop(e.fileId);
      throw err;
    }
  }

  /** The full value of an entry's field (for the fallback when the hub refuses the file). */
  async value(e: SpoolEntry): Promise<string> {
    return readFile(join(this.dir, e.fileId), 'utf8');
  }

  /**
   * Uploads an entry: create (idempotent on its id), every chunk (a replay is a no-op), complete. Safe
   * to repeat after a restart or a failure part-way. `sent` (the caller's, kept across retries in this
   * process) records the chunks the hub accepted, so a retry sends only the rest. Rejects with the
   * hub's `TransportError`.
   */
  async upload(
    files: Pick<HubFiles, 'create' | 'putChunk' | 'complete'>,
    e: SpoolEntry,
    signal?: AbortSignal,
    sent: Set<number> = new Set(),
  ): Promise<void> {
    const data = await readFile(join(this.dir, e.fileId));
    const chunks = chunkCount(e.bytes);
    await files.create(
      {
        fileId: e.fileId,
        sessionId: e.sessionId,
        ...(e.runId !== undefined && { runId: e.runId }),
        name: e.name,
        mediaType: e.mediaType,
        bytes: e.bytes,
        sha256: e.sha256,
        chunks,
      },
      signal,
    );
    for (let i = 0; i < chunks; i++) {
      if (sent.has(i)) continue;
      await files.putChunk(e.fileId, i, data.subarray(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES), signal);
      sent.add(i);
    }
    await files.complete(e.fileId, signal);
  }

  /** Forgets an entry and deletes its files (after upload, or after the fallback). */
  async remove(e: SpoolEntry): Promise<void> {
    if (this.pending.delete(e.fileId)) this.total -= e.bytes;
    await this.drop(e.fileId);
  }

  private async drop(id: string): Promise<void> {
    // Meta first: without it the data file is an orphan, removed on the next open.
    await rm(join(this.dir, `${id}.json`), { force: true });
    await rm(join(this.dir, id), { force: true });
  }
}
