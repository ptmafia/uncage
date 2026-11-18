import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHub, type Hub, type HubStore, type MachineConnectedEvent } from '@uncage/hub';
import { pgliteHubStore } from '@uncage/hub/node';
import type { CapabilityManifest, MachineView, PairInfoResponse, RuntimeMeta, TicketIssueResponse } from '@uncage/protocol';
import { fileSecretStore } from '../secrets/file.js';
import type { SecretStore } from '../secrets/index.js';
import { GrantStore } from '../trust/grant-store.js';
import { loadSigningKey } from '../trust/signing.js';
import type { GrantTextRuntime } from '../trust/confirm-text.js';

/**
 * Test support for pairing (not exported from the package): an in-process hub (`@uncage/hub`
 * `handle()`, no sockets; the agent's tests cannot use `@uncage/testkit`, which depends on this
 * package) with a fake signed-in browser.
 */

export const SITE = 'https://site.test';
export const HUB_URL = `${SITE}/uncage`;
const USER_HEADER = 'x-test-user';

export type PairingHub = {
  /** The hub currently serving (replaced by `reconfigure`). */
  readonly hub: Hub;
  store: HubStore;
  /** The agent's `fetch`: every request goes to `hub.handle()` unauthenticated (no browser session). */
  fetch: typeof fetch;
  /** Requests the agent made through `fetch`, as `METHOD path`. */
  calls: string[];
  /** The test clock (ticket and code expiry); move it with `advance`. */
  advance(ms: number): void;
  /** Connection notices the hub handed to `onMachineConnected`. */
  notices: MachineConnectedEvent[];
  /**
   * What the site's pair page does for a signed-in `user` who clicks "connect": `GET /api/pair`
   * with the page URL's parameters, then `POST /api/pair/approve`. Returns the info shown and the
   * loopback redirect.
   */
  approve(pairUrl: string, user?: string): Promise<{ info: PairInfoResponse; redirect: string }>;
  issueTicket(user?: string): Promise<TicketIssueResponse>;
  machines(user?: string): Promise<MachineView[]>;
  /** `POST /api/machines/:id/revoke` from the site, as `user`. */
  revokeMachine(id: string, user?: string): Promise<void>;
  /** A site redeploy: closes the hub and starts a new one over the same store serving `capabilities`. */
  reconfigure(capabilities: CapabilityManifest): Promise<void>;
  close(): Promise<void>;
};

export async function startPairingHub(o: { capabilities?: CapabilityManifest; longPollMs?: number } = {}): Promise<PairingHub> {
  const store = await pgliteHubStore({});
  let nowMs = Date.now();
  const notices: MachineConnectedEvent[] = [];
  const make = (capabilities: CapabilityManifest | undefined) => createHub({
    publicUrl: SITE,
    store,
    getUser: async (req) => {
      const id = req.headers.get(USER_HEADER);
      return id ? { id } : null;
    },
    now: () => new Date(nowMs),
    longPollMs: o.longPollMs ?? 200,
    pollIntervalMs: 50,
    onMachineConnected: (e) => {
      notices.push(e);
    },
    ...(capabilities && { capabilities }),
  });
  let hub = make(o.capabilities);
  const calls: string[] = [];

  const browser = async (method: 'GET' | 'POST', pathAndQuery: string, user: string, body?: unknown): Promise<unknown> => {
    const res = await hub.handle(
      new Request(`${HUB_URL}/api${pathAndQuery}`, {
        method,
        headers: { [USER_HEADER]: user, origin: SITE, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    if (!res || res.status >= 300) throw new Error(`${method} ${pathAndQuery}: ${res?.status} ${await res?.text()}`);
    return res.status === 204 ? null : res.json();
  };

  return {
    get hub() {
      return hub;
    },
    store,
    calls,
    notices,
    advance(ms) {
      nowMs += ms;
    },
    fetch: async (input, init) => {
      const req = new Request(input, init);
      req.signal.throwIfAborted();
      calls.push(`${req.method} ${new URL(req.url).pathname}`);
      const res = await hub.handle(req);
      return res ?? new Response('Not Found', { status: 404 });
    },
    async approve(pairUrl, user = 'u1') {
      const u = new URL(pairUrl);
      const q = (k: string) => u.searchParams.get(k) ?? '';
      const params = new URLSearchParams({ challenge: q('challenge'), callback: q('callback'), state: q('state') });
      const info = (await browser('GET', `/pair?${params.toString()}`, user)) as PairInfoResponse;
      const { redirect } = (await browser('POST', '/pair/approve', user, { challenge: q('challenge'), callback: q('callback'), state: q('state') })) as {
        redirect: string;
      };
      return { info, redirect };
    },
    issueTicket: async (user = 'u1') => (await browser('POST', '/pair/tickets', user, {})) as TicketIssueResponse,
    machines: async (user = 'u1') => ((await browser('GET', '/machines', user)) as { machines: MachineView[] }).machines,
    async revokeMachine(id, user = 'u1') {
      await browser('POST', `/machines/${encodeURIComponent(id)}/revoke`, user, {});
    },
    async reconfigure(capabilities) {
      await hub.close();
      hub = make(capabilities);
    },
    async close() {
      await hub.close();
      await store.close();
    },
  };
}

/** A fresh agent home with a file secret store and a grant store signed by a fresh key. */
export async function agentHome(): Promise<{ home: string; secrets: SecretStore; grants: GrantStore }> {
  const home = await mkdtemp(join(tmpdir(), 'uncage-pair-'));
  const secrets = fileSecretStore(home);
  const grants = new GrantStore({ home, key: await loadSigningKey(secrets) });
  return { home, secrets, grants };
}

const CLAUDE: RuntimeMeta = {
  id: 'claude',
  displayName: 'Claude Code',
  stateEnv: 'CLAUDE_CONFIG_DIR',
  credentialEnv: [],
  requiredEnv: [],
  modelHosts: ['api.anthropic.com'],
};

/** The runtimes a confirmation lists in these tests. */
export const TEST_RUNTIMES: GrantTextRuntime[] = [{ meta: CLAUDE, isolation: 'isolated', available: true }];
