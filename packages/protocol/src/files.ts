import { z } from 'zod';
import { IdSchema } from './ids.js';

/** Default per-file limit (25 MiB); `createHub({ maxFileBytes })` overrides it. */
export const MAX_FILE_BYTES_DEFAULT = 26_214_400;
/** Size of one agent upload chunk (1 MiB). */
export const FILE_CHUNK_BYTES = 1_048_576;
/** Most attachments one run takes. */
export const MAX_RUN_ATTACHMENTS = 20;
/** A string field above this many bytes is spilled to a file by the agent. */
export const SPILL_FIELD_BYTES = 262_144;
/** The UTF-8-safe preview left in a spilled field. */
export const SPILL_PREVIEW_BYTES = 65_536;

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const Bytes = z.number().int().nonnegative();

/** Known file states and origins are open strings on the wire (I5). */
export type FileState = 'pending' | 'ready' | (string & {});
export type FileOrigin = 'upload' | 'agent' | (string & {});

export const FileViewSchema = z.looseObject({
  id: z.string(),
  sessionId: z.string(),
  name: z.string(),
  mediaType: z.string(),
  bytes: Bytes,
  sha256: z.string(),
  state: z.string(),
  origin: z.string(),
  createdAt: z.string(),
});
export type FileView = {
  id: string;
  sessionId: string;
  name: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  state: FileState;
  origin: FileOrigin;
  createdAt: string;
};

/** `POST /api/sessions/:id/files` 201 body. */
export const UploadFileResponseSchema = z.looseObject({ file: FileViewSchema });
export type UploadFileResponse = { file: FileView };

/** A file attached to a run, as `run.queued` and `startRun` carry it. */
export const AttachmentRefSchema = z.looseObject({
  fileId: z.string(),
  name: z.string(),
  mediaType: z.string(),
  bytes: Bytes,
  sha256: z.string(),
});
export type AttachmentRef = { fileId: string; name: string; mediaType: string; bytes: number; sha256: string };

/** A file an event points at. */
export const FileRefSchema = z.looseObject({
  fileId: z.string(),
  name: z.string(),
  mediaType: z.string(),
  bytes: Bytes,
});
export type FileRef = { fileId: string; name: string; mediaType: string; bytes: number };

/** The named top-level string field of the payload holds only a preview; the whole value is in `file`. */
export const SpilledFieldSchema = z.looseObject({ field: z.string(), file: FileRefSchema });
export type SpilledField = { field: string; file: FileRef };
/** Any event payload may carry this; an unreadable value is dropped (I5). */
export const SpilledFieldsSchema = z.array(SpilledFieldSchema).optional().catch(undefined);

/** Number of chunks an upload of `bytes` bytes takes (at least one, so an empty file still completes). */
export function chunkCount(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / FILE_CHUNK_BYTES));
}

/** `POST /agent/files` body: announces a file the agent will upload in `chunks` chunks. */
export const AgentFileCreateRequestSchema = z
  .looseObject({
    fileId: IdSchema,
    sessionId: IdSchema,
    runId: IdSchema.optional(),
    name: z.string().min(1),
    mediaType: z.string().min(1),
    bytes: Bytes,
    sha256: Sha256,
    chunks: z.number().int().positive(),
  })
  .refine((r) => r.chunks === chunkCount(r.bytes), { message: 'chunks inconsistent with bytes', path: ['chunks'] });
export type AgentFileCreateRequest = {
  fileId: string;
  sessionId: string;
  runId?: string;
  name: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  chunks: number;
};

/** `POST /agent/files/:id/complete` 200 body. */
export const AgentFileCompleteResponseSchema = z.looseObject({ file: FileViewSchema });
export type AgentFileCompleteResponse = { file: FileView };
