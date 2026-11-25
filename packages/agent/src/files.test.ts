import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { FILE_CHUNK_BYTES, SPILL_FIELD_BYTES, SPILL_PREVIEW_BYTES, type AttachmentRef, type Report } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import {
  AttachmentError,
  Spool,
  attachmentFileName,
  checkAttachments,
  downloadAttachments,
  utf8Prefix,
} from './files.js';
import { Outbox, type OutgoingReport } from './outbox.js';
import { TransportError } from './transport/types.js';

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
/** Bidi override and isolates (written as code points so the source stays plain ASCII). */
const [RLO, LRI, PDI] = [0x202e, 0x2066, 0x2069].map((c) => String.fromCharCode(c));
const tmp = () => mkdtemp(join(tmpdir(), 'uncage-files-'));

/** A hub file link serving `files` (fileId → bytes). */
function link(files: Record<string, Uint8Array | string>) {
  const asked: string[] = [];
  return {
    asked,
    download: async (fileId: string) => {
      asked.push(fileId);
      const b = files[fileId];
      if (b === undefined) throw new TransportError('rejected', '404 not_found: File not found', { status: 404 });
      return new Response(typeof b === 'string' ? b : (b as Uint8Array<ArrayBuffer>));
    },
  };
}

const ref = (fileId: string, name: string, body: string, over: Partial<AttachmentRef> = {}): AttachmentRef => ({
  fileId,
  name,
  mediaType: 'text/plain',
  bytes: Buffer.byteLength(body),
  sha256: sha(body),
  ...over,
});

describe('attachments', () => {
  it('attachment names cannot escape the attachment dir', async () => {
    const root = await tmp();
    const dir = join(root, 'scratch', 'attachments');
    const names = [
      '../../escape.txt',
      '..',
      '/etc/passwd',
      'a\\..\\..\\b.txt',
      'quo"te\nnew\rline.txt',
      `evil${RLO}txt.exe`,
      `${LRI}iso${PDI}late.md`,
      '',
      `${'x'.repeat(300)}.txt`,
      '日本語'.repeat(40),
    ];
    const files = Object.fromEntries(names.map((n, i) => [`f${i}`, `body ${i}`]));
    const refs = names.map((n, i) => ref(`f${i}`, n, `body ${i}`));
    const out = await downloadAttachments(link(files), refs, dir, 1024);
    expect(out).toHaveLength(names.length);
    for (const [i, a] of out.entries()) {
      expect(resolve(dirname(a.path))).toBe(resolve(dir));
      expect(await readFile(a.path, 'utf8')).toBe(`body ${i}`);
      expect(Buffer.byteLength(a.path.slice(dir.length + 1))).toBeLessThanOrEqual(255);
      for (const bad of ['/', '\\', '\n', '\r', '"', RLO, LRI, PDI]) expect(a.name).not.toContain(bad);
      if (process.platform !== 'win32') expect((await stat(a.path)).mode & 0o777).toBe(0o600);
    }
    // Nothing was written anywhere but the attachment dir.
    expect((await readdir(root)).sort()).toEqual(['scratch']);
    expect((await readdir(join(root, 'scratch'))).sort()).toEqual(['attachments']);
    expect(existsSync(join(root, 'escape.txt'))).toBe(false);
    expect(attachmentFileName(3, '../../x')).toBe('3-x');
    expect(attachmentFileName(1, '..')).toBe('1-attachment');
    // Win32 drops trailing dots and spaces; they are stripped so the name on disk is the one reported.
    expect(attachmentFileName(2, 'notes.txt. .')).toBe('2-notes.txt');
    expect(attachmentFileName(4, ' . ')).toBe('4-attachment');
  });

  it('attachment with wrong sha256 fails the download and leaves no file', async () => {
    const dir = join(await tmp(), 'attachments');
    const bad = ref('f1', 'a.txt', 'hello', { sha256: sha('other') });
    const err = await downloadAttachments(link({ f1: 'hello' }), [bad], dir, 1024).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AttachmentError);
    expect((err as AttachmentError).error).toMatchObject({ code: 'invalid_request', message: expect.stringContaining('a.txt') });
    expect(await readdir(dir)).toEqual([]);
    // A body longer than announced is refused too.
    const long = await downloadAttachments(link({ f1: 'hello world' }), [ref('f1', 'a.txt', 'hello')], dir, 1024).catch((e: unknown) => e);
    expect((long as AttachmentError).error.code).toBe('invalid_request');
    // A file the hub does not serve.
    const missing = await downloadAttachments(link({}), [ref('f9', 'z.txt', 'z')], dir, 1024).catch((e: unknown) => e);
    expect((missing as AttachmentError).error).toMatchObject({ code: 'invalid_request', message: expect.stringContaining('z.txt') });
  });

  it('refuses a ref over maxBytes before downloading', async () => {
    const l = link({ f1: 'x'.repeat(10) });
    const err = await downloadAttachments(l, [ref('f1', 'big.bin', 'x'.repeat(10))], join(await tmp(), 'a'), 5).catch((e: unknown) => e);
    expect((err as AttachmentError).error.code).toBe('invalid_request');
    expect(l.asked).toEqual([]);
  });

  it('unsupported attachment type fails the run with a reason', () => {
    const img = ref('f1', 'cat.png', 'png', { mediaType: 'image/png' });
    const doc = ref('f2', 'doc.pdf', 'pdf', { mediaType: 'application/pdf' });
    expect(checkAttachments([img], { images: false, files: true, maxBytes: 100 }, 'fake')).toEqual({
      code: 'invalid_request',
      message: expect.stringMatching(/^attachment "cat\.png" .*not supported by fake/),
    });
    expect(checkAttachments([doc], { images: true, files: false, maxBytes: 100 }, 'fake')?.message).toMatch(/doc\.pdf.*not supported by fake/);
    expect(checkAttachments([doc], { images: true, files: true, maxBytes: 2 }, 'fake')?.message).toMatch(/doc\.pdf.*not supported by fake/);
    expect(checkAttachments([img, doc], { images: true, files: true, maxBytes: 100 }, 'fake')).toBeNull();
    expect(checkAttachments([], { images: false, files: false, maxBytes: 0 }, 'fake')).toBeNull();
  });
});

