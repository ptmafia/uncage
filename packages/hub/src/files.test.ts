import { CommandArgsSchemas, FILE_CHUNK_BYTES, type AttachmentRef, type Command, type FileView, type HubEvent } from '@uncage/protocol';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryBus, type Bus } from './bus/index.js';
import { createHub, type Hub, type HubOptions } from './hub.js';
import { pgliteHubStore } from './node/index.js';
import type { BlobStore } from './store/blob.js';
import { sha256Hex } from './store/blob.js';
import type { HubStore } from './store/types.js';
import { insertMachineWithToken } from './test-helpers.js';

const AT = '2026-11-16T00:00:00.000Z';
const NOW = new Date('2026-11-16T12:00:00.000Z');
const SITE = 'https://site.test';
const base = { agentVersion: '1.0.0', protocol: [1, 0] as const, createdAt: AT, lastSeenAt: AT };

let store: HubStore;
let bus: Bus;
let hub: Hub;
const getUser: HubOptions['getUser'] = async (req) => {
  const id = req.headers.get('x-user');
  return id ? { id } : null;
};
const make = (over: Partial<HubOptions> = {}) =>
  createHub({ publicUrl: SITE, getUser, store, bus, now: () => NOW, longPollMs: 50, pollIntervalMs: 20, ...over });

beforeEach(async () => {
  store = await pgliteHubStore({});
  bus = memoryBus();
  // m1 (u1) has s1 and s2; m2 (u1) has s3; m9 (u2) has s9.
  await insertMachineWithToken(store, 'tok_m1', { ...base, id: 'm1', userId: 'u1', name: 'laptop', os: 'linux' });
  await insertMachineWithToken(store, 'tok_m2', { ...base, id: 'm2', userId: 'u1', name: 'desk', os: 'linux' });
  await insertMachineWithToken(store, 'tok_m9', { ...base, id: 'm9', userId: 'u2', name: 'theirs', os: 'linux' });
  await store.tx(async (t) => {
    const s = { runtime: 'claude', status: 'ready' as const, settings: {}, lastSeq: 0, createdAt: AT };
    await t.insertSession({ ...s, id: 's1', userId: 'u1', machineId: 'm1' });
    await t.insertSession({ ...s, id: 's2', userId: 'u1', machineId: 'm1' });
    await t.insertSession({ ...s, id: 's3', userId: 'u1', machineId: 'm2' });
    await t.insertSession({ ...s, id: 's9', userId: 'u2', machineId: 'm9' });
  });
  hub = make();
});
afterEach(async () => {
  await hub.close();
  await store.close();
});

const reset = async (over: Partial<HubOptions>) => {
  await hub.close();
  hub = make(over);
};

