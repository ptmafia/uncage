import { AgentFileCreateRequestSchema, FILE_CHUNK_BYTES, type FileView, type UploadFileResponse } from '@uncage/protocol';
import { z } from 'zod';
import { ownSession, randomId } from './browser-api.js';
import { HubHttpError, jsonResponse as json, readBytes, readJson } from './http/errors.js';
import type { RouteContext, RouteHandler, Router } from './http/router.js';
import type { HubLogger } from './logger.js';
import type { BrowserAuth } from './pairing.js';
import { sha256Hex, type BlobStore } from './store/blob.js';
import type { FileRecord, HubStore, HubTx, MachineRecord } from './store/types.js';
import { mediaTypeOf, safeFileName } from './text.js';

export type FileRoutesDeps = {
  store: HubStore;
  /** Where file bytes live: `createHub({ blobs })` or the store's own blob table. */
  blobs: BlobStore;
  /**
   * True when `blobs` is an override outside the database (e.g. S3): bytes are written before the
   * metadata transaction (content-addressed and idempotent; an orphan after a failed tx is acceptable)
   * and deleted after it commits. Otherwise every blob write happens on `HubTx.blobs`, inside the tx.
   */
  external: boolean;
  maxFileBytes: number;
  now: () => Date;
  logger: HubLogger;
};

/** Browser upload / download auth (CSRF via `x-uncage-upload`), and the agent's machine-token auth. */
export type FileRoutesAuth = {
  upload: BrowserAuth;
  browser: BrowserAuth;
  agent: (fn: (ctx: RouteContext, machine: MachineRecord) => Promise<Response>) => RouteHandler;
};

const AGENT_FILE_BODY_BYTES = 16 * 1024;
/** Media types a browser may show inline (`?inline=1`); everything else downloads as an attachment. */
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;

const notFound = () => new HubHttpError(404, { code: 'not_found', message: 'File not found' });
const invalid = (message: string, details?: unknown) =>
  new HubHttpError(400, { code: 'invalid_request', message, ...(details !== undefined ? { details } : {}) });
const tooLarge = (max: number) => () =>
  new HubHttpError(413, { code: 'file_too_large', message: `The file is larger than this site's limit of ${max} bytes`, details: { maxBytes: max } });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw invalid(z.prettifyError(r.error));
  return r.data;
}

/** A file as clients see it (the owner, run, machine, chunk count and idempotency key stay internal). */
export function fileView(f: FileRecord): FileView {
  return {
    id: f.id,
    sessionId: f.sessionId,
    name: f.name,
    mediaType: f.mediaType,
    bytes: f.bytes,
    sha256: f.sha256,
    state: f.state,
    origin: f.origin,
    createdAt: f.createdAt,
  };
}

/** RFC 8187 `filename*` value: UTF-8, percent-encoded (also `'()*`, which encodeURIComponent keeps). */
const extValue = (name: string) => encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
/** The plain `filename` fallback: printable ASCII only, quotes and backslashes replaced. */
const asciiName = (name: string) => name.replace(/[^\x20-\x7e]|["\\]/g, '_');

/**
 * The bytes of a file with headers that keep a browser from running them: `content-disposition:
 * attachment` (inline only for raster images when asked), `nosniff` and a `sandbox` CSP.
 */
function fileResponse(f: FileRecord, bytes: Uint8Array, inline: boolean): Response {
  const disposition = inline && INLINE_TYPES.has(f.mediaType) ? 'inline' : 'attachment';
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    status: 200,
    headers: {
      'content-type': f.mediaType,
      'content-length': String(bytes.byteLength),
      'content-disposition': `${disposition}; filename="${asciiName(f.name)}"; filename*=UTF-8''${extValue(f.name)}`,
      'x-content-type-options': 'nosniff',
      'content-security-policy': 'sandbox',
      'cache-control': 'private, no-store',
    },
  });
}

