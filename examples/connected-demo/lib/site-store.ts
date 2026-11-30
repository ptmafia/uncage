import type { SqlClient, SqlPool } from '@uncage/hub';
import type { AppTokenRecord, AppTokenStore } from '@uncage/hub/app-tokens';

const LOCK = 827_561_482;
const RECORD = `id, token_id AS "tokenId", user_id AS "userId", device,
  access_hash AS "accessHash", access_expires_at AS "accessExpiresAt",
  refresh_hash AS "refreshHash", refresh_expires_at AS "refreshExpiresAt",
  created_at AS "createdAt", rotated_at AS "rotatedAt", revoked_at AS "revokedAt"`;

/** The site owns app tokens and push registrations. All instances on the same Postgres see them. */
export async function createSiteStore(pool: SqlPool) {
  async function transaction<T>(fn: (db: SqlClient) => Promise<T>): Promise<T> {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const result = await fn(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  await transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
    await db.query(`CREATE TABLE IF NOT EXISTS demo_app_tokens (
      id text PRIMARY KEY,
      token_id text NOT NULL,
      user_id text NOT NULL,
      device jsonb,
      access_hash text NOT NULL UNIQUE,
      access_expires_at text NOT NULL,
      refresh_hash text NOT NULL UNIQUE,
      refresh_expires_at text NOT NULL,
      created_at text NOT NULL,
      rotated_at text,
      revoked_at text
    )`);
    await db.query('CREATE INDEX IF NOT EXISTS demo_app_token_family ON demo_app_tokens (token_id)');
    await db.query(`CREATE TABLE IF NOT EXISTS demo_app_push_tokens (
      token text PRIMARY KEY,
      user_id text NOT NULL,
      token_id text NOT NULL,
      platform text NOT NULL
    )`);
    await db.query('CREATE INDEX IF NOT EXISTS demo_app_push_user ON demo_app_push_tokens (user_id)');
    await db.query('CREATE INDEX IF NOT EXISTS demo_app_push_family ON demo_app_push_tokens (token_id)');
  });

  const lockFamily = (db: SqlClient, tokenId: string) => db.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK, tokenId]);

  async function insert(db: Pick<SqlClient, 'query'>, row: AppTokenRecord): Promise<void> {
    await db.query(`INSERT INTO demo_app_tokens
      (id, token_id, user_id, device, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [row.id, row.tokenId, row.userId, row.device ?? null,
      row.accessHash, row.accessExpiresAt, row.refreshHash, row.refreshExpiresAt, row.createdAt]);
  }

  async function byHash(column: 'access_hash' | 'refresh_hash', hash: string): Promise<AppTokenRecord | null> {
    const { rows } = await pool.query<AppTokenRecord>(`SELECT ${RECORD} FROM demo_app_tokens WHERE ${column} = $1`, [hash]);
    return rows[0] ?? null;
  }

  const appTokens: AppTokenStore = {
    insert: (row) => insert(pool, row),
    getByAccessHash: (hash) => byHash('access_hash', hash),
    getByRefreshHash: (hash) => byHash('refresh_hash', hash),
    rotate: (oldId, next, at) => transaction(async (db) => {
      await lockFamily(db, next.tokenId);
      const { rows } = await db.query(`UPDATE demo_app_tokens SET rotated_at = $3
        WHERE id = $1 AND token_id = $2 AND rotated_at IS NULL AND revoked_at IS NULL RETURNING id`, [oldId, next.tokenId, at]);
      if (rows.length === 0) return false;
      await insert(db, next);
      return true;
    }),
    revokeFamily: (tokenId, at, userId) => transaction(async (db) => {
      await lockFamily(db, tokenId);
      const { rows } = await db.query<{ userId: string }>(`UPDATE demo_app_tokens SET revoked_at = $2
        WHERE token_id = $1 AND revoked_at IS NULL AND ($3::text IS NULL OR user_id = $3) RETURNING user_id AS "userId"`, [tokenId, at, userId ?? null]);
      return rows[0] ?? null;
    }),
  };

  return {
    ...appTokens,
    async bindPush(userId: string, tokenId: string, token: string, platform: 'ios' | 'android'): Promise<boolean> {
      return transaction(async (db) => {
        await lockFamily(db, tokenId);
        const { rows } = await db.query(`INSERT INTO demo_app_push_tokens (token, user_id, token_id, platform)
          SELECT $1, $2, $3, $4 WHERE EXISTS (
            SELECT 1 FROM demo_app_tokens WHERE token_id = $3 AND user_id = $2 AND revoked_at IS NULL
          ) ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, token_id = EXCLUDED.token_id,
            platform = EXCLUDED.platform RETURNING token`, [token, userId, tokenId, platform]);
        return rows.length > 0;
      });
    },
    async deletePush(token: string, tokenId?: string): Promise<void> {
      await pool.query('DELETE FROM demo_app_push_tokens WHERE token = $1 AND ($2::text IS NULL OR token_id = $2)', [token, tokenId ?? null]);
    },
    async unbindFamily(tokenId: string): Promise<void> {
      await pool.query('DELETE FROM demo_app_push_tokens WHERE token_id = $1', [tokenId]);
    },
    async tokensFor(userId: string): Promise<string[]> {
      const { rows } = await pool.query<{ token: string }>(`SELECT p.token FROM demo_app_push_tokens p
        WHERE p.user_id = $1 AND EXISTS (
          SELECT 1 FROM demo_app_tokens a WHERE a.token_id = p.token_id AND a.revoked_at IS NULL AND a.refresh_expires_at > $2
        )`, [userId, new Date().toISOString()]);
      return rows.map(({ token }) => token);
    },
  };
}
