import { describe, expect, it } from 'vitest';
import {
  AgentFileCreateRequestSchema,
  AttachmentRefSchema,
  FILE_CHUNK_BYTES,
  FileViewSchema,
  MAX_FILE_BYTES_DEFAULT,
  MAX_RUN_ATTACHMENTS,
  SPILL_FIELD_BYTES,
  SPILL_PREVIEW_BYTES,
} from './files.js';

const sha = 'a'.repeat(64);
const create = { fileId: 'f1', sessionId: 's1', name: 'a.txt', mediaType: 'text/plain', bytes: 10, sha256: sha, chunks: 1 };

describe('files', () => {
  it('has the agreed limits', () => {
    expect([MAX_FILE_BYTES_DEFAULT, FILE_CHUNK_BYTES, MAX_RUN_ATTACHMENTS, SPILL_FIELD_BYTES, SPILL_PREVIEW_BYTES]).toEqual([
      26_214_400, 1_048_576, 20, 262_144, 65_536,
    ]);
  });
  it('FileViewSchema keeps unknown state values', () => {
    const f = { id: 'f', sessionId: 's', name: 'n', mediaType: 'x/y', bytes: 1, sha256: sha, state: 'quarantined', origin: 'mail', createdAt: 't', extra: 1 };
    expect(FileViewSchema.parse(f)).toMatchObject({ state: 'quarantined', origin: 'mail', extra: 1 });
  });
  it('AttachmentRef parses', () => {
    expect(AttachmentRefSchema.safeParse({ fileId: 'f', name: 'n', mediaType: 'x/y', bytes: 1, sha256: sha }).success).toBe(true);
  });
  it('AgentFileCreateRequest rejects chunks inconsistent with bytes', () => {
    expect(AgentFileCreateRequestSchema.safeParse(create).success).toBe(true);
    expect(AgentFileCreateRequestSchema.safeParse({ ...create, bytes: 0, chunks: 1 }).success).toBe(true);
    expect(AgentFileCreateRequestSchema.safeParse({ ...create, bytes: FILE_CHUNK_BYTES, chunks: 1 }).success).toBe(true);
    expect(AgentFileCreateRequestSchema.safeParse({ ...create, bytes: FILE_CHUNK_BYTES + 1, chunks: 1 }).success).toBe(false);
    expect(AgentFileCreateRequestSchema.safeParse({ ...create, bytes: 10, chunks: 2 }).success).toBe(false);
  });
  it('fileId must match ID_PATTERN', () => {
    expect(AgentFileCreateRequestSchema.safeParse({ ...create, fileId: '../x' }).success).toBe(false);
  });
});
