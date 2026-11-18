import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GrantStore,
  confirmGrant,
  connectLoopback,
  connectTicket,
  createAgent,
  createGrantGuard,
  loadSigningKey,
  loadSiteOptions,
  openSecretStore,
  readAudit,
  sandboxedRunEnvironment,
  siteDir,
  workspaceDir,
  type Agent,
  type AuditEntry,
  type ConnectResult,
  type CredentialBroker,
  type PrepareArgs,
  type PreparedExec,
  type RunEnvironment,
  type RuntimeSource,
  type SandboxKind,
  type SecretStore,
} from '@uncage/agent';
import { createHub, type Hub, type HubStore, type MachineConnectedEvent } from '@uncage/hub';
import { pgliteHubStore } from '@uncage/hub/node';
import { manifestHash, type CapabilityManifest, type HubEvent, type MachineView, type PairInfoResponse, type TicketIssueResponse } from '@uncage/protocol';

/** The site every trust harness serves: its origin and hub URL (site key `site.test`). */
export const TRUST_SITE = 'https://site.test';
export const TRUST_HUB_URL = `${TRUST_SITE}/uncage`;
const USER_HEADER = 'x-trust-user';
const JSON_HEADERS = { 'content-type': 'application/json' };
/** `none` mode never shows a dialog; any attempt fails the pairing. */
const NO_DIALOG = async (): Promise<never> => {
  throw new Error('the trust harness shows no dialog');
};
const TERMINAL_RUN_STATES = ['completed', 'failed', 'cancelled', 'incomplete'];

/** The site's hub, in process (`hub.handle()`, no sockets), with a test clock and a signed-in browser. */
export type TrustHub = {
  /** The hub currently serving (replaced by `reconfigure`). */
  readonly hub: Hub;
  store: HubStore;
  /** The agent's `fetch`: every request goes to `hub.handle()` unauthenticated (no browser session). */
  fetch: typeof fetch;
  /** Moves the hub's clock (ticket and pairing code expiry). */
  advance(ms: number): void;
  /** Connection notices the hub handed to `onMachineConnected`. */
  notices: MachineConnectedEvent[];
  /** A signed-in browser's `fetch` (session header and the site's `Origin`). */
  browserFetch(user?: string): typeof fetch;
  /** The site's pair page for a signed-in `user` who clicks "connect": `GET /api/pair`, `POST /api/pair/approve`. */
  approvePairing(pairUrl: string, user?: string): Promise<{ info: PairInfoResponse; redirect: string }>;
  issueTicket(user?: string): Promise<TicketIssueResponse>;
  machines(user?: string): Promise<MachineView[]>;
  revokeMachine(id: string, user?: string): Promise<void>;
  /**
   * A site redeploy: serves `capabilities` from a new hub over the same store and closes the old one;
   * requests the old one was serving fail like connections dropped by the restart.
   */
  reconfigure(capabilities: CapabilityManifest): Promise<void>;
  close(): Promise<void>;
};

