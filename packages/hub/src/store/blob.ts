import type { SqlPool } from './types.js';
import type { Tables } from './sql.js';

/** Content-addressed byte storage, keyed by lowercase hex SHA-256. All methods are idempotent. */
export type BlobStore = {
  put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  get(sha256: string): Promise<Uint8Array | null>;
  has(sha256: string): Promise<boolean>;
  delete(sha256: string): Promise<void>;
};

const HEX = /^[0-9a-f]{64}$/;

/** Lowercase hex SHA-256 (Web Crypto). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  let out = '';
  for (const b of digest) out += b.toString(16).padStart(2, '0');
  return out;
}

/** True for a well-formed lowercase hex SHA-256. */
export const isSha256 = (s: string): boolean => HEX.test(s);

/** The default BlobStore: rows of `<prefix>blobs` (`bytea`) in the hub's own database. */
export function sqlBlobStore(pool: Pick<SqlPool, 'query'>, t: Tables, now: () => Date = () => new Date()): BlobStore {
  return {
    async put(bytes) {
      const sha256 = await sha256Hex(bytes);
      await pool.query(
        `INSERT INTO ${t.blobs} (sha256, bytes, size, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (sha256) DO NOTHING`,
        [sha256, bytes, bytes.byteLength, now().toISOString()],
      );
      return { sha256, bytes: bytes.byteLength };
    },
    async get(sha256) {
      if (!HEX.test(sha256)) return null;
      const { rows } = await pool.query<{ bytes: unknown }>(`SELECT bytes FROM ${t.blobs} WHERE sha256 = $1`, [sha256]);
      const v = rows[0]?.bytes;
      if (v === undefined || v === null) return null;
      // pg returns a Buffer, PGlite a Uint8Array: hand out a plain Uint8Array either way.
      return v instanceof Uint8Array ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v as ArrayBuffer);
    },
    async has(sha256) {
      if (!HEX.test(sha256)) return false;
      const { rows } = await pool.query(`SELECT 1 FROM ${t.blobs} WHERE sha256 = $1`, [sha256]);
      return rows.length > 0;
    },
    async delete(sha256) {
      if (!HEX.test(sha256)) return;
      await pool.query(`DELETE FROM ${t.blobs} WHERE sha256 = $1`, [sha256]);
    },
  };
}