type Json = Record<string, unknown> & { file?: FileView; code?: string };

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Browser upload. */
async function upload(
  sessionId: string,
  bytes: Uint8Array,
  opts: { user?: string | null; name?: string; type?: string; key?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { 'x-uncage-upload': '1', 'content-type': opts.type ?? 'text/plain', ...opts.headers };
  const user = opts.user === undefined ? 'u1' : opts.user;
  if (user) headers['x-user'] = user;
  if (opts.name !== undefined) headers['x-uncage-filename'] = encodeURIComponent(opts.name);
  if (opts.key) headers['idempotency-key'] = opts.key;
  const res = (await hub.handle(new Request(`${SITE}/uncage/api/sessions/${sessionId}/files`, { method: 'POST', headers, body: bytes })))!;
  return { status: res.status, json: (await res.json()) as Json };
}

async function browserGet(path: string, user = 'u1') {
  return (await hub.handle(new Request(`${SITE}/uncage${path}`, { headers: { 'x-user': user } })))!;
}

async function browserPost(path: string, body: unknown, user = 'u1') {
  const res = (await hub.handle(
    new Request(`${SITE}/uncage${path}`, { method: 'POST', headers: { 'x-user': user, 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  ))!;
  return { status: res.status, json: (await res.json()) as Json & { run?: { id: string } } };
}

async function agent(method: string, path: string, body?: unknown, token = 'tok_m1') {
  const isBytes = body instanceof Uint8Array;
  const res = (await hub.handle(
    new Request(`${SITE}/uncage${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': isBytes ? 'application/octet-stream' : 'application/json' },
      body: body === undefined ? undefined : isBytes ? body : JSON.stringify(body),
    }),
  ))!;
  return res;
}
const agentJson = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await agent(method, path, body, token);
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
};

const commands = (machineId = 'm1'): Promise<Command[]> => store.tx((t) => t.readCommands(machineId, 0, 1000));
const events = (sessionId: string): Promise<HubEvent[]> => store.tx((t) => t.readEvents(sessionId, 0, 1000));

describe('browser upload', () => {
  it('upload enforces the size limit and sanitizes names', async () => {
    await reset({ maxFileBytes: 10 });
    const exact = await upload('s1', new Uint8Array(10).fill(7), { name: 'ten.bin' });
    expect(exact.status).toBe(201);
    expect(exact.json.file).toMatchObject({ sessionId: 's1', name: 'ten.bin', bytes: 10, sha256: sha(new Uint8Array(10).fill(7)), state: 'ready', origin: 'upload', mediaType: 'text/plain' });
    const over = await upload('s1', new Uint8Array(11), { name: 'eleven.bin' });
    expect([over.status, over.json.code]).toEqual([413, 'file_too_large']);
    const empty = await upload('s1', new Uint8Array(0), { name: 'empty.txt' });
    expect([empty.status, empty.json.file?.bytes]).toEqual([201, 0]);
    const evil = await upload('s1', enc('x'), { name: '../../x‮txt.exe' });
    expect(evil.status).toBe(201);
    expect(evil.json.file?.name).toBe('xtxt.exe');
    const ctl = await upload('s1', enc('x'), { name: 'a\nb\u0000"c".txt' });
    expect(ctl.json.file?.name).toBe('ab"c".txt');
    const dots = await upload('s1', enc('x'), { name: '..' });
    expect(dots.json.file?.name).toBe('file');
    const long = await upload('s1', enc('x'), { name: `${'é'.repeat(200)}.txt` });
    expect(new TextEncoder().encode(long.json.file!.name).byteLength).toBeLessThanOrEqual(255);
    // Over the limit by Content-Length alone, before reading.
    const declared = (await hub.handle(
      new Request(`${SITE}/uncage/api/sessions/s1/files`, {
        method: 'POST',
        headers: { 'x-user': 'u1', 'x-uncage-upload': '1', 'content-length': '999' },
        body: new Uint8Array(11),
      }),
    ))!;
    expect(declared.status).toBe(413);
  });

  it('upload replay with the same idempotency-key returns the same file', async () => {
    const a = await upload('s1', enc('hello'), { name: 'a.txt', key: 'k1' });
    const b = await upload('s1', enc('hello'), { name: 'a.txt', key: 'k1' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.json.file).toEqual(a.json.file);
    // Another session may use the same key.
    const c = await upload('s2', enc('hello'), { name: 'a.txt', key: 'k1' });
    expect(c.status).toBe(201);
    expect(c.json.file?.id).not.toBe(a.json.file?.id);
    // A malformed key is refused.
    expect((await upload('s1', enc('x'), { key: 'k'.repeat(200) })).status).toBe(400);
  });

  it('upload without x-uncage-upload is refused 415/403', async () => {
    const res = (await hub.handle(
      new Request(`${SITE}/uncage/api/sessions/s1/files`, { method: 'POST', headers: { 'x-user': 'u1', 'content-type': 'text/plain' }, body: 'x' }),
    ))!;
    expect(res.status).toBe(415);
    const cross = await upload('s1', enc('x'), { headers: { origin: 'https://evil.test' } });
    expect(cross.status).toBe(403);
    expect((await upload('s1', enc('x'), { user: null })).status).toBe(401);
    expect(await store.tx((t) => t.findFileByIdempotencyKey('s1', 'nope'))).toBeNull();
  });

  it('download sends attachment + nosniff + CSP sandbox', async () => {
    const up = await upload('s1', enc('<html><script>alert(1)</script>'), { name: 'pa"geé.html', type: 'text/html' });
    const res = await browserGet(`/api/files/${up.json.file!.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="pa_ge_\.html"; filename\*=UTF-8''pa%22ge%C3%A9\.html$/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe('sandbox');
    expect(res.headers.get('content-type')).toBe('text/html');
    expect(await res.text()).toBe('<html><script>alert(1)</script>');
    // inline only for raster images; other types stay attachments.
    const inlineHtml = await browserGet(`/api/files/${up.json.file!.id}?inline=1`);
    expect(inlineHtml.headers.get('content-disposition')).toMatch(/^attachment;/);
    const png = await upload('s1', new Uint8Array([137, 80, 78, 71]), { name: 'p.png', type: 'image/png' });
    const inline = await browserGet(`/api/files/${png.json.file!.id}?inline=1`);
    expect(inline.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(inline.headers.get('x-content-type-options')).toBe('nosniff');
    expect(inline.headers.get('content-security-policy')).toBe('sandbox');
    expect(new Uint8Array(await inline.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
  });

  it('files and settings of another user are 404', async () => {
    const up = await upload('s1', enc('secret'), { name: 's.txt' });
    const id = up.json.file!.id;
    const theirs = await browserGet(`/api/files/${id}`, 'u2');
    expect(theirs.status).toBe(404);
    const missing = await browserGet('/api/files/file_nope', 'u2');
    expect([theirs.status, await theirs.json()]).toEqual([missing.status, { code: 'not_found', message: 'File not found' }]);
    expect((await upload('s9', enc('x'))).status).toBe(404);
    expect((await upload('s1', enc('x'), { user: 'u2' })).status).toBe(404);
    expect((await browserPost('/api/sessions/s1/settings', { settings: { model: 'x' } }, 'u2')).status).toBe(404);
    expect((await browserPost('/api/sessions/s9/runs', { prompt: 'p', idempotencyKey: 'k', attachments: [id] }, 'u2')).status).toBe(400);
    expect((await browserPost('/api/sessions/s1/runs', { prompt: 'p', idempotencyKey: 'k' }, 'u2')).status).toBe(404);
  });
});

describe('run attachments', () => {
  it('startRun with attachments puts AttachmentRefs in the command and run.queued', async () => {
    const a = (await upload('s1', enc('aaa'), { name: 'a.txt' })).json.file!;
    const b = (await upload('s1', new Uint8Array([1, 2]), { name: 'b.png', type: 'image/png' })).json.file!;
    const r = await browserPost('/api/sessions/s1/runs', { prompt: 'look', idempotencyKey: 'k1', attachments: [a.id, b.id] });
    expect(r.status).toBe(202);
    const refs: AttachmentRef[] = [
      { fileId: a.id, name: 'a.txt', mediaType: 'text/plain', bytes: 3, sha256: a.sha256 },
      { fileId: b.id, name: 'b.png', mediaType: 'image/png', bytes: 2, sha256: b.sha256 },
    ];
    const cmd = (await commands()).find((c) => c.op === 'startRun')!;
    expect((cmd.args as { attachments: unknown }).attachments).toEqual(refs);
    expect(CommandArgsSchemas.startRun.safeParse(cmd.args).success).toBe(true);
    const queued = (await events('s1')).find((e) => e.type === 'run.queued')!;
    expect((queued.payload as { attachments: unknown }).attachments).toEqual(refs);
    // A replay answers the same run.
    const again = await browserPost('/api/sessions/s1/runs', { prompt: 'look', idempotencyKey: 'k1', attachments: [a.id, b.id] });
    expect([again.status, again.json.run?.id]).toEqual([202, r.json.run?.id]);
    // Without attachments the key is absent.
    await store.tx((t) => t.transitionRun(r.json.run!.id, ['queued'], 'completed', AT));
    await browserPost('/api/sessions/s1/runs', { prompt: 'plain', idempotencyKey: 'k2' });
    const plain = (await commands()).filter((c) => c.op === 'startRun')[1]!;
    expect('attachments' in (plain.args as object)).toBe(false);
  });

  it('startRun with a file of another session is 400', async () => {
    const other = (await upload('s2', enc('x'), { name: 'x.txt' })).json.file!;
    const mine = (await upload('s1', enc('y'), { name: 'y.txt' })).json.file!;
    const bad = async (attachments: unknown) => {
      const r = await browserPost('/api/sessions/s1/runs', { prompt: 'p', idempotencyKey: `k${Math.random()}`, attachments });
      return [r.status, r.json.code];
    };
    expect(await bad([other.id])).toEqual([400, 'invalid_request']);
    expect(await bad(['file_unknown'])).toEqual([400, 'invalid_request']);
    expect(await bad([mine.id, mine.id])).toEqual([400, 'invalid_request']);
    expect(await bad(['../etc'])).toEqual([400, 'invalid_request']);
    expect(await bad(Array.from({ length: 21 }, (_, i) => `f${i}`))).toEqual([400, 'invalid_request']);
    // A pending (agent, not completed) file of the session is not attachable either.
    await store.tx((t) =>
      t.insertFile({
        id: 'pend', sessionId: 's1', userId: 'u1', runId: null, machineId: 'm1', name: 'p', mediaType: 'text/plain', bytes: 1,
        sha256: 'a'.repeat(64), state: 'pending', origin: 'agent', chunks: 1, idempotencyKey: null, createdAt: AT,
      }),
    );
    expect(await bad(['pend'])).toEqual([400, 'invalid_request']);
    expect((await commands()).filter((c) => c.op === 'startRun')).toEqual([]);
  });
});

describe('agent files', () => {
  /** Three chunks: two full and one partial. */
  const bigFile = () => {
    const bytes = new Uint8Array(FILE_CHUNK_BYTES * 2 + 5);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) % 251;
    return bytes;
  };
  const chunkOf = (bytes: Uint8Array, i: number) => bytes.subarray(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES);
  const create = (over: Record<string, unknown> = {}, bytes = bigFile(), token?: string) =>
    agentJson('POST', '/agent/files', { fileId: 'fa1', sessionId: 's1', name: 'out.bin', mediaType: 'application/octet-stream', bytes: bytes.length, sha256: sha(bytes), chunks: Math.max(1, Math.ceil(bytes.length / FILE_CHUNK_BYTES)), ...over }, token);

  it('agent chunk upload is idempotent and verified', async () => {
    const bytes = bigFile();
    const c = await create();
    expect(c.status).toBe(201);
    expect(c.json.file).toMatchObject({ id: 'fa1', state: 'pending', origin: 'agent', bytes: bytes.length });
    expect((await create()).status).toBe(200);
    // Out of order, with a replay of chunk 2.
    expect((await agent('PUT', '/agent/files/fa1/chunks/2', chunkOf(bytes, 2))).status).toBe(204);
    expect((await agent('PUT', '/agent/files/fa1/chunks/0', chunkOf(bytes, 0))).status).toBe(204);
    // Not yet complete: missing chunk 1.
    expect((await agentJson('POST', '/agent/files/fa1/complete')).status).toBe(400);
    expect((await agent('PUT', '/agent/files/fa1/chunks/2', chunkOf(bytes, 2))).status).toBe(204);
    // A corrupted chunk 1: complete fails, nothing is readable.
    const bad = Uint8Array.from(chunkOf(bytes, 1));
    bad[7] = bad[7]! ^ 0xff;
    expect((await agent('PUT', '/agent/files/fa1/chunks/1', bad)).status).toBe(204);
    const failed = await agentJson('POST', '/agent/files/fa1/complete');
    expect([failed.status, failed.json.code]).toEqual([400, 'invalid_request']);
    expect((await store.tx((t) => t.getFile('fa1')))?.state).toBe('pending');
    expect(await store.blobs.has(sha(bytes))).toBe(false);
    // The replaced bad chunk's blob is gone once the good one replaces it.
    expect((await agent('PUT', '/agent/files/fa1/chunks/1', chunkOf(bytes, 1))).status).toBe(204);
    expect(await store.blobs.has(sha(bad))).toBe(false);
    const done = await agentJson('POST', '/agent/files/fa1/complete');
    expect(done.status).toBe(200);
    expect(done.json.file).toMatchObject({ id: 'fa1', state: 'ready', sha256: sha(bytes) });
    // Completing again is a no-op answer; chunk blobs and rows are gone, the whole file stays.
    expect((await agentJson('POST', '/agent/files/fa1/complete')).status).toBe(200);
    expect(await store.tx((t) => t.fileChunks('fa1'))).toEqual([]);
    expect(await store.blobs.has(sha(chunkOf(bytes, 0)))).toBe(false);
    expect(Buffer.from((await store.blobs.get(sha(bytes)))!).equals(Buffer.from(bytes))).toBe(true);
    // The owner reads it through the browser API.
    const res = await browserGet('/api/files/fa1');
    expect(res.status).toBe(200);
    expect(sha(new Uint8Array(await res.arrayBuffer()))).toBe(sha(bytes));
  });

  it('chunk and create limits', async () => {
    await reset({ maxFileBytes: 100 });
    const c = await create({}, new Uint8Array(101));
    expect([c.status, c.json.code]).toEqual([413, 'file_too_large']);
    const small = new Uint8Array(100);
    expect((await create({}, small)).status).toBe(201);
    expect((await agent('PUT', '/agent/files/fa1/chunks/1', small)).status).toBe(400);
    expect((await agent('PUT', '/agent/files/fa1/chunks/x', small)).status).toBe(400);
    expect((await agent('PUT', '/agent/files/fa1/chunks/0', new Uint8Array(FILE_CHUNK_BYTES + 1))).status).toBe(413);
    // Another machine's session, run or file: 404.
    expect((await create({ fileId: 'fa2', sessionId: 's3' }, small)).status).toBe(404);
    expect((await create({ fileId: 'fa3', runId: 'nope' }, small)).status).toBe(404);
    expect((await agent('PUT', '/agent/files/fa1/chunks/0', small, 'tok_m2')).status).toBe(404);
    expect((await agentJson('POST', '/agent/files/fa1/complete', undefined, 'tok_m2')).status).toBe(404);
    // A fileId already used by another machine is never reused.
    const taken = await agentJson('POST', '/agent/files', { fileId: 'fa1', sessionId: 's3', name: 'x', mediaType: 'text/plain', bytes: 1, sha256: sha(new Uint8Array(1)), chunks: 1 }, 'tok_m2');
    expect(taken.status).toBe(409);
    // A different file announced under the same id by the same machine is a conflict too.
    expect((await create({ name: 'other.bin' }, new Uint8Array(3))).status).toBe(409);
    // Zero-byte file: one empty chunk.
    const zero = new Uint8Array(0);
    expect((await create({ fileId: 'fz' }, zero)).status).toBe(201);
    expect((await agent('PUT', '/agent/files/fz/chunks/0', zero)).status).toBe(204);
    expect((await agentJson('POST', '/agent/files/fz/complete')).json.file).toMatchObject({ bytes: 0, state: 'ready' });
  });

  it('agent names are sanitized', async () => {
    const one = new Uint8Array([1]);
    const c = await create({ fileId: 'fn', name: '/etc/../pass⁦wd\u0007' }, one);
    expect(c.json.file?.name).toBe('passwd');
  });

  it('agent cannot download a file not attached to its machine’s runs', async () => {
    const f = (await upload('s1', enc('data'), { name: 'd.txt' })).json.file!;
    // Not attached to any run yet.
    expect((await agent('GET', `/agent/files/${f.id}`)).status).toBe(404);
    const r = await browserPost('/api/sessions/s1/runs', { prompt: 'p', idempotencyKey: 'k1', attachments: [f.id] });
    expect(r.status).toBe(202);
    const res = await agent('GET', `/agent/files/${f.id}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('data');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    // Another machine of the same user, and another user's machine: 404.
    expect((await agent('GET', `/agent/files/${f.id}`, undefined, 'tok_m2')).status).toBe(404);
    expect((await agent('GET', `/agent/files/${f.id}`, undefined, 'tok_m9')).status).toBe(404);
    expect((await agent('GET', '/agent/files/nope')).status).toBe(404);
  });
});

/** A BlobStore outside the database (like S3): it must never be called inside a transaction. */
function externalBlobs(): BlobStore & { map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    async put(bytes) {
      const sha256 = await sha256Hex(bytes);
      map.set(sha256, Uint8Array.from(bytes));
      return { sha256, bytes: bytes.byteLength };
    },
    async get(s) {
      return map.get(s) ?? null;
    },
    async has(s) {
      return map.has(s);
    },
    async delete(s) {
      map.delete(s);
    },
  };
}

describe('external blob store', () => {
  it('uploads, chunks and downloads go through the override; its blobs are never deleted inline', async () => {
    const blobs = externalBlobs();
    await reset({ blobs });
    const up = await upload('s1', enc('hello'), { name: 'h.txt' });
    expect(up.status).toBe(201);
    expect(blobs.map.has(sha(enc('hello')))).toBe(true);
    expect(await store.blobs.has(sha(enc('hello')))).toBe(false);
    expect(await (await browserGet(`/api/files/${up.json.file!.id}`)).text()).toBe('hello');

    const bytes = new Uint8Array(FILE_CHUNK_BYTES + 3).fill(9);
    const c = await agentJson('POST', '/agent/files', { fileId: 'fx', sessionId: 's1', name: 'x', mediaType: 'text/plain', bytes: bytes.length, sha256: sha(bytes), chunks: 2 });
    expect(c.status).toBe(201);
    await agent('PUT', '/agent/files/fx/chunks/0', bytes.subarray(0, FILE_CHUNK_BYTES));
    await agent('PUT', '/agent/files/fx/chunks/1', bytes.subarray(FILE_CHUNK_BYTES));
    expect((await agentJson('POST', '/agent/files/fx/complete')).status).toBe(200);
    // An external store cannot be locked against a concurrent upload of the same bytes, so the hub never
    // deletes from it inline: the chunk blobs stay (orphans for a later sweep) and no byte can be lost.
    expect([...blobs.map.keys()].sort()).toEqual(
      [sha(enc('hello')), sha(bytes), sha(bytes.subarray(0, FILE_CHUNK_BYTES)), sha(bytes.subarray(FILE_CHUNK_BYTES))].sort(),
    );
    let deletes = 0;
    blobs.delete = async () => void deletes++;
    // A replaced chunk and a lost idempotent-upload race do not delete either.
    await agentJson('POST', '/agent/files', { fileId: 'fz', sessionId: 's1', name: 'z', mediaType: 'text/plain', bytes: 3, sha256: sha(enc('abc')), chunks: 1 });
    await agent('PUT', '/agent/files/fz/chunks/0', enc('xyz'));
    await agent('PUT', '/agent/files/fz/chunks/0', enc('abc'));
    expect((await agentJson('POST', '/agent/files/fz/complete')).status).toBe(200);
    expect(deletes).toBe(0);
  });

  it('a chunk blob shared with another file is kept', async () => {
    const chunk = new Uint8Array(FILE_CHUNK_BYTES).fill(4);
    // A ready upload whose bytes equal the agent file's first chunk.
    const up = await upload('s1', chunk, { name: 'same.bin' });
    const whole = new Uint8Array(FILE_CHUNK_BYTES + 1).fill(4);
    await agentJson('POST', '/agent/files', { fileId: 'fy', sessionId: 's1', name: 'y', mediaType: 'text/plain', bytes: whole.length, sha256: sha(whole), chunks: 2 });
    await agent('PUT', '/agent/files/fy/chunks/0', chunk);
    await agent('PUT', '/agent/files/fy/chunks/1', whole.subarray(FILE_CHUNK_BYTES));
    expect((await agentJson('POST', '/agent/files/fy/complete')).status).toBe(200);
    expect(await store.blobs.has(sha(chunk))).toBe(true);
    expect(await store.blobs.has(sha(new Uint8Array([4])))).toBe(false);
    expect((await browserGet(`/api/files/${up.json.file!.id}`)).status).toBe(200);
  });
});

describe('sweep', () => {
  const HOUR = 3_600_000;
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  /** Announces agent file `id` (2 chunks) and uploads chunk 0 only: an upload that never completes. */
  const unfinished = async (id: string, fill: number) => {
    const bytes = new Uint8Array(FILE_CHUNK_BYTES + 2).fill(fill);
    const c = await agentJson('POST', '/agent/files', { fileId: id, sessionId: 's1', name: `${id}.bin`, mediaType: 'text/plain', bytes: bytes.length, sha256: sha(bytes), chunks: 2 });
    expect(c.status).toBe(201);
    expect((await agent('PUT', `/agent/files/${id}/chunks/0`, bytes.subarray(0, FILE_CHUNK_BYTES))).status).toBe(204);
    return { bytes, chunk0: sha(bytes.subarray(0, FILE_CHUNK_BYTES)) };
  };

  it('sweep removes pending files older than grace and keeps newer', async () => {
    const old = await unfinished('fold', 1);
    // A pending file created 20 h later than the first.
    await store.tx((t) =>
      t.insertFile({
        id: 'fnew', sessionId: 's1', userId: 'u1', runId: null, machineId: 'm1', name: 'n', mediaType: 'text/plain', bytes: 1,
        sha256: 'b'.repeat(64), state: 'pending', origin: 'agent', chunks: 1, idempotencyKey: null, createdAt: at(20 * HOUR).toISOString(),
      }),
    );
    const done = (await upload('s1', enc('ready file'), { name: 'r.txt' })).json.file!;
    expect(await hub.sweep({ now: at(23 * HOUR) })).toEqual({ pendingFiles: 0, orphanBlobs: 0 });
    expect(await store.tx((t) => t.getFile('fold'))).not.toBeNull();
    expect(await hub.sweep({ now: at(25 * HOUR) })).toEqual({ pendingFiles: 1, orphanBlobs: 0 });
    expect(await store.tx((t) => t.getFile('fold'))).toBeNull();
    expect(await store.tx((t) => t.fileChunks('fold'))).toEqual([]);
    expect(await store.blobs.has(old.chunk0)).toBe(false);
    expect(await store.tx((t) => t.getFile('fnew'))).not.toBeNull();
    expect((await store.tx((t) => t.getFile(done.id)))?.state).toBe('ready');
    // A shorter grace is honoured; the swept file can no longer be completed.
    expect(await hub.sweep({ now: at(25 * HOUR), graceMs: 4 * HOUR })).toEqual({ pendingFiles: 1, orphanBlobs: 0 });
    expect((await agentJson('POST', '/agent/files/fold/complete')).status).toBe(404);
    await expect(hub.sweep({ graceMs: -1 })).rejects.toThrow(/graceMs/);
  });

  it.each(['chunk', 'complete'] as const)('returns 404 when a sweep wins during an external %s write', async (step) => {
    const blobs = externalBlobs();
    await reset({ blobs });
    const { bytes } = await unfinished('race', 5);
    const putLast = () => agent('PUT', '/agent/files/race/chunks/1', bytes.subarray(FILE_CHUNK_BYTES));
    if (step === 'complete') expect((await putLast()).status).toBe(204);

    const put = blobs.put;
    blobs.put = async (data) => {
      const result = await put(data);
      expect((await hub.sweep({ now: at(25 * HOUR) })).pendingFiles).toBe(1);
      return result;
    };
    const response = step === 'chunk' ? await putLast() : await agent('POST', '/agent/files/race/complete');
    expect(response.status).toBe(404);
    expect(await store.tx((t) => t.fileChunks('race'))).toEqual([]);
  });

  it('a chunk blob still used by another file survives the sweep of a pending file', async () => {
    const old = await unfinished('fold', 2);
    await upload('s1', new Uint8Array(FILE_CHUNK_BYTES).fill(2), { name: 'same.bin' });
    expect((await hub.sweep({ now: at(25 * HOUR) })).pendingFiles).toBe(1);
    expect(await store.blobs.has(old.chunk0)).toBe(true);
  });

  it('sweep deletes an orphan S3 blob only when unreferenced after grace', async () => {
    const blobs = externalBlobs();
    await reset({ blobs });
    const hello = (await upload('s1', enc('hello'), { name: 'h.txt' })).json.file!;
    const bytes = new Uint8Array(FILE_CHUNK_BYTES + 3).fill(9);
    const parts = [bytes.subarray(0, FILE_CHUNK_BYTES), bytes.subarray(FILE_CHUNK_BYTES)];
    await agentJson('POST', '/agent/files', { fileId: 'fx', sessionId: 's1', name: 'x', mediaType: 'text/plain', bytes: bytes.length, sha256: sha(bytes), chunks: 2 });
    await agent('PUT', '/agent/files/fx/chunks/0', parts[0]);
    await agent('PUT', '/agent/files/fx/chunks/1', parts[1]);
    expect((await agentJson('POST', '/agent/files/fx/complete')).status).toBe(200);
    const all = [sha(enc('hello')), sha(bytes), sha(parts[0]!), sha(parts[1]!)];
    expect([...blobs.map.keys()].sort()).toEqual([...all].sort());
    // Every external write was recorded as a candidate before it happened.
    expect((await store.tx((t) => t.dueBlobOrphans(at(1).toISOString(), 100))).sort()).toEqual([...all].sort());

    // Within the grace period nothing goes.
    expect(await hub.sweep({ now: at(23 * HOUR) })).toEqual({ pendingFiles: 0, orphanBlobs: 0 });
    expect(blobs.map.size).toBe(4);
    // After it: the two chunk blobs nothing names are deleted; the files' blobs are kept and their
    // candidates dropped.
    expect(await hub.sweep({ now: at(25 * HOUR) })).toEqual({ pendingFiles: 0, orphanBlobs: 2 });
    expect([...blobs.map.keys()].sort()).toEqual([sha(enc('hello')), sha(bytes)].sort());
    expect(await store.tx((t) => t.dueBlobOrphans(at(100 * HOUR).toISOString(), 100))).toEqual([]);

    // Deleting a file makes its blob a candidate: deleted by the first sweep past the grace period.
    const del = await hub.handle(new Request(`${SITE}/uncage/api/files/${hello.id}`, { method: 'DELETE', headers: { 'x-user': 'u1' } }));
    expect(del!.status).toBe(204);
    expect(blobs.map.has(sha(enc('hello')))).toBe(true);
    expect(await hub.sweep({ now: at(1 * HOUR) })).toEqual({ pendingFiles: 0, orphanBlobs: 0 });
    expect(await hub.sweep({ now: at(25 * HOUR) })).toEqual({ pendingFiles: 0, orphanBlobs: 1 });
    expect(blobs.map.has(sha(enc('hello')))).toBe(false);
    expect(blobs.map.has(sha(bytes))).toBe(true);
  });

  it('a pending file swept with an external store leaves its chunk blobs to the orphan sweep', async () => {
    const blobs = externalBlobs();
    await reset({ blobs });
    const old = await unfinished('fold', 3);
    expect(blobs.map.has(old.chunk0)).toBe(true);
    // The file goes now; its chunk blob is recorded at the sweep's time and deleted a grace period later.
    expect(await hub.sweep({ now: at(25 * HOUR) })).toEqual({ pendingFiles: 1, orphanBlobs: 0 });
    expect(blobs.map.has(old.chunk0)).toBe(true);
    expect(await hub.sweep({ now: at(50 * HOUR) })).toEqual({ pendingFiles: 0, orphanBlobs: 1 });
    expect(blobs.map.has(old.chunk0)).toBe(false);
  });

  it('a failed external delete is logged and retried by the next sweep', async () => {
    const blobs = externalBlobs();
    const warnings: string[] = [];
    await reset({ blobs, logger: { warn: (m) => warnings.push(m) } });
    await unfinished('fold', 4);
    await hub.sweep({ now: at(25 * HOUR) });
    const del = blobs.delete;
    blobs.delete = async () => {
      throw new Error('S3 delete failed: 500');
    };
    expect(await hub.sweep({ now: at(50 * HOUR) })).toEqual({ pendingFiles: 0, orphanBlobs: 0 });
    expect(warnings).toContain('uncage hub: sweep could not delete an unused blob');
    blobs.delete = del;
    expect(await hub.sweep({ now: at(50 * HOUR) })).toEqual({ pendingFiles: 0, orphanBlobs: 1 });
  });

  it('a closed hub sweeps nothing', async () => {
    await unfinished('fold', 5);
    await hub.close();
    expect(hub.closing.aborted).toBe(true);
    expect(await hub.sweep({ now: at(25 * HOUR) })).toEqual({ pendingFiles: 0, orphanBlobs: 0 });
    expect(await store.tx((t) => t.getFile('fold'))).not.toBeNull();
  });
});

describe('file delete and edge cases', () => {
  it('DELETE /api/files/:id: the owner only; the bytes go when nothing else names them', async () => {
    const f = (await upload('s1', enc('to delete'), { name: 'd.txt' })).json.file!;
    const twin = (await upload('s2', enc('shared'), { name: 'a.txt' })).json.file!;
    const twin2 = (await upload('s1', enc('shared'), { name: 'b.txt' })).json.file!;
    const del = async (id: string, user = 'u1') =>
      (await hub.handle(new Request(`${SITE}/uncage/api/files/${id}`, { method: 'DELETE', headers: { 'x-user': user } })))!.status;
    const crossOrigin = new Request(`${SITE}/uncage/api/files/${f.id}`, {
      method: 'DELETE', headers: { 'x-user': 'u1', origin: 'https://other.example' },
    });
    expect((await hub.handle(crossOrigin))!.status).toBe(403);
    expect(await del(f.id, 'u2')).toBe(404);
    expect(await (hub.handle(new Request(`${SITE}/uncage/api/files/${f.id}`, { method: 'DELETE' }))).then((r) => r!.status)).toBe(401);
    expect(await del(f.id)).toBe(204);
    expect(await del(f.id)).toBe(404);
    expect((await browserGet(`/api/files/${f.id}`)).status).toBe(404);
    expect(await store.blobs.has(f.sha256)).toBe(false);
    expect(await del(twin.id)).toBe(204);
    expect(await store.blobs.has(twin2.sha256)).toBe(true);
    expect((await browserGet(`/api/files/${twin2.id}`)).status).toBe(200);
  });

  it.each([false, true])('session deletion releases unique bytes and preserves shared bytes (external=%s)', async (external) => {
    const blobs = external ? externalBlobs() : store.blobs;
    if (external) await reset({ blobs });
    const unique = (await upload('s1', enc('unique'), { name: 'unique.txt' })).json.file!;
    const shared = (await upload('s1', enc('shared'), { name: 'shared.txt' })).json.file!;
    const other = (await upload('s2', enc('shared'), { name: 'shared.txt' })).json.file!;
    const chunk = enc('first chunk');
    expect((await agentJson('POST', '/agent/files', {
      fileId: 'pending', sessionId: 's1', name: 'pending.txt', mediaType: 'text/plain',
      bytes: FILE_CHUNK_BYTES + 1, sha256: sha(enc('all')), chunks: 2,
    })).status).toBe(201);
    expect((await agent('PUT', '/agent/files/pending/chunks/0', chunk)).status).toBe(204);

    const deleted = await hub.handle(new Request(`${SITE}/uncage/api/sessions/s1`, { method: 'DELETE', headers: { 'x-user': 'u1' } }));
    expect(deleted!.status).toBe(204);
    expect((await browserGet(`/api/files/${unique.id}`)).status).toBe(404);
    expect((await browserGet(`/api/files/${other.id}`)).status).toBe(200);
    expect(await store.tx((t) => t.fileChunks('pending'))).toEqual([]);
    if (external) {
      expect(await blobs.has(unique.sha256)).toBe(true);
      await hub.sweep({ now: new Date(NOW.getTime() + 25 * 3_600_000) });
    }
    expect(await blobs.has(unique.sha256)).toBe(false);
    expect(await blobs.has(sha(chunk))).toBe(false);
    expect(await blobs.has(shared.sha256)).toBe(true);
  });

  it('svg is never served inline, even when asked', async () => {
    const f = (await upload('s1', enc('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), { name: 'x.svg', type: 'image/svg+xml' })).json.file!;
    const res = await browserGet(`/api/files/${f.id}?inline=1`);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(res.headers.get('content-security-policy')).toBe('sandbox');
    const png = (await upload('s1', new Uint8Array([137, 80]), { name: 'p.png', type: 'image/png' })).json.file!;
    expect((await browserGet(`/api/files/${png.id}?inline=1`)).headers.get('content-disposition')).toMatch(/^inline;/);
  });

  it('a malformed x-uncage-filename is 400', async () => {
    const r = await upload('s1', enc('x'), { headers: { 'x-uncage-filename': '%E0%A4%A' } });
    expect([r.status, r.json.code]).toEqual([400, 'invalid_request']);
  });

  it('a chunk sent after complete changes nothing', async () => {
    const one = enc('abc');
    await agentJson('POST', '/agent/files', { fileId: 'fc', sessionId: 's1', name: 'c', mediaType: 'text/plain', bytes: 3, sha256: sha(one), chunks: 1 });
    await agent('PUT', '/agent/files/fc/chunks/0', one);
    expect((await agentJson('POST', '/agent/files/fc/complete')).status).toBe(200);
    expect((await agent('PUT', '/agent/files/fc/chunks/0', enc('zzz'))).status).toBe(204);
    expect(await store.tx((t) => t.fileChunks('fc'))).toEqual([]);
    expect(await store.blobs.has(sha(enc('zzz')))).toBe(false);
    const f = await store.tx((t) => t.getFile('fc'));
    expect(f?.sha256).toBe(sha(one));
  });

  it('a startRun replay with other attachments is 409', async () => {
    const a = (await upload('s1', enc('a'), { name: 'a.txt' })).json.file!;
    const b = (await upload('s1', enc('b'), { name: 'b.txt' })).json.file!;
    expect((await browserPost('/api/sessions/s1/runs', { prompt: 'p', idempotencyKey: 'k1', attachments: [a.id] })).status).toBe(202);
    const other = await browserPost('/api/sessions/s1/runs', { prompt: 'p', idempotencyKey: 'k1', attachments: [b.id] });
    expect([other.status, other.json.code]).toEqual([409, 'invalid_request']);
    const none = await browserPost('/api/sessions/s1/runs', { prompt: 'p', idempotencyKey: 'k1' });
    expect(none.status).toBe(409);
  });
});
