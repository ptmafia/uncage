/**
 * A real in-process hub (PGlite) with scripted agents, serving `<AgentChat>` and the pairing pages on
 * one origin: `pnpm --filter @uncage/react-ui demo` (after `pnpm build`), then open the printed URL.
 * Used for screenshots; every control in the page goes through the hub.
 *
 * Pages: `/` chat (`?user=u2`: a user with no computer, so the connect flow), `/uncage/pair?…` the
 * hub's pair page, `/machines` (and the hub's `/uncage/machines/<id>/disconnect` link) the machine
 * list, `/headless` the ticket flow. A second computer, `build-server`, is paired by a real ticket
 * exchange and reports a weakly isolated runtime.
 */
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createUncageClient } from '@uncage/client';
import { toNodeHandler } from '@uncage/hub/node';
import { DEFAULT_MANIFEST } from '@uncage/protocol';
import { FakeAgent, startHubHarness, type FakeScript } from '@uncage/testkit';

const USER = 'u1';
const dir = new URL('./', import.meta.url);
const dist = new URL('../dist/', import.meta.url);

const caps = {
  siteTools: 'in-process',
  approvals: true,
  resume: true,
  cancel: true,
  skills: 'native',
  attachments: { images: true, files: true, maxBytes: 10 * 1024 * 1024 },
  models: [
    { id: 'opus', label: 'Opus 4.7' },
    { id: 'sonnet', label: 'Sonnet 4.6' },
  ],
  modelsAuthoritative: true,
  efforts: ['low', 'medium', 'high'],
  permissions: { read: { native: 'plan', exact: true }, write: { native: 'acceptEdits', exact: true }, grant: { native: 'default', exact: false } },
  enforcement: { shellNone: true, innerSandbox: 'nests', settingsInjectionSafe: true, proxyEnv: true },
};

const ANSWER = [
  'The build fails because `tsup` cannot resolve **`@uncage/protocol`** from the new entry. Two changes fix it:',
  '',
  '1. Add the package to `dependencies` in `packages/react-ui/package.json`.',
  '2. Re-run `pnpm install` so the workspace link exists.',
  '',
  '```sh',
  'pnpm --filter @uncage/react-ui build',
  '```',
  '',
  'After that the bundle builds in about 600 ms.',
].join('\n');

/** Set while seeding: the spilled output file and the hub's request handler. */
const late: { spill?: { fileId: string; name: string; mediaType: string; bytes: number }; hub?: (req: IncomingMessage, res: ServerResponse, next?: () => void) => unknown } = {};

const script: FakeScript = {
  onStartRun: (cmd) => {
    const m = `msg_${cmd.runId}`;
    const t = (n: number) => `tool_${cmd.runId}_${n}`;
    const started = { kind: 'event' as const, type: 'run.started', payload: { run: { id: cmd.runId, sessionId: cmd.sessionId, prompt: cmd.prompt } } };
    if (cmd.prompt.startsWith('Why')) {
      return [
        started,
        { kind: 'event', type: 'tool.started', payload: { toolId: t(1), name: 'Read', title: 'Read packages/react-ui/package.json' } },
        { kind: 'event', type: 'tool.completed', payload: { toolId: t(1), output: '{…}', durationMs: 120 } },
        { kind: 'event', type: 'tool.started', payload: { toolId: t(2), name: 'Bash', title: 'pnpm --filter @uncage/react-ui build' } },
        { kind: 'event', type: 'tool.completed', payload: { toolId: t(2), output: 'line 1…', durationMs: 4200, ...(late.spill ? { spilled: [{ field: 'output', file: late.spill }] } : {}) } },
        { kind: 'event', type: 'message.started', payload: { messageId: m, role: 'assistant' } },
        { kind: 'event', type: 'message.completed', payload: { messageId: m, text: ANSWER } },
        { kind: 'event', type: 'run.completed', payload: { runId: cmd.runId, durationMs: 9000 } },
      ];
    }
    return [
      started,
      { kind: 'event', type: 'message.started', payload: { messageId: m, role: 'assistant' } },
      { kind: 'event', type: 'message.delta', payload: { messageId: m, chunkIndex: 0, text: "I'll add the dependency and rebuild." } },
      { kind: 'event', type: 'tool.started', payload: { toolId: t(1), name: 'Edit', title: 'Edit packages/react-ui/package.json' } },
      { kind: 'event', type: 'tool.completed', payload: { toolId: t(1), durationMs: 300 } },
      { kind: 'event', type: 'tool.started', payload: { toolId: t(2), name: 'Bash', title: 'pnpm install' } },
      {
        kind: 'event',
        type: 'approval.requested',
        payload: { approval: { id: `apr_${cmd.runId}`, runId: cmd.runId, title: 'Run a command', kind: 'shell', detail: { command: 'pnpm install --filter @uncage/react-ui', description: 'Installs the workspace link for @uncage/protocol.' } } },
      },
    ];
  },
  onDecide: (args, ctx) => [
    { kind: 'event', type: 'tool.completed', payload: { toolId: `tool_${ctx.runId}_2`, output: 'done', durationMs: 2100 } },
    { kind: 'event', type: 'message.completed', payload: { messageId: `msg_${ctx.runId}`, text: args.decision === 'allow' ? 'Done: installed and rebuilt.' : 'Okay, I left it as is.' } },
    { kind: 'event', type: 'run.completed', payload: { runId: ctx.runId, durationMs: 4000 } },
  ],
};

