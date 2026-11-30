import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { Agent } from '@uncage/agent';
import type { Hub, HubStore } from '@uncage/hub';
import {
  DEFAULT_MANIFEST,
  manifestHash,
  negotiate,
  type AgentFrame,
  type HubFrame,
  type ProtocolRange,
  type ProtocolVersion,
} from '@uncage/protocol';
import { fakeRuntime, fakeRuntimeSource } from '../fake-runtime.js';

const TIMEOUT_MS = 10_000;
const FUTURE_EVENT = 'message.skewFuture';

export type SkewResult =
  | { status: 'compatible'; protocol: ProtocolVersion }
  | { status: 'incompatible'; agent: ProtocolRange; hub: ProtocolRange };

type Scenario = {
  home: string;
  agent: typeof import('@uncage/agent');
  hub: typeof import('@uncage/hub');
  hubNode: typeof import('@uncage/hub/node');
  agentRange: ProtocolRange;
  hubRange: ProtocolRange;
  overrideAgentRange?: ProtocolRange;
  overrideHubRange?: ProtocolRange;
  injectFuture: boolean;
};

async function waitFor<T>(label: string, check: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

function observeChannel(hub: Hub, injectFuture: boolean) {
  const trace: {
    hellos: number;
    offered?: ProtocolRange;
    initialVersion?: ProtocolVersion;
    agentVersions: ProtocolVersion[];
    welcome?: Extract<HubFrame, { t: 'welcome' }>;
    refusal?: Extract<HubFrame, { t: 'error' }>;
    unknownFrameIgnored?: boolean;
  } = { hellos: 0, agentVersions: [] };

  const agentChannel: Hub['agentChannel'] = async (request) => {
    const channel = await hub.agentChannel(request);
    if (channel instanceof Response) return channel;
    return {
      ...channel,
      async receive(text) {
        const frame = JSON.parse(text) as AgentFrame;
        if (frame.t === 'hello') {
          trace.hellos++;
          trace.offered = frame.protocol;
          trace.initialVersion = frame.v;
          if (injectFuture) {
            trace.unknownFrameIgnored = (await channel.receive(JSON.stringify({ v: frame.v, t: 'future-frame', id: 'future' }))) === null;
          }
        } else {
          trace.agentVersions.push(frame.v);
        }
        if (injectFuture) {
          frame.futureField = true;
          if (frame.t === 'reports') {
            // Reuse a delta's sequence so the future event can appear alongside ordinary reports.
            frame.reports = frame.reports.map((report: unknown) => {
              const r = report as { kind: string; type?: string };
              return r.kind === 'event' && r.type === 'message.delta' ? { ...r, type: FUTURE_EVENT } : report;
            });
          }
        }
        const textReply = await channel.receive(JSON.stringify(frame));
        if (textReply === null) return null;
        const reply = JSON.parse(textReply) as HubFrame;
        if (reply.t === 'welcome') trace.welcome = reply;
        if (frame.t === 'hello' && reply.t === 'error') trace.refusal = reply;
        return injectFuture ? JSON.stringify({ ...reply, futureField: true }) : textReply;
      },
    };
  };
  return { trace, agentChannel };
}

async function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

/** Runs the same ticket pairing and browser lifecycle against either set of package builds. */
export async function scenario(o: Scenario): Promise<SkewResult> {
  const server = createServer();
  let store: HubStore | undefined;
  let hub: Hub | undefined;
  let detach: (() => Promise<void>) | undefined;
  let agent: Agent | undefined;
  try {
    const db = (store = await o.hubNode.pgliteHubStore());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const browserKey = crypto.randomUUID();
    hub = o.hub.createHub({
      publicUrl: origin,
      store: db,
      capabilities: DEFAULT_MANIFEST,
      getUser: async (req) => req.headers.get('x-skew-user') === browserKey ? { id: 'skew-user' } : null,
      longPollMs: 250,
      ...(o.overrideHubRange && { protocolRange: o.overrideHubRange }),
    });
    const handler = o.hubNode.toNodeHandler(hub);
    server.on('request', (req, res) => handler(req, res));
    const { trace, agentChannel } = observeChannel(hub, o.injectFuture);
    detach = await o.hubNode.attachWebSocket({ ...hub, agentChannel }, server);
    const base = `${origin}${hub.basePath}`;
    async function post<T>(path: string, input: unknown, status: number): Promise<T> {
      const response = await fetch(`${base}${path}`, {
        method: 'POST', headers: { origin, 'x-skew-user': browserKey, 'content-type': 'application/json' },
        body: JSON.stringify(input), signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const body: unknown = await response.json();
      assert.equal(response.status, status, `Unexpected HTTP status for ${path}: ${response.status}`);
      return body as T;
    }

    const { ticket } = await post<{ ticket: string }>('/api/pair/tickets', {}, 200);
    const secrets = await o.agent.openSecretStore({ home: o.home, prefer: 'file' });
    const grants = new o.agent.GrantStore({ home: o.home, key: await o.agent.loadSigningKey(secrets) });
    const expectedHash = await manifestHash(DEFAULT_MANIFEST);
    const paired = await o.agent.connectTicket({
      url: origin, ticket, home: o.home, secrets, grants,
      confirm: async (_text, hash) => (hash === expectedHash ? 'accepted' : 'declined'),
      name: 'skew-agent', os: process.platform, runtimes: [], sandbox: 'weak',
    });
    assert.equal(paired.status, 'connected', 'The agent should accept the expected grant and pair');
    const sites = await o.agent.loadSiteOptions(o.home, secrets);
    const runtime = fakeRuntime({
      script: ({ prompt }) => prompt === 'cancel this run'
        ? [{ waitForCancel: true }]
        : [
            { emit: { type: 'message.started', messageId: 'message' } },
            { emit: { type: 'message.delta', messageId: 'message', text: 'hello' } },
            { approval: { kind: 'read', title: 'Read workspace?' } },
            { emit: { type: 'message.completed', messageId: 'message', text: 'hello' } },
          ],
    });
    agent = o.agent.createAgent({
      home: o.home, secrets, grantStore: grants,
      sites: sites.map((site) => ({ ...site, transport: 'ws' })),
      environment: o.agent.defaultRunEnvironment({ home: o.home }),
      runtimes: [fakeRuntimeSource(runtime)],
      ...(o.overrideAgentRange && { protocolRange: o.overrideAgentRange }),
    });
    await agent.start();

    const runningAgent = agent;
    const state = await waitFor('the agent handshake', () => {
      const current = runningAgent.status()[0]?.state;
      return current === 'online' || current === 'incompatible' ? current : undefined;
    });
    assert.deepEqual(trace.offered, o.agentRange);
    assert.deepEqual(trace.initialVersion, o.agentRange.max);
    const negotiated = negotiate(o.hubRange, o.agentRange);
    if (negotiated === null) {
      assert.equal(state, 'incompatible');
      assert.equal(trace.refusal?.status, 409);
      assert.equal(trace.refusal?.error.code, 'incompatible_protocol');
      assert.deepEqual(trace.refusal?.error.details, { agent: o.agentRange, hub: o.hubRange });
      return { status: 'incompatible', agent: o.agentRange, hub: o.hubRange };
    }
    assert.equal(state, 'online');
    assert.deepEqual(trace.welcome?.protocol, negotiated);
    assert.deepEqual(trace.welcome?.v, negotiated);

    const { session } = await post<{ session: { id: string } }>('/api/sessions', { machineId: paired.machineId, runtime: runtime.meta.id }, 201);
    await waitFor('the session to be ready', async () => {
      const record = await db.tx((tx) => tx.getSession(session.id));
      if (record?.status === 'failed') throw new Error('The agent failed to create the session');
      return record?.status === 'ready' ? record : undefined;
    });
    const readEvents = () => db.tx((tx) => tx.readEvents(session.id, 0, 100));
    const startRun = (prompt: string) => post<{ run: { id: string } }>(`/api/sessions/${session.id}/runs`, { prompt, idempotencyKey: prompt }, 202);
    const waitRun = (id: string, expected: string) => waitFor(`the run to be ${expected}`, async () => {
      const run = await db.tx((tx) => tx.getRun(id));
      if (run?.state === 'failed' || run?.state === 'incomplete') throw new Error(`The run ended ${run.state} while waiting for ${expected}`);
      return run?.state === expected ? run : undefined;
    });

    const { run: first } = await startRun('complete this run');
    const approval = await waitFor('the runtime approval request', async () => {
      const requested = (await readEvents()).find((e) => e.type === 'approval.requested' && e.runId === first.id);
      return (requested?.payload as { approval: { id: string } } | undefined)?.approval.id;
    });
    await post(`/api/approvals/${approval}/decision`, { decision: 'allow' }, 200);
    await waitRun(first.id, 'completed');
    assert.deepEqual(runtime.approvals, ['allow']);

    const { run: second } = await startRun('cancel this run');
    await waitRun(second.id, 'running');
    await post(`/api/runs/${second.id}/cancel`, {}, 202);
    await waitRun(second.id, 'cancelled');
    assert.equal(trace.hellos, 1, 'The same link should serve the entire scenario');
    assert(trace.agentVersions.length > 0);
    for (const version of trace.agentVersions) assert.deepEqual(version, negotiated);
    if (o.injectFuture) {
      assert.equal(trace.unknownFrameIgnored, true);
      const events = await readEvents();
      assert(events.some((e) => e.type === FUTURE_EVENT && e.runId === first.id), 'The hub should preserve the opaque event');
      assert(events.some((e) => e.type === 'message.completed' && e.runId === first.id), 'Known events should survive the same run');
    }
    return { status: 'compatible', protocol: negotiated };
  } finally {
    try {
      await agent?.stop();
    } finally {
      try {
        await detach?.();
      } finally {
        await Promise.all([hub?.close(), closeServer(server)]).finally(() => store?.close());
      }
    }
  }
}
