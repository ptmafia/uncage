import { createHub, postgresHubStore, type Hub, type SqlPool } from '@uncage/hub';
import pg from 'pg';
import { userFromRequest } from './auth.ts';

export interface Env {
  HYPERDRIVE: { connectionString: string };
  PUBLIC_URL: string;
  DEMO_SECRET: string;
  ALLOW_DEMO_LOGIN?: string;
}

export type RequestPool = SqlPool & { end(): Promise<void> };

/** Workerd sockets belong to one request, so each invocation gets its own pool. */
export function newPool(env: Env): RequestPool {
  const pool = new pg.Pool({ connectionString: env.HYPERDRIVE.connectionString, max: 4, connectionTimeoutMillis: 5000 });
  pool.on('error', (error) => {
    if (!/socket has been closed/i.test(error.message)) console.error('Postgres pool error', error);
  });
  return pool;
}

export async function makeHub(env: Env, pool: RequestPool, waitUntil: (work: Promise<unknown>) => void): Promise<Hub> {
  return createHub({
    publicUrl: env.PUBLIC_URL,
    store: await postgresHubStore({ pool }),
    bus: 'poll',
    waitUntil,
    getUser: (req) => userFromRequest(req, env.DEMO_SECRET),
    clientIp: (req) => req.headers.get('cf-connecting-ip'),
    logger: { warn: (message, detail) => console.warn(message, detail) },
  });
}
