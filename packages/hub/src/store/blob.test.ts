import { describe, expect, it } from 'vitest';
import { sha256Hex, sqlBlobStore } from './blob.js';
import { tableNames } from './sql.js';

describe('sqlBlobStore', () => {
  it('a read is a copy: a pooled pg Buffer reused afterwards does not change the bytes handed out', async () => {
    const data = new TextEncoder().encode('the bytes of a blob');
    const sha = await sha256Hex(data);
    // pg hands out Buffers that may be views into one shared slab that it reuses for later reads.
    const slab = Buffer.alloc(4096, 0xaa);
    data.forEach((b, i) => (slab[100 + i] = b));
    const view = slab.subarray(100, 100 + data.byteLength);
    const pool = { query: async () => ({ rows: [{ bytes: view }] }) } as never;
    const got = (await sqlBlobStore(pool, tableNames('uncage_')).get(sha))!;
    slab.fill(0x55); // the pool reuses its memory
    expect(got.byteLength).toBe(data.byteLength);
    expect(got.byteOffset).toBe(0);
    expect(got.buffer.byteLength).toBe(data.byteLength);
    expect(await sha256Hex(got)).toBe(sha);
  });
});