/**
 * Registers the file routes. Browser (signed in): `POST /api/sessions/:id/files` (raw body upload,
 * `x-uncage-upload: 1`, `x-uncage-filename`, optional `idempotency-key`) and `GET /api/files/:id`.
 * Agent (machine token): `POST /agent/files`, `PUT /agent/files/:id/chunks/:index`,
 * `POST /agent/files/:id/complete`, `GET /agent/files/:id`. Agents on the WebSocket transport use these
 * HTTP routes for file bytes too.
 *
 * Blobs are shared by content hash: one is deleted only when no file or chunk row names it, checked
 * in the same transaction that dropped the last reference.
 */
export function registerFileRoutes(router: Router, deps: FileRoutesDeps, auth: FileRoutesAuth): void {
  const { store, blobs, external, maxFileBytes, logger } = deps;
  const nowIso = () => deps.now().toISOString();

  /** Inside a tx: of `shas`, those no row references any more; deleted here unless the store is external (then the caller deletes them after commit). */
  const dropUnreferenced = async (t: HubTx, shas: string[]): Promise<string[]> => {
    const gone: string[] = [];
    for (const sha of new Set(shas)) {
      if (await t.blobReferenced(sha)) continue;
      if (external) gone.push(sha);
      else await t.blobs.delete(sha);
    }
    return gone;
  };
  /** After commit: deletes blobs of an external store, logging (not failing) on error. */
  const deleteAfterCommit = async (shas: string[]): Promise<void> => {
    for (const sha of shas) {
      await blobs.delete(sha).catch((e: unknown) => logger.warn('uncage hub: blob delete failed', { sha256: sha, error: String(e) }));
    }
  };

  /** The bytes of a stored file; a missing blob is logged and answered as a missing file. */
  const readFile = async (f: FileRecord): Promise<Uint8Array> => {
    const bytes = await blobs.get(f.sha256);
    if (!bytes) {
      logger.warn('uncage hub: file blob is missing', { fileId: f.id, sha256: f.sha256 });
      throw notFound();
    }
    return bytes;
  };

  /* ------------------------------------------------------------------ browser */

  router.add(
    'POST',
    '/api/sessions/:id/files',
    auth.upload(async ({ req, params }, userId) => {
      const key = req.headers.get('idempotency-key');
      if (key !== null && !IDEMPOTENCY_KEY.test(key)) throw invalid('`idempotency-key` must be 1-128 printable ASCII characters');
      let name: string;
      try {
        name = safeFileName(decodeURIComponent(req.headers.get('x-uncage-filename') ?? ''));
      } catch {
        throw invalid('`x-uncage-filename` must be URI-encoded');
      }
      const mediaType = mediaTypeOf(req.headers.get('content-type'));
      // Ownership and a replay are answered before the body is read.
      const replay = await store.tx(async (t) => {
        const session = await ownSession(t, userId, params.id!);
        return key !== null ? t.findFileByIdempotencyKey(session.id, key) : null;
      });
      if (replay) {
        await req.body?.cancel().catch(() => undefined);
        return json(200, { file: fileView(replay) } satisfies UploadFileResponse);
      }
      const bytes = await readBytes(req, maxFileBytes, tooLarge(maxFileBytes));
      const pre = external ? await blobs.put(bytes) : null;
      const at = nowIso();
      const id = randomId('file_');
      const out = await store.tx(async (t) => {
        const session = await ownSession(t, userId, params.id!);
        const put = pre ?? (await t.blobs.put(bytes));
        const record: FileRecord = {
          id,
          sessionId: session.id,
          userId: session.userId,
          runId: null,
          machineId: null,
          name,
          mediaType,
          bytes: put.bytes,
          sha256: put.sha256,
          state: 'ready',
          origin: 'upload',
          chunks: 1,
          idempotencyKey: key,
          createdAt: at,
        };
        if ((await t.insertFile(record)) === 'inserted') return { file: record, created: true, gone: [] as string[] };
        // A concurrent upload with the same key won: answer its file, drop our bytes if nothing uses them.
        const existing = key !== null ? await t.findFileByIdempotencyKey(session.id, key) : null;
        if (!existing) throw new Error(`file insert conflict for ${id}`);
        return { file: existing, created: false, gone: await dropUnreferenced(t, [put.sha256]) };
      });
      await deleteAfterCommit(out.gone);
      return json(out.created ? 201 : 200, { file: fileView(out.file) } satisfies UploadFileResponse);
    }),
  );

  router.add(
    'GET',
    '/api/files/:id',
    auth.browser(async ({ url, params }, userId) => {
      const f = await store.tx(async (t) => {
        const file = await t.getFile(params.id!);
        if (!file || file.userId !== userId) return null;
        // Owned through its session (another user's file is indistinguishable from a missing one).
        const session = await t.getSession(file.sessionId);
        return session && session.userId === userId ? file : null;
      });
      if (!f) throw notFound();
      if (f.state !== 'ready') throw new HubHttpError(409, { code: 'invalid_request', message: `File ${f.id} is still uploading` });
      return fileResponse(f, await readFile(f), url.searchParams.get('inline') === '1');
    }),
  );

  /* ------------------------------------------------------------------ agent */

  /** The agent's own file (created by this machine), else 404. */
  const agentFile = async (t: HubTx, machine: MachineRecord, id: string): Promise<FileRecord> => {
    const f = await t.getFile(id);
    if (!f || f.machineId !== machine.id || f.origin !== 'agent') throw notFound();
    return f;
  };

  router.add(
    'POST',
    '/agent/files',
    auth.agent(async ({ req }, machine) => {
      const body = parse(AgentFileCreateRequestSchema, await readJson(req, AGENT_FILE_BODY_BYTES));
      if (body.bytes > maxFileBytes) throw tooLarge(maxFileBytes)();
      const name = safeFileName(body.name);
      const mediaType = mediaTypeOf(body.mediaType);
      const at = nowIso();
      const out = await store.tx(async (t) => {
        const session = await t.getSession(body.sessionId);
        if (!session || session.machineId !== machine.id) throw new HubHttpError(404, { code: 'not_found', message: 'Session not found' });
        if (body.runId !== undefined) {
          const run = await t.getRun(body.runId);
          if (!run || run.sessionId !== session.id) throw new HubHttpError(404, { code: 'not_found', message: 'Run not found' });
        }
        const record: FileRecord = {
          id: body.fileId,
          sessionId: session.id,
          userId: session.userId,
          runId: body.runId ?? null,
          machineId: machine.id,
          name,
          mediaType,
          bytes: body.bytes,
          sha256: body.sha256,
          state: 'pending',
          origin: 'agent',
          chunks: body.chunks,
          idempotencyKey: null,
          createdAt: at,
        };
        if ((await t.insertFile(record)) === 'inserted') return { file: record, created: true };
        // The id is a global key: a replay of the same announcement is answered; anything else is a conflict.
        const existing = await t.getFile(body.fileId);
        const same =
          existing &&
          existing.machineId === machine.id &&
          existing.origin === 'agent' &&
          existing.sessionId === record.sessionId &&
          existing.runId === record.runId &&
          existing.name === name &&
          existing.mediaType === mediaType &&
          existing.bytes === record.bytes &&
          existing.sha256 === record.sha256 &&
          existing.chunks === record.chunks;
        if (!same) throw new HubHttpError(409, { code: 'invalid_request', message: `fileId ${body.fileId} is already in use` });
        return { file: existing, created: false };
      });
      return json(out.created ? 201 : 200, { file: fileView(out.file) });
    }),
  );

  router.add(
    'PUT',
    '/agent/files/:id/chunks/:index',
    auth.agent(async ({ req, params }, machine) => {
      const raw = params.index!;
      const index = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(index)) throw invalid('Chunk index must be a non-negative integer');
      const f = await store.tx((t) => agentFile(t, machine, params.id!));
      if (index >= f.chunks) throw invalid(`Chunk index ${index} is out of range (the file has ${f.chunks} chunks)`);
      if (f.state !== 'pending') {
        // A replay after complete: nothing to do.
        await req.body?.cancel().catch(() => undefined);
        return new Response(null, { status: 204 });
      }
      const bytes = await readBytes(req, FILE_CHUNK_BYTES, () =>
        new HubHttpError(413, { code: 'invalid_request', message: `A chunk is at most ${FILE_CHUNK_BYTES} bytes` }),
      );
      const pre = external ? await blobs.put(bytes) : null;
      const gone = await store.tx(async (t) => {
        const cur = await t.getFile(f.id);
        if (!cur || cur.state !== 'pending') return [];
        const put = pre ?? (await t.blobs.put(bytes));
        // A replay of the same chunk changes nothing; a different body replaces it (the old blob goes if unused).
        const prev = (await t.fileChunks(f.id)).find((c) => c.index === index);
        await t.putFileChunk(f.id, index, put.sha256);
        return prev && prev.sha256 !== put.sha256 ? dropUnreferenced(t, [prev.sha256]) : [];
      });
      await deleteAfterCommit(gone);
      return new Response(null, { status: 204 });
    }),
  );

  router.add(
    'POST',
    '/agent/files/:id/complete',
    auth.agent(async ({ req, params }, machine) => {
      await req.body?.cancel().catch(() => undefined);
      const { file: f, chunks } = await store.tx(async (t) => {
        const file = await agentFile(t, machine, params.id!);
        return { file, chunks: file.state === 'pending' ? await t.fileChunks(file.id) : [] };
      });
      if (f.state !== 'pending') return json(200, { file: fileView(f) });
      const have = new Set(chunks.map((c) => c.index));
      const missing = Array.from({ length: f.chunks }, (_, i) => i).filter((i) => !have.has(i));
      if (missing.length > 0) throw invalid(`Chunks not uploaded yet: ${missing.slice(0, 20).join(', ')}`, { missing });
      // Concatenate in index order and verify size and hash before anything becomes readable.
      const parts: Uint8Array[] = [];
      let total = 0;
      for (const c of chunks) {
        const part = await blobs.get(c.sha256);
        if (!part) throw invalid(`Chunk ${c.index} is missing; upload it again`, { missing: [c.index] });
        parts.push(part);
        total += part.byteLength;
        if (total > f.bytes) break;
      }
      if (total !== f.bytes) throw invalid(`The chunks hold ${total} bytes, not the announced ${f.bytes}`);
      const all = new Uint8Array(total);
      let at = 0;
      for (const p of parts) {
        all.set(p, at);
        at += p.byteLength;
      }
      if ((await sha256Hex(all)) !== f.sha256) throw invalid('The uploaded bytes do not match the announced SHA-256');
      if (external) await blobs.put(all);
      const out = await store.tx(async (t) => {
        const cur = await t.getFile(f.id);
        if (!cur || cur.state !== 'pending') return { file: cur ?? f, gone: [] as string[] };
        if (!external) await t.blobs.put(all);
        await t.markFileReady(f.id);
        const chunkShas = await t.deleteFileChunks(f.id);
        return { file: { ...cur, state: 'ready' }, gone: await dropUnreferenced(t, chunkShas) };
      });
      await deleteAfterCommit(out.gone);
      return json(200, { file: fileView(out.file) });
    }),
  );

  router.add(
    'GET',
    '/agent/files/:id',
    auth.agent(async ({ params }, machine) => {
      const f = await store.tx(async (t) => {
        const file = await t.getFile(params.id!);
        // Only files attached to a run of a session on this machine.
        return file && file.state === 'ready' && (await t.fileAttachedOnMachine(file.id, machine.id)) ? file : null;
      });
      if (!f) throw notFound();
      return fileResponse(f, await readFile(f), false);
    }),
  );
}
