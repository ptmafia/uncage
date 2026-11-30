import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createHub, postgresBus, postgresHubStore, type HubOptions, type HubStore } from '@uncage/hub';
import { createAppTokens } from '@uncage/hub/app-tokens';
import { pgliteHubStore, pglitePool, redisBus } from '@uncage/hub/node';
import { createExpoPusher } from '@uncage/hub/push-expo';
import { CapabilityManifestSchema, DEFAULT_MANIFEST } from '@uncage/protocol';
import pg from 'pg';
import { createAppRoutes } from './app-routes.ts';
import { cookieUser } from './auth.ts';
import { CLIENT_IP_HEADER, dataDir, isPublicDemo, publicUrl } from './config.ts';
import { postgresListen } from './db.ts';
import { demoMode, requireFaasEnv } from './mode.ts';
import { createSiteStore } from './site-store.ts';

const logger = { warn: (message: string, detail?: unknown) => console.warn(message, detail) };

export async function createDemoHub(waitUntil?: HubOptions['waitUntil']) {
  const mode = demoMode();
  if (mode === 'faas') requireFaasEnv();
  const siteUrl = publicUrl();
  const capabilities = process.env.UNCAGE_MANIFEST?.trim()
    ? CapabilityManifestSchema.parse(JSON.parse(process.env.UNCAGE_MANIFEST))
    : { ...DEFAULT_MANIFEST, shell: 'workspace', maxPermission: 'write' } as const;
  const trustedOrigins = process.env.TRUSTED_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean);
  const dbUrl = process.env.DATABASE_URL?.trim();
  const redisUrl = process.env.REDIS_URL?.trim();
  const dir = dataDir();
  if (!dbUrl) await mkdir(dir, { recursive: true });
  const pool = dbUrl
    ? new pg.Pool({ connectionString: dbUrl, max: Number(process.env.DATABASE_POOL_MAX) || 5 })
    : pglitePool(new PGlite(join(dir, 'site')));
  if (pool instanceof pg.Pool) pool.on('error', (error) => console.error('Postgres pool error', error));

  let store: HubStore | undefined;
  let bus: HubOptions['bus'];
  async function closeResources() {
    if (bus && bus !== 'poll') await bus.close().catch((error: unknown) => console.error('Bus close failed', error));
    await store?.close().catch((error: unknown) => console.error('Hub store close failed', error));
    await pool.end();
  }

  try {
    store = dbUrl ? await postgresHubStore({ pool }) : await pgliteHubStore({ dataDir: join(dir, 'hub') });
    const siteStore = await createSiteStore(pool);
    if (redisUrl) bus = await redisBus({ url: redisUrl }, { logger });
    else if (mode === 'faas') bus = 'poll';
    else if (dbUrl) bus = await postgresBus({ pool, listen: postgresListen(dbUrl) });

    const tokens = createAppTokens({ store: siteStore, onRevoke: ({ tokenId }) => siteStore.unbindFamily(tokenId) });
    const app = createAppRoutes({ tokens, store: siteStore, origin: new URL(siteUrl).origin, publicDemo: isPublicDemo() });
    const pusher = createExpoPusher({
      tokensFor: siteStore.tokensFor,
      removeToken: siteStore.deletePush,
      accessToken: process.env.EXPO_ACCESS_TOKEN,
      onError: (error) => console.error('Expo push failed', error),
      store,
    });
    const hub = createHub({
      publicUrl: siteUrl,
      store,
      bus,
      trustedOrigins,
      capabilities,
      logger,
      waitUntil,
      async getUser(req) {
        const user = cookieUser(req) ?? await tokens.verify(req);
        return user && { id: user.id, label: user.id };
      },
      clientIp: (req) => req.headers.get(CLIENT_IP_HEADER),
      onMachineConnected: ({ userId, machine, via, disconnectUrl }) => {
        console.log(`[connected-demo] ${userId}: ${machine.name} connected via ${via}. Disconnect: ${disconnectUrl}`);
      },
      onAttention: pusher.send,
    });
    return {
      hub,
      app,
      pollPushReceipts: pusher.pollReceipts,
      async close() {
        await hub.close();
        await closeResources();
      },
    };
  } catch (error) {
    await closeResources().catch((closeError: unknown) => console.error('Demo cleanup failed', closeError));
    throw error;
  }
}
