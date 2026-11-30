import type { AppTokens } from '@uncage/hub/app-tokens';
import { guestUsername, normalizeUsername } from './auth.ts';
import type { createSiteStore } from './site-store.ts';

const NO_STORE = { 'cache-control': 'no-store' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });
const noContent = () => new Response(null, { status: 204, headers: NO_STORE });
const unauthorized = () => json({ error: 'Unauthorized' }, 401);
const validPushToken = (token: unknown): token is string =>
  typeof token === 'string' && token.length <= 256 && /^(Exponent|Expo)PushToken\[[A-Za-z0-9_-]+\]$/.test(token);

async function bodyObject(req: Request): Promise<Record<string, unknown>> {
  if (req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return {};
  const body: unknown = await req.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

export function createAppRoutes({ tokens, store, origin, publicDemo = false }: {
  tokens: AppTokens;
  store: Pick<Awaited<ReturnType<typeof createSiteStore>>, 'bindPush' | 'deletePush'>;
  origin: string;
  publicDemo?: boolean;
}) {
  return {
    async signIn(req: Request): Promise<Response> {
      const from = req.headers.get('origin');
      if (from !== null && from !== origin) return json({ error: 'Cross-site request refused' }, 403);
      const { username, device } = await bodyObject(req);
      const name = publicDemo ? guestUsername() : normalizeUsername(username);
      if (!name) return json({ error: 'Enter a username of 1–32 letters, digits, underscores or hyphens' }, 400);
      const deviceName = typeof device === 'string' ? device.trim().slice(0, 120) : '';
      const pair = await tokens.issue(name, deviceName ? { name: deviceName } : undefined);
      return json({ ...pair, user: { id: name, name } });
    },
    async refresh(req: Request): Promise<Response> {
      const { refreshToken } = await bodyObject(req);
      const pair = typeof refreshToken === 'string' && refreshToken.length <= 128 ? await tokens.refresh(refreshToken) : null;
      return pair ? json(pair) : unauthorized();
    },
    async revoke(req: Request): Promise<Response> {
      const user = await tokens.verify(req);
      if (user) {
        await tokens.revoke(user.tokenId, { userId: user.id });
        return noContent();
      }
      const { refreshToken } = await bodyObject(req);
      const revoked = typeof refreshToken === 'string' && refreshToken.length <= 128 && await tokens.revokeByRefreshToken(refreshToken);
      return revoked ? noContent() : unauthorized();
    },
    async registerPush(req: Request): Promise<Response> {
      const user = await tokens.verify(req);
      if (!user) return unauthorized();
      const { token, platform } = await bodyObject(req);
      if (!validPushToken(token) || (platform !== 'ios' && platform !== 'android')) {
        return json({ error: 'Supply an Expo push token and an ios or android platform' }, 400);
      }
      return await store.bindPush(user.id, user.tokenId, token, platform) ? noContent() : unauthorized();
    },
    async deletePush(req: Request, token: string): Promise<Response> {
      const user = await tokens.verify(req);
      if (!user) return unauthorized();
      if (!validPushToken(token)) return json({ error: 'Supply an Expo push token' }, 400);
      await store.deletePush(token, user.tokenId);
      return noContent();
    },
  };
}
