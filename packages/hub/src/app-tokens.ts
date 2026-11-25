/**
 * Reference app-token auth for clients that cannot hold a cookie (React Native, a browser extension):
 * short-lived access tokens, rotating refresh tokens with reuse detection, revocable per device.
 * Web Crypto only; tokens are random 256-bit values and only their SHA-256 is stored. Use `verify` as
 * `createHub({ getUser })`, mount `issue`/`refresh`/`revoke` on your own sign-in routes.
 */

/** One issued pair. `tokenId` names the device login (the "family") and stays the same across rotations. */
export type AppTokenRecord = {
  /** Row id: one per issued pair. */
  id: string;
  tokenId: string;
  userId: string;
  device?: Record<string, unknown>;
  accessHash: string;
  accessExpiresAt: string;
  refreshHash: string;
  refreshExpiresAt: string;
  createdAt: string;
  /** Set when the refresh token was exchanged; presenting it again is reuse. */
  rotatedAt?: string;
  revokedAt?: string;
};

export interface AppTokenStore {
  insert(r: AppTokenRecord): Promise<void>;
  getByAccessHash(hash: string): Promise<AppTokenRecord | null>;
  getByRefreshHash(hash: string): Promise<AppTokenRecord | null>;
  /**
   * Atomic rotation (one transaction / one critical section): moves row `oldId` from unrotated to rotated
   * AND inserts `next`, but only if `oldId` is unrotated and no row of its family is revoked. Returns true
   * only for the one caller that wins. A revoke can therefore never leave a live row behind: it either
   * lands before (rotate returns false) or after (it revokes the new row too).
   */
  rotate(oldId: string, next: AppTokenRecord, at: string): Promise<boolean>;
  /**
   * Revokes every row of the family; returns the user when something was still active, else null.
   * With `userId`, only a family of that user is touched (another user's tokenId changes nothing).
   */
  revokeFamily(tokenId: string, at: string, userId?: string): Promise<{ userId: string } | null>;
}

export type IssuedAppToken = { accessToken: string; refreshToken: string; tokenId: string; expiresAt: string };

export type AppTokensOptions = {
  store: AppTokenStore;
  now?: () => Date;
  /** Default 15 min. */
  accessTtlMs?: number;
  /** Default 30 days. */
  refreshTtlMs?: number;
  /** Called once when a device login is revoked (explicitly or by refresh-token reuse): unbind its push token. */
  onRevoke?: (t: { tokenId: string; userId: string }) => Promise<void>;
};

export type AppTokens = {
  issue(userId: string, device?: Record<string, unknown>): Promise<IssuedAppToken>;
  /** Usable as the hub's `getUser`: `Authorization: Bearer <accessToken>`. */
  verify(req: Request): Promise<{ id: string; tokenId: string } | null>;
  /**
   * Rotation: the old refresh token dies. A refresh token presented twice revokes the whole family. The
   * previous access token stays valid until its own expiry (default 15 min); revoke() kills it at once.
   */
  refresh(refreshToken: string): Promise<IssuedAppToken | null>;
  /**
   * Ends a device login. Pass the signed-in user (`{ userId }`, from `verify`) when the tokenId comes
   * from a request: a tokenId of another user is then a no-op.
   */
  revoke(tokenId: string, opts?: { userId?: string }): Promise<void>;
  /**
   * Ends the device login a refresh token belongs to (rotated or expired included): sign-out for an app
   * whose access token has already expired. Returns whether the token was known.
   */
  revokeByRefreshToken(refreshToken: string): Promise<boolean>;
};

const ACCESS_PREFIX = 'uat_';
const REFRESH_PREFIX = 'urt_';

