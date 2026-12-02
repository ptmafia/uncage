import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { postgresHubStore } from '@uncage/hub';
import { pglitePool } from '@uncage/hub/node';
import { afterAll, expect, it } from 'vitest';
import { createWorker, type Env, type ExecutionContext } from './worker.ts';

const origin = 'http://localhost:8787';
const env: Env = { PUBLIC_URL: origin, HYPERDRIVE: { connectionString: 'unused' }, DEMO_SECRET: 'a'.repeat(40) };
const pool = pglitePool(new PGlite());
afterAll(() => pool.end());

function setup() {
  const pending: Promise<unknown>[] = [];
  let ended = 0;
  const worker = createWorker({ pool: () => ({ ...pool, end: async () => { ended++; } }) });
  const ctx: ExecutionContext = {
    waitUntil(work) {
      if (this !== ctx) throw new TypeError('Illegal invocation');
      pending.push(work);
    },
  };
  const settle = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
  const call = (path: string, init?: RequestInit) => worker.fetch(new Request(`${origin}${path}`, init), env, ctx);
  return { call, settle, scheduled: () => worker.scheduled({}, env, ctx), ended: () => ended };
}

it('serves CLI discovery and releases the request pool after the response', async () => {
  const t = setup();
  const response = await t.call('/.well-known/uncage');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ hub: `${origin}/uncage`, pairPage: `${origin}/uncage/pair` });
  await t.settle();
  expect(t.ended()).toBe(1);
});

it('uses the demo cookie to authorize a hub request', async () => {
  const t = setup();
  const response = await t.call('/login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'demo' }),
  });
  expect(response.status).toBe(303);
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  const ticket = await t.call('/uncage/api/pair/tickets', {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json' },
    body: '{}',
  });
  expect(ticket.status).toBe(200);
  expect(await ticket.json()).toMatchObject({ ticket: expect.stringMatching(/^uct_/) });
  await t.settle();
});

it('refuses to approve a pair link with repeated parameters', async () => {
  const t = setup();
  const login = await t.call('/login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'demo' }),
  });
  expect(login.status).toBe(303);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const query = new URLSearchParams({
    challenge: 'A'.repeat(43),
    callback: 'http://127.0.0.1:53211/cb',
    state: 'pair',
  });
  query.append('state', 'another-state');
  const result = await t.call(`/uncage/pair?${query}`, { method: 'POST', headers: { cookie, origin } });
  expect(result.status).toBe(400);
  expect(result.headers.get('location')).toBeNull();
  await t.settle();
});

it('sweeps stale pending files in the scheduled handler', async () => {
  const t = setup();
  const store = await postgresHubStore({ pool });
  await store.tx((db) => db.insertFile({
    id: 'worker-stale-file', sessionId: 'session-fixture', userId: 'demo', runId: null, machineId: null, name: 'stale.txt',
    mediaType: 'text/plain', bytes: 1, sha256: 'f'.repeat(64), state: 'pending', origin: 'upload',
    chunks: 1, idempotencyKey: null, createdAt: '2000-01-01T00:00:00.000Z',
  }));
  t.scheduled();
  await t.settle();
  expect(await store.tx((db) => db.getFile('worker-stale-file'))).toBeNull();
  expect(t.ended()).toBe(1);
});

it('builds a Worker bundle without the hub’s Node adapter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uncage-worker-bundle-'));
  try {
    const { status, error, stdout, stderr } = spawnSync('node', ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--outdir', dir], {
      encoding: 'utf8',
      env: { ...process.env, WRANGLER_LOG_PATH: join(dir, 'wrangler.log'), WRANGLER_SEND_METRICS: 'false' },
    });
    expect(status, `${error ?? ''}\n${stdout}\n${stderr}`).toBe(0);
    const map = JSON.parse(readFileSync(join(dir, 'worker.js.map'), 'utf8')) as { sources: string[] };
    expect(map.sources.filter((s) => /pglite|node_modules\/ws\/|hub\/dist\/node\//.test(s))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
