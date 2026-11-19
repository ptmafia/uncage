import { createHub, memoryBus, type Hub, type HubOptions, type HubStore, type SiteTool } from '@uncage/hub';
import { pgliteHubStore } from '@uncage/hub/node';
import { PROTOCOL } from '@uncage/protocol';
import { issueMachineToken } from './machines.js';

export type HubHarnessOptions = {
  /** Hub instances sharing one store (default 1). */
  nodes?: number;
  /**
   * `memory` (default): each node gets its OWN memory bus, so a write on one node never wakes a
   * reader on another; cross-node delivery relies on polling. `poll`: no hints at all.
   */
  bus?: 'memory' | 'poll';
  /** Owner of the machine (default `u1`). */
  user?: string;
  tools?: SiteTool[];
  /** The site's public URL (default `https://site.test`): browsers posting from another origin are refused. */
  publicUrl?: string;
  /** The site's capability manifest (default: the hub's, `maxPermission: 'read'`). */
  capabilities?: HubOptions['capabilities'];
  /** Display labels by user id (`getUser` returns `{ id, label }`; the pair page shows the label). */
  userLabels?: Record<string, string>;
  /** The hub's `clientIp` (default: none, so machine IPs are unknown). */
  clientIp?: HubOptions['clientIp'];
  longPollMs?: number;
  streamMaxMs?: number;
  pollIntervalMs?: number;
  /**
   * The store every node shares (default: a fresh in-memory PGlite store, closed with the harness).
   * A store passed here must be empty of machine `m1`; it stays open after `close()`.
   */
  store?: HubStore;
};

export type HubHarness = {
  hubs: Hub[];
  store: HubStore;
  /** Mount point of every hub, e.g. `https://site.test/uncage`. */
  baseUrl: string;
  /** A `fetch` that calls `hubs[nodeIndex].handle()` directly as `user` (default node 0). */
  fetchAs(user: string, nodeIndex?: number): typeof fetch;
  machineId: string;
  /** Bearer token of `machineId` (owned by the harness user). */
  machineToken: string;
  close(): Promise<void>;
};

/** Header the harness `getUser` reads. */
export const HARNESS_USER_HEADER = 'x-uncage-test-user';
const PUBLIC_URL = 'https://site.test';
const BASE_PATH = '/uncage';

/**
 * Starts `nodes` hubs over one store (in-memory PGlite unless `store` is given), with one machine
 * registered for `user`.
 * No sockets: `fetchAs` hands each `Request` to a hub's `handle()`.
 */
export async function startHubHarness(opts: HubHarnessOptions = {}): Promise<HubHarness> {
  const nodes = opts.nodes ?? 1;
  const user = opts.user ?? 'u1';
  const ownsStore = !opts.store;
  const store = opts.store ?? (await pgliteHubStore({}));
  const at = new Date().toISOString();
  const machineId = 'm1';
  const machineToken = await issueMachineToken(store, {
    id: machineId,
    userId: user,
    name: 'fake-machine',
    os: 'fake',
    agentVersion: '0.0.0',
    protocol: PROTOCOL.max,
    createdAt: at,
    lastSeenAt: at,
  });

  const getUser: HubOptions['getUser'] = async (req) => {
    const id = req.headers.get(HARNESS_USER_HEADER);
    if (!id) return null;
    const label = opts.userLabels?.[id];
    return label !== undefined ? { id, label } : { id };
  };
  const hubs = Array.from({ length: nodes }, (_, i) =>
    createHub({
      publicUrl: opts.publicUrl ?? PUBLIC_URL,
      basePath: BASE_PATH,
      store,
      bus: opts.bus === 'poll' ? 'poll' : memoryBus(),
      getUser,
      nodeId: `node_${i}`,
      ...(opts.tools ? { tools: opts.tools } : {}),
      ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
      ...(opts.clientIp ? { clientIp: opts.clientIp } : {}),
      ...(opts.longPollMs !== undefined ? { longPollMs: opts.longPollMs } : {}),
      ...(opts.streamMaxMs !== undefined ? { streamMaxMs: opts.streamMaxMs } : {}),
      ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
    }),
  );

  const fetchAs = (asUser: string, nodeIndex = 0): typeof fetch => {
    const hub = hubs[nodeIndex];
    if (!hub) throw new Error(`startHubHarness: no node ${nodeIndex} (have ${hubs.length})`);
    return async (input, init) => {
      const req = new Request(input, init);
      req.headers.set(HARNESS_USER_HEADER, asUser);
      req.signal.throwIfAborted();
      const res = await hub.handle(req);
      // Like a real fetch, an aborted request rejects instead of answering.
      req.signal.throwIfAborted();
      return res ?? new Response('Not a hub route', { status: 404 });
    };
  };

  let closed: Promise<void> | undefined;
  return {
    hubs,
    store,
    baseUrl: `${opts.publicUrl ?? PUBLIC_URL}${BASE_PATH}`,
    fetchAs,
    machineId,
    machineToken,
    close: () =>
      (closed ??= (async () => {
        try {
          await Promise.all(hubs.map((h) => h.close()));
        } finally {
          if (ownsStore) await store.close();
        }
      })()),
  };
}