describe('spill', () => {
  const event = (payload: Record<string, unknown>, type = 'tool.completed'): OutgoingReport => ({
    kind: 'event',
    sessionId: 's1',
    runId: 'r1',
    type,
    payload,
    at: new Date().toISOString(),
  });

  it('utf8Prefix never splits a character', () => {
    expect(utf8Prefix('aé', 2)).toBe('a');
    expect(utf8Prefix('a😀b', 4)).toBe('a');
    expect(utf8Prefix('a😀b', 5)).toBe('a😀');
    expect(utf8Prefix('abc', 10)).toBe('abc');
  });

  it('spills a field over SPILL_FIELD_BYTES to the spool with a preview', async () => {
    const dir = join(await tmp(), 'spool');
    const spool = await Spool.open(dir);
    const big = 'é'.repeat(SPILL_FIELD_BYTES); // 2 bytes each
    const small = event({ toolId: 't1', output: 'x'.repeat(SPILL_FIELD_BYTES) });
    expect(spool.needsSpill(small)).toBe(false);
    expect(spool.needsSpill(event({ toolId: 't1', text: big }, 'message.delta'))).toBe(false);
    const r = event({ toolId: 't1', output: big });
    expect(spool.needsSpill(r)).toBe(true);
    const out = (await spool.spill(r)) as Extract<OutgoingReport, { kind: 'event' }>;
    const p = out.payload as { output: string; spilled: Array<{ field: string; file: { fileId: string; bytes: number; name: string; mediaType: string } }> };
    expect(Buffer.byteLength(p.output)).toBeLessThanOrEqual(SPILL_PREVIEW_BYTES);
    expect(big.startsWith(p.output)).toBe(true);
    expect(p.spilled).toEqual([
      { field: 'output', file: { fileId: expect.stringMatching(/^file_/), name: 'tool.completed.output.txt', mediaType: 'text/plain', bytes: Buffer.byteLength(big) } },
    ]);
    const [entry] = spool.entries();
    expect(entry).toMatchObject({ fileId: p.spilled[0]!.file.fileId, sessionId: 's1', runId: 'r1', field: 'output', sha256: sha(big) });
    expect(await spool.value(entry!)).toBe(big);
    expect(spool.blocks({ ...out, seq: 1 } as Report)).toBe(true);

    // Reopened (a restart): the entry is still pending; an orphan data file without meta is removed.
    await writeFile(join(dir, 'file_orphan'), 'x');
    const again = await Spool.open(dir);
    expect(again.entries().map((e) => e.fileId)).toEqual([entry!.fileId]);
    expect(existsSync(join(dir, 'file_orphan'))).toBe(false);

    // Upload: create → chunks → complete.
    const calls: string[] = [];
    await again.upload(
      {
        create: async (req) => void calls.push(`create ${req.bytes} ${req.chunks}`),
        putChunk: async (_id, i, b) => void calls.push(`chunk ${i} ${b.byteLength}`),
        complete: async () => void calls.push('complete'),
      },
      entry!,
    );
    const n = Buffer.byteLength(big);
    expect(calls).toEqual([`create ${n} 1`, `chunk 0 ${n}`, 'complete']);
    expect(n).toBeLessThan(FILE_CHUNK_BYTES);
    await again.remove(entry!);
    expect(again.entries()).toEqual([]);
    expect(again.blocks({ ...out, seq: 1 } as Report)).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  });

  it('a retry sends only the chunks the hub has not accepted', async () => {
    const spool = await Spool.open(join(await tmp(), 'spool'));
    await spool.spill(event({ toolId: 't1', output: 'x'.repeat(FILE_CHUNK_BYTES * 2 + 1) }));
    const [entry] = spool.entries();
    const calls: string[] = [];
    let failOnce = true;
    const files = {
      create: async () => void calls.push('create'),
      putChunk: async (_id: string, i: number) => {
        if (i === 1 && failOnce) {
          failOnce = false;
          throw new TransportError('unavailable', 'HTTP 503', { status: 503 });
        }
        calls.push(`chunk ${i}`);
      },
      complete: async () => void calls.push('complete'),
    };
    const sent = new Set<number>();
    await expect(spool.upload(files, entry!, undefined, sent)).rejects.toThrow('503');
    await spool.upload(files, entry!, undefined, sent);
    expect(calls).toEqual(['create', 'chunk 0', 'create', 'chunk 1', 'chunk 2', 'complete']);
  });

  it('a spill that fails part-way leaves nothing behind', async () => {
    const dir = join(await tmp(), 'spool');
    const spool = await Spool.open(dir);
    const big = 'y'.repeat(SPILL_FIELD_BYTES + 1);
    const s = spool as unknown as { write: (...a: unknown[]) => Promise<void> };
    const write = s.write.bind(spool);
    let n = 0;
    s.write = async (...a) => {
      if (++n === 2) throw new Error('disk full');
      return write(...a);
    };
    await expect(spool.spill(event({ toolId: 't1', output: big, error: big }))).rejects.toThrow('disk full');
    expect(spool.entries()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it('reopened entries come back oldest first', async () => {
    const dir = join(await tmp(), 'spool');
    const spool = await Spool.open(dir);
    const big = 'z'.repeat(SPILL_FIELD_BYTES + 1);
    for (let i = 0; i < 4; i++) await spool.spill(event({ toolId: `t${i}`, output: big }));
    const ids = spool.entries().map((e) => e.fileId);
    // Write times in queue order, whatever the (random) ids sort as.
    for (const [i, id] of ids.entries()) await utimes(join(dir, id), 1_000 + i, 1_000 + i);
    expect((await Spool.open(dir)).entries().map((e) => e.fileId)).toEqual(ids);
  });

  it('spool over maxBytes evicts oldest pending entries and fails their file link', async () => {
    const dir = await tmp();
    const outbox = await Outbox.open(join(dir, 'outbox.jsonl'));
    const size = SPILL_FIELD_BYTES + 1;
    const evicted: string[] = [];
    // Room for two spilled fields, not three (the 1 KiB / 600-byte case, scaled to the spill threshold).
    const spool = await Spool.open(join(dir, 'spool'), undefined, {
      maxBytes: Math.floor(size * 2.5),
      onEvict: async (e) => {
        evicted.push(e.fileId);
        await outbox.unspill(e.fileId, e.field, null, e.bytes);
      },
    });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const out = await spool.spill(event({ toolId: `t${i}`, output: String(i).repeat(size) }));
      await outbox.enqueue(out);
      ids.push((out as { payload: { spilled: Array<{ file: { fileId: string } }> } }).payload.spilled[0]!.file.fileId);
    }
    expect(evicted).toEqual([ids[0]]);
    expect(spool.entries().map((e) => e.fileId)).toEqual([ids[1], ids[2]]);
    expect(spool.bytes()).toBe(2 * size);
    expect(await readdir(join(dir, 'spool'))).not.toContain(ids[0]);
    await outbox.enqueue(event({ runId: 'r1', outcome: 'completed' }, 'run.completed'));
    const sent = await outbox.next();
    // The evicted field went the failed-upload way: preview kept, no link, truncated; the run is lossy.
    const first = sent[0] as { payload: Record<string, unknown> };
    expect(first.payload).toMatchObject({ toolId: 't0', output: '0'.repeat(SPILL_PREVIEW_BYTES), truncated: true, originalBytes: size });
    expect(first.payload.spilled).toBeUndefined();
    expect((sent[1] as { payload: { spilled: unknown[] } }).payload.spilled).toHaveLength(1);
    expect(sent.at(-1)).toMatchObject({ type: 'run.incomplete' });
  });

  it('eviction reports the entry before deleting it, and keeps it when the report fails (review M1)', async () => {
    const dir = join(await tmp(), 'spool');
    const size = SPILL_FIELD_BYTES + 1;
    let fail = true;
    const presentAtReport: boolean[] = [];
    const spool: Spool = await Spool.open(dir, undefined, {
      maxBytes: Math.floor(size * 1.5),
      onEvict: (e) => {
        presentAtReport.push(spool.has(e.fileId) && existsSync(join(dir, e.fileId)));
        if (fail) throw new Error('disk full');
      },
    });
    await spool.spill(event({ toolId: 't0', output: 'a'.repeat(size) }));
    const [first] = spool.entries();
    await expect(spool.spill(event({ toolId: 't1', output: 'b'.repeat(size) }))).rejects.toThrow('disk full');
    // The report failed: the entry it would have unlinked is still there.
    expect(spool.has(first!.fileId)).toBe(true);
    expect(await readdir(dir)).toContain(first!.fileId);
    fail = false;
    await spool.spill(event({ toolId: 't2', output: 'c'.repeat(size) }));
    expect(spool.has(first!.fileId)).toBe(false);
    expect(presentAtReport).toEqual([true, true]);
  });

  it('a single field over maxBytes is not spooled', async () => {
    const spool = await Spool.open(join(await tmp(), 'spool'), undefined, { maxBytes: SPILL_FIELD_BYTES });
    await expect(spool.spill(event({ toolId: 't', output: 'x'.repeat(SPILL_FIELD_BYTES + 1) }))).rejects.toThrow('does not fit');
    expect(spool.entries()).toEqual([]);
  });

  it('an unreadable entry is listed as lost on open', async () => {
    const dir = join(await tmp(), 'spool');
    const spool = await Spool.open(dir);
    await spool.spill(event({ toolId: 't', output: 'x'.repeat(SPILL_FIELD_BYTES + 1) }));
    const [e] = spool.entries();
    await writeFile(join(dir, `${e!.fileId}.json`), '{not json');
    const again = await Spool.open(dir);
    expect(again.entries()).toEqual([]);
    expect(again.lost()).toEqual([e!.fileId]);
    expect(await readdir(dir)).toEqual([]);
  });
});