/** Starts the in-process hub serving `capabilities` for `TRUST_SITE`. */
export async function startTrustHub(capabilities: CapabilityManifest): Promise<TrustHub> {
  const store = await pgliteHubStore({});
  let nowMs = Date.now();
  const notices: MachineConnectedEvent[] = [];
  const make = (m: CapabilityManifest) =>
    createHub({
      publicUrl: TRUST_SITE,
      store,
      getUser: async (req) => {
        const id = req.headers.get(USER_HEADER);
        return id ? { id } : null;
      },
      now: () => new Date(nowMs),
      longPollMs: 200,
      pollIntervalMs: 50,
      capabilities: m,
      clientIp: () => '203.0.113.7',
      onMachineConnected: (e) => {
        notices.push(e);
      },
    });
  let hub = make(capabilities);
  /** Bumped by `reconfigure`: a request the old hub was serving fails like a connection dropped by the restart. */
  let generation = 0;
  const handle = async (req: Request): Promise<Response> => {
    req.signal.throwIfAborted();
    const [gen, serving] = [generation, hub];
    const res = await serving.handle(req);
    req.signal.throwIfAborted();
    if (gen !== generation) {
      await res?.body?.cancel();
      throw new TypeError('fetch failed (the site was redeployed)');
    }
    return res ?? new Response('Not Found', { status: 404 });
  };
  const browserFetch = (user = 'u1'): typeof fetch => async (input, init) => {
    const req = new Request(input, init);
    req.headers.set(USER_HEADER, user);
    req.headers.set('origin', TRUST_SITE);
    return handle(req);
  };
  const call = async (user: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> => {
    const res = await browserFetch(user)(`${TRUST_HUB_URL}/api${path}`, {
      method,
      ...(body !== undefined && { headers: JSON_HEADERS, body: JSON.stringify(body) }),
    });
    if (res.status >= 300) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  };
  return {
    get hub() {
      return hub;
    },
    store,
    notices,
    fetch: async (input, init) => handle(new Request(input, init)),
    advance(ms) {
      nowMs += ms;
    },
    browserFetch,
    async approvePairing(pairUrl, user = 'u1') {
      const u = new URL(pairUrl);
      const q = { challenge: u.searchParams.get('challenge') ?? '', callback: u.searchParams.get('callback') ?? '', state: u.searchParams.get('state') ?? '' };
      const info = (await call(user, 'GET', `/pair?${new URLSearchParams(q).toString()}`)) as PairInfoResponse;
      const { redirect } = (await call(user, 'POST', '/pair/approve', q)) as { redirect: string };
      return { info, redirect };
    },
    issueTicket: async (user = 'u1') => (await call(user, 'POST', '/pair/tickets', {})) as TicketIssueResponse,
    machines: async (user = 'u1') => ((await call(user, 'GET', '/machines')) as { machines: MachineView[] }).machines,
    async revokeMachine(id, user = 'u1') {
      await call(user, 'POST', `/machines/${encodeURIComponent(id)}/revoke`, {});
    },
    async reconfigure(m) {
      const old = hub;
      generation++;
      hub = make(m);
      await old.close();
    },
    async close() {
      await hub.close();
      await store.close();
    },
  };
}

/** An agent home's secret store (the file store) and grant store, as `uncage connect` opens them. */
export type AgentHomeStores = { home: string; secrets: SecretStore; grants: GrantStore };

/** Opens the secret store (file) and a grant store signed by the home's key. */
export async function openAgentHome(home: string): Promise<AgentHomeStores> {
  const secrets = await openSecretStore({ home, prefer: 'file' });
  return { home, secrets, grants: new GrantStore({ home, key: await loadSigningKey(secrets) }) };
}

/**
 * Pairs `stores` with the hub the way `uncage connect` does, accepting only `acceptHash` (no TTY, no
 * dialog): `loopback` opens the pair page in a fake signed-in browser (`user`) that approves and
 * follows the redirect to the agent's `127.0.0.1` callback; `ticket` redeems `ticket` (default: one
 * `user` issues now).
 */
export async function pairAgent(
  hub: TrustHub,
  stores: AgentHomeStores,
  o: { via: 'loopback' | 'ticket'; acceptHash: string; user?: string; ticket?: string; sandbox?: SandboxKind },
): Promise<ConnectResult> {
  const user = o.user ?? 'u1';
  const base = {
    url: TRUST_SITE,
    ...stores,
    fetch: hub.fetch,
    confirm: (text: Parameters<typeof confirmGrant>[0]['text'], hash: string) =>
      confirmGrant({ text, manifestHash: hash, mode: 'none', acceptHash: o.acceptHash, deps: { isTTY: false, platform: process.platform, exec: NO_DIALOG } }),
    name: 'trust-box',
    os: `${process.platform} test`,
    runtimes: [],
    sandbox: o.sandbox ?? 'weak',
  };
  if (o.via === 'ticket') return connectTicket({ ...base, ticket: o.ticket ?? (await hub.issueTicket(user)).ticket });
  let browsing: Promise<void> | undefined;
  const result = await connectLoopback({
    ...base,
    timeoutMs: 30_000,
    openBrowser: async (url) => {
      browsing = (async () => {
        const { redirect } = await hub.approvePairing(url, user);
        const res = await fetch(redirect);
        await res.text();
        if (res.status !== 200) throw new Error(`loopback callback answered ${res.status}`);
      })();
      // Like a real browser: opening returns at once; the page goes on by itself.
      browsing.catch(() => undefined);
    },
  });
  await browsing;
  return result;
}

export type TrustHarnessOptions = {
  /** What the site serves (and the agent accepts by hash while pairing). */
  manifest: CapabilityManifest;
  runtimes: RuntimeSource[];
  /** The run environment's sandbox kind (default `weak`: no OS sandbox, the egress proxy still in front). */
  sandbox?: SandboxKind;
  /** How the agent pairs (default `loopback`). */
  pair?: 'loopback' | 'ticket';
  /** The run environment's source env (default this process's env with `HOME` = the agent home). */
  env?: Record<string, string | undefined>;
  /** Credential brokers of the run environment (default the environment's own). */
  brokers?: CredentialBroker[];
  /**
   * Called when a run's environment is about to be cleaned up (its backend ended), with the exec it
   * ran with: the sandbox profile, proxy and env are still live (deterministic in-run probes).
   */
  beforeCleanup?: (exec: PreparedExec, args: PrepareArgs) => Promise<void>;
};

/** A signed-in browser on the site (`u1`). */
export type TrustBrowser = {
  fetch: typeof fetch;
  post(path: string, body: unknown): Promise<Response>;
  /** Creates a session on the agent's machine and waits until the agent settled it; its id. */
  createSession(runtime: string): Promise<string>;
  /** `POST /api/sessions/:id/runs` (a new session for `runtime` unless `sessionId`); the run id. Throws on a non-202. */
  startRun(o: { prompt: string; runtime?: string; sessionId?: string; permission?: 'read' | 'write' | 'grant' }): Promise<{ sessionId: string; runId: string }>;
  /** `POST /api/approvals/:id/decision`; the response status. */
  approve(approvalId: string, decision: 'allow' | 'deny'): Promise<number>;
  /** The stored events of a session. */
  events(sessionId: string): Promise<HubEvent[]>;
  /** Why the agent failed the session (the error of its last `session.updated`), or null. */
  sessionError(sessionId: string): Promise<{ code: string; message: string } | null>;
  /** Waits until the run reached a terminal state; that state. */
  waitRun(runId: string, timeoutMs?: number): Promise<string>;
  /**
   * Answers every approval the session requests with `decision` until stopped; the approvals seen
   * (id, kind, title) and the decision statuses.
   */
  autoApprove(sessionId: string, decision?: 'allow' | 'deny'): { seen: Array<{ id: string; kind: string; title: string; status: number }>; stop(): Promise<void> };
};

export type TrustHarness = {
  hub: TrustHub;
  agent: Agent;
  home: string;
  siteKey: string;
  machineId: string;
  manifestHash: string;
  stores: AgentHomeStores;
  browser: TrustBrowser;
  /** The site's audit log on this computer. */
  audit(): Promise<AuditEntry[]>;
  close(): Promise<void>;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(f: () => Promise<T | undefined>, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await f();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/**
 * The trust stack end to end (spec §6): an in-process hub serving `o.manifest`; a fresh agent home
 * (file secret store, Ed25519 grant key) paired with it (`connectLoopback` with a fake browser that
 * follows the redirect, or `connectTicket`) accepting the manifest by hash; then an agent started
 * from the site registry with the keychain-style token source, the real `createGrantGuard` over the
 * signed grant, the grant store, and `sandboxedRunEnvironment` (`o.sandbox`, default `weak`).
 */
export async function trustHarness(o: TrustHarnessOptions): Promise<TrustHarness> {
  const hub = await startTrustHub(o.manifest);
  const home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-trust-')));
  let agent: Agent | undefined;
  try {
    const stores = await openAgentHome(home);
    const hash = await manifestHash(o.manifest);
    const paired = await pairAgent(hub, stores, { via: o.pair ?? 'loopback', acceptHash: hash, ...(o.sandbox && { sandbox: o.sandbox }) });
    if (paired.status !== 'connected') throw new Error(`pairing ended ${paired.status}`);
    const { grants, secrets } = stores;

    const sandboxed = sandboxedRunEnvironment({
      home,
      env: o.env ?? { ...process.env, HOME: home },
      grants: { manifest: async (site) => (await grants.get(site))?.manifest ?? null },
      sandbox: o.sandbox ?? 'weak',
      ...(o.brokers && { brokers: o.brokers }),
    });
    const hook = o.beforeCleanup;
    const environment: RunEnvironment = hook
      ? {
          ...sandboxed,
          async prepare(a) {
            const p = await sandboxed.prepare(a);
            return {
              ...p,
              cleanup: async () => {
                try {
                  await hook(p, a);
                } finally {
                  await p.cleanup();
                }
              },
            };
          },
        }
      : sandboxed;

    const sites = (await loadSiteOptions(home, secrets)).map((s) => ({ ...s, transport: 'http' as const }));
    agent = createAgent({
      home,
      sites,
      runtimes: o.runtimes,
      grants: createGrantGuard({ store: grants, siteKeyOf: (s) => s, workspaceOf: (s) => workspaceDir(home, s) }),
      grantStore: grants,
      secrets,
      environment,
      fetch: hub.fetch,
      name: 'trust-box',
      link: { backoff: { minMs: 20, maxMs: 200 }, flushDelayMs: 5 },
    });
    await agent.start();
    const a = agent;
    await until(async () => (a.status().every((s) => s.state === 'online') ? true : undefined), 10_000, 'the agent to come online');

    const browserFetch = hub.browserFetch('u1');
    const post = (path: string, body: unknown) => browserFetch(`${TRUST_HUB_URL}${path}`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });
    const events = (sessionId: string) => hub.store.tx((t) => t.readEvents(sessionId, 0, 100_000)) as Promise<HubEvent[]>;
    let keys = 0;
    const browser: TrustBrowser = {
      fetch: browserFetch,
      post,
      async createSession(runtime) {
        const res = await post('/api/sessions', { machineId: paired.machineId, runtime });
        if (res.status !== 201) throw new Error(`create session: ${res.status} ${await res.text()}`);
        const { session } = (await res.json()) as { session: { id: string } };
        await until(async () => {
          const s = await hub.store.tx((t) => t.getSession(session.id));
          return s && ['ready', 'failed'].includes(s.status) ? true : undefined;
        }, 60_000, `session ${session.id} to settle`);
        return session.id;
      },
      async startRun(r) {
        const sessionId = r.sessionId ?? (await browser.createSession(r.runtime ?? 'fake'));
        const res = await post(`/api/sessions/${sessionId}/runs`, { prompt: r.prompt, idempotencyKey: `k${++keys}`, ...(r.permission && { permission: r.permission }) });
        if (res.status !== 202) throw Object.assign(new Error(`start run: ${res.status}`), { status: res.status, body: await res.json().catch(() => null) });
        return { sessionId, runId: ((await res.json()) as { run: { id: string } }).run.id };
      },
      async approve(approvalId, decision) {
        const res = await post(`/api/approvals/${encodeURIComponent(approvalId)}/decision`, { decision });
        await res.body?.cancel();
        return res.status;
      },
      events,
      async sessionError(sessionId) {
        const updates = (await events(sessionId)).filter((e) => e.type === 'session.updated');
        return (updates.at(-1)?.payload as { error?: { code: string; message: string } } | undefined)?.error ?? null;
      },
      async waitRun(runId, timeoutMs = 10_000) {
        return until(async () => {
          const st = (await hub.store.tx((t) => t.getRun(runId)))?.state;
          return st !== undefined && TERMINAL_RUN_STATES.includes(st) ? st : undefined;
        }, timeoutMs, `run ${runId} to end`);
      },
      autoApprove(sessionId, decision = 'allow') {
        const seen: Array<{ id: string; kind: string; title: string; status: number }> = [];
        const done = new Set<string>();
        let stopped = false;
        const loop = (async () => {
          while (!stopped) {
            for (const e of await events(sessionId)) {
              if (e.type !== 'approval.requested') continue;
              const ap = (e.payload as { approval?: { id?: string; kind?: string; title?: string } }).approval;
              if (!ap?.id || done.has(ap.id)) continue;
              done.add(ap.id);
              seen.push({ id: ap.id, kind: ap.kind ?? '', title: ap.title ?? '', status: await browser.approve(ap.id, decision) });
            }
            await sleep(100);
          }
        })();
        return {
          seen,
          stop: async () => {
            stopped = true;
            await loop;
          },
        };
      },
    };

    return {
      hub,
      agent: a,
      home,
      siteKey: paired.siteKey,
      machineId: paired.machineId,
      manifestHash: hash,
      stores,
      browser,
      audit: () => readAudit(join(siteDir(home, paired.siteKey), 'audit.jsonl')),
      async close() {
        try {
          await a.stop();
        } finally {
          await hub.close();
          await rm(home, { recursive: true, force: true, maxRetries: 3 });
        }
      },
    };
  } catch (e) {
    await agent?.stop().catch(() => {});
    await hub.close().catch(() => {});
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
    throw e;
  }
}