// The page and the hub share one origin (the hub refuses browser POSTs from any other).
const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const PAGES = new Set(['/', '/machines', '/headless']);
const serveIndex = async (res: ServerResponse) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(await readFile(new URL('index.html', dir)));
};
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname.startsWith('/uncage/')) {
    if (!late.hub) return res.writeHead(503).end();
    // This server is the proxy in front of the hub: it says who called (shown as the machine IP).
    req.headers['x-forwarded-for'] = req.socket.remoteAddress ?? '';
    // The hub leaves its site pages (`/uncage/pair`, `/uncage/machines/<id>/disconnect`) to the site.
    return late.hub(req, res, () => void serveIndex(res));
  }
  if (PAGES.has(url.pathname)) return serveIndex(res);
  const file = url.pathname === '/styles.css' ? new URL('styles.css', dist) : new URL(`.out${url.pathname}`, dir);
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': types[file.pathname.slice(file.pathname.lastIndexOf('.'))] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise<void>((resolve) => server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const h = await startHubHarness({
  user: USER,
  publicUrl: origin,
  pollIntervalMs: 50,
  longPollMs: 10_000,
  userLabels: { [USER]: 'ada@example.com', u2: 'grace@example.com' },
  clientIp: (req) => req.headers.get('x-forwarded-for') || null,
  capabilities: { ...DEFAULT_MANIFEST, network: { allow: ['api.github.com'] }, shell: 'workspace', tools: ['search_orders', 'refund_order'], skills: ['refunds'], maxPermission: 'grant' },
});
const agent = new FakeAgent({
  baseUrl: h.baseUrl,
  token: h.machineToken,
  fetch: h.fetchAs(USER),
  script,
  name: 'Studio Mac',
  os: 'darwin',
  runtimes: [
    { id: 'claude', displayName: 'Claude Code', available: true, login: 'ok', version: '2.1.4', outerSandbox: 'seatbelt', capabilities: caps },
    { id: 'codex', displayName: 'Codex', available: false, login: 'missing', reason: 'Codex is not signed in on this computer.', hint: 'Run `codex login`, then reload.' },
  ],
});
await agent.start();

// A second computer, paired the way `uncage connect <site> --ticket …` does it.
const client0 = createUncageClient({ baseUrl: h.baseUrl, fetch: h.fetchAs(USER) });
const { ticket } = await client0.issueTicket();
const exchanged = await h.hubs[0]!.handle(
  new Request(`${h.baseUrl}/agent/pair/ticket`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.23' },
    body: JSON.stringify({ ticket, name: 'build-server', os: 'linux' }),
  }),
);
const { token: serverToken } = (await exchanged!.json()) as { token: string };
const serverAgent = new FakeAgent({
  baseUrl: h.baseUrl,
  token: serverToken,
  fetch: h.fetchAs(USER),
  script,
  name: 'build-server',
  os: 'linux',
  runtimes: [
    { id: 'claude', displayName: 'Claude Code', available: true, login: 'ok', version: '2.1.4', outerSandbox: 'weak', capabilities: caps },
    { id: 'codex', displayName: 'Codex', available: false, login: 'unknown', reason: 'Codex is not installed on this computer.', hint: 'Install it with `npm i -g @openai/codex`.' },
  ],
});
await serverAgent.start();

// Seed: one finished conversation and one waiting on an approval.
const client = createUncageClient({ baseUrl: h.baseUrl, fetch: h.fetchAs(USER) });
const until = async (ok: () => Promise<boolean>) => {
  for (let i = 0; i < 200 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 25));
};
const ready = async (id: string) => until(async () => (await client.listSessions()).find((s) => s.id === id)?.status === 'ready');
const first = await client.createSession({ machineId: h.machineId, runtime: 'claude', title: 'Why does the build fail?' });
await ready(first.id);
late.spill = await agent.uploadFile({ fileId: 'fil_demo_spill', sessionId: first.id, name: 'build.log', mediaType: 'text/plain', data: new TextEncoder().encode('x'.repeat(2_400_000)) });
await client.startRun(first.id, { prompt: 'Why does the react-ui build fail?' });
await new Promise((r) => setTimeout(r, 400));
const second = await client.createSession({ machineId: h.machineId, runtime: 'claude', title: 'Fix the react-ui build' });
await ready(second.id);
await client.updateSettings(second.id, { model: 'opus', effort: 'high' });
await client.startRun(second.id, { prompt: 'Fix it, please.' });

late.hub = toNodeHandler(h.hubs[0]!);
console.log(`demo: ${origin}/`);
