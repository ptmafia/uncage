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
  /** Compare-and-set: true only for the one caller that moves the row from unrotated to rotated. */
  markRotated(id: string, at: string): Promise<boolean>;
  /** Revokes every row of the family; returns the user when something was still active, else null. */
  revokeFamily(tokenId: string, at: string): Promise<{ userId: string } | null>;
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
  /** Rotation: the old refresh token dies. A refresh token presented twice revokes the whole family. */
  refresh(refreshToken: string): Promise<IssuedAppToken | null>;
  revoke(tokenId: string): Promise<void>;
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

  async function mint(userId: string, tokenId: string, device?: Record<string, unknown>): Promise<IssuedAppToken> {
    const accessToken = randomToken(ACCESS_PREFIX);
    const refreshToken = randomToken(REFRESH_PREFIX);
    const t = now().getTime();
    const expiresAt = new Date(t + accessTtl).toISOString();
    await store.insert({
      id: crypto.randomUUID(),
      tokenId,
      userId,
      ...(device ? { device } : {}),
      accessHash: await sha256Hex(accessToken),
      accessExpiresAt: expiresAt,
      refreshHash: await sha256Hex(refreshToken),
      refreshExpiresAt: new Date(t + refreshTtl).toISOString(),
      createdAt: new Date(t).toISOString(),
    });
    return { accessToken, refreshToken, tokenId, expiresAt };
  }

  async function revokeFamily(tokenId: string): Promise<void> {
    const hit = await store.revokeFamily(tokenId, now().toISOString());
    if (hit) await opts.onRevoke?.({ tokenId, userId: hit.userId });
  }

  return {
    issue: (userId, device) => mint(userId, crypto.randomUUID(), device),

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
      if (!(await store.markRotated(r.id, now().toISOString()))) {
        await revokeFamily(r.tokenId); // lost a race with another use of the same token: also reuse
        return null;
      }
      return mint(r.userId, r.tokenId, r.device);
    },

    revoke: revokeFamily,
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
    async markRotated(id, at) {
      const r = rows.get(id);
      if (!r || r.rotatedAt || r.revokedAt) return false;
      r.rotatedAt = at;
      return true;
    },
    async revokeFamily(tokenId, at) {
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