function randomToken(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return prefix + btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createAppTokens(opts: AppTokensOptions): AppTokens {
  const { store } = opts;
  const now = opts.now ?? (() => new Date());
  const accessTtl = opts.accessTtlMs ?? 900_000;
  const refreshTtl = opts.refreshTtlMs ?? 2_592_000_000;

  async function mint(
    userId: string,
    tokenId: string,
    device?: Record<string, unknown>,
  ): Promise<{ record: AppTokenRecord; issued: IssuedAppToken }> {
    const accessToken = randomToken(ACCESS_PREFIX);
    const refreshToken = randomToken(REFRESH_PREFIX);
    const t = now().getTime();
    const expiresAt = new Date(t + accessTtl).toISOString();
    const record: AppTokenRecord = {
      id: crypto.randomUUID(),
      tokenId,
      userId,
      ...(device ? { device } : {}),
      accessHash: await sha256Hex(accessToken),
      accessExpiresAt: expiresAt,
      refreshHash: await sha256Hex(refreshToken),
      refreshExpiresAt: new Date(t + refreshTtl).toISOString(),
      createdAt: new Date(t).toISOString(),
    };
    return { record, issued: { accessToken, refreshToken, tokenId, expiresAt } };
  }

  async function revokeFamily(tokenId: string, userId?: string): Promise<void> {
    const hit = await store.revokeFamily(tokenId, now().toISOString(), userId);
    if (hit) await opts.onRevoke?.({ tokenId, userId: hit.userId });
  }

  return {
    async issue(userId, device) {
      const { record, issued } = await mint(userId, crypto.randomUUID(), device);
      await store.insert(record);
      return issued;
    },

    async verify(req) {
      const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
      if (!m || !m[1]!.startsWith(ACCESS_PREFIX)) return null;
      const r = await store.getByAccessHash(await sha256Hex(m[1]!));
      if (!r || r.revokedAt || Date.parse(r.accessExpiresAt) <= now().getTime()) return null;
      return { id: r.userId, tokenId: r.tokenId };
    },

    async refresh(refreshToken) {
      if (!refreshToken.startsWith(REFRESH_PREFIX)) return null;
      const r = await store.getByRefreshHash(await sha256Hex(refreshToken));
      if (!r || r.revokedAt) return null;
      if (r.rotatedAt) {
        await revokeFamily(r.tokenId); // reuse: assume theft, end the device login
        return null;
      }
      if (Date.parse(r.refreshExpiresAt) <= now().getTime()) return null;
      const { record, issued } = await mint(r.userId, r.tokenId, r.device);
      if (!(await store.rotate(r.id, record, now().toISOString()))) {
        await revokeFamily(r.tokenId); // lost a race with another use of the token (or a revoke): end the family
        return null;
      }
      return issued;
    },

    revoke: (tokenId, o) => revokeFamily(tokenId, o?.userId),

    async revokeByRefreshToken(refreshToken) {
      if (!refreshToken.startsWith(REFRESH_PREFIX)) return false;
      const r = await store.getByRefreshHash(await sha256Hex(refreshToken));
      if (!r) return false;
      await revokeFamily(r.tokenId, r.userId);
      return true;
    },
  };
}

/** In-memory store for tests and single-process sites; `dump()` exposes the rows (hashes only). */
export function memoryAppTokenStore(): AppTokenStore & { dump(): AppTokenRecord[] } {
  const rows = new Map<string, AppTokenRecord>();
  const find = (f: (r: AppTokenRecord) => boolean) => [...rows.values()].find(f) ?? null;
  return {
    async insert(r) {
      rows.set(r.id, { ...r });
    },
    async getByAccessHash(h) {
      return find((r) => r.accessHash === h);
    },
    async getByRefreshHash(h) {
      return find((r) => r.refreshHash === h);
    },
    async rotate(oldId, next, at) {
      const r = rows.get(oldId);
      if (!r || r.rotatedAt || [...rows.values()].some((x) => x.tokenId === r.tokenId && x.revokedAt)) return false;
      r.rotatedAt = at;
      rows.set(next.id, { ...next });
      return true;
    },
    async revokeFamily(tokenId, at, owner) {
      if (owner !== undefined && [...rows.values()].some((r) => r.tokenId === tokenId && r.userId !== owner)) return null;
      let userId: string | null = null;
      for (const r of rows.values()) {
        if (r.tokenId !== tokenId || r.revokedAt) continue;
        r.revokedAt = at;
        userId = r.userId;
      }
      return userId === null ? null : { userId };
    },
    dump: () => [...rows.values()],
  };
}
