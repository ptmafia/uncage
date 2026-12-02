import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createHub, type Hub, type HubStore } from '@uncage/hub';
import { attachWebSocket, pgliteHubStore, toNodeHandler } from '@uncage/hub/node';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentLogger } from '@uncage/agent';
import { manifestHash, type CapabilityManifest, type MachineView, type TicketIssueResponse } from '@uncage/protocol';
import type { CommandDeps } from './commands/shared.js';
import { configFile } from './config.js';
import { openContext } from './context.js';

/**
 * Test support (not a test, not bundled): a real site on `http://127.0.0.1:<port>` (local mode),
 * its hub at `/uncage` over an in-memory PGlite store, with a fake signed-in browser.
 */

const USER_HEADER = 'x-test-user';

export function fakeCommandEnv(bin: string): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return { PATH: bin };
  return { PATH: bin, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec };
}

/** A runtime shim that logs its arguments and answers only the version probe. */
export async function writeFakeVersionCommand(file: string, log: string, version: string, prefix = ''): Promise<void> {
  if (process.platform === 'win32') {
    await writeFile(`${file}.cmd`, `@echo off\r\n>>"${log}" echo ${prefix}%~1\r\nif not "%~2"=="" >>"${log}" echo unexpected argument: %~2\r\nif "%~1"=="--version" echo ${version}\r\nexit /b 0\r\n`);
  } else {
    await writeFile(file, `#!/bin/sh\necho "${prefix}$*" >> '${log}'\n[ "$1" = "--version" ] && echo "${version}"\nexit 0\n`, { mode: 0o755 });
  }
}

export type LoopbackSite = {
  origin: string;
  hub: Hub;
  store: HubStore;
  /**
   * What a signed-in browser does on the pair page: reads the pairing (`GET /api/pair`), clicks
   * "Connect this computer" (`POST /api/pair/approve`), then follows the redirect to the agent's
   * loopback callback. The callback page's text.
   */
  approve(pairUrl: string, user?: string): Promise<string>;
  issueTicket(user?: string): Promise<TicketIssueResponse>;
  machines(user?: string): Promise<MachineView[]>;
  /** Moves the hub's clock (ticket and code expiry). */
  advance(ms: number): void;
  close(): Promise<void>;
};

export async function startLoopbackSite(o: { capabilities?: CapabilityManifest } = {}): Promise<LoopbackSite> {
  const sockets = new Set<Socket>();
  const server: Server = createServer();
  server.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const store = await pgliteHubStore({});
  let nowMs = Date.now();
  const hub = createHub({
    publicUrl: origin,
    store,
    getUser: async (req) => {
      const id = req.headers.get(USER_HEADER);
      return id ? { id } : null;
    },
    now: () => new Date(nowMs),
    longPollMs: 300,
    pollIntervalMs: 50,
    ...(o.capabilities && { capabilities: o.capabilities }),
  });
  server.on('request', toNodeHandler(hub));
  const detach = await attachWebSocket(hub, server);

  const browser = async (method: 'GET' | 'POST', path: string, user: string, body?: unknown): Promise<unknown> => {
    const res = await fetch(`${origin}/uncage/api${path}`, {
      method,
      headers: { [USER_HEADER]: user, origin, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (res.status >= 300) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  };

  return {
    origin,
    hub,
    store,
    async approve(pairUrl, user = 'u1') {
      const u = new URL(pairUrl);
      const q = { challenge: u.searchParams.get('challenge') ?? '', callback: u.searchParams.get('callback') ?? '', state: u.searchParams.get('state') ?? '' };
      await browser('GET', `/pair?${new URLSearchParams(q).toString()}`, user);
      const { redirect } = (await browser('POST', '/pair/approve', user, q)) as { redirect: string };
      return (await fetch(redirect)).text();
    },
    issueTicket: async (user = 'u1') => (await browser('POST', '/pair/tickets', user, {})) as TicketIssueResponse,
    machines: async (user = 'u1') => ((await browser('GET', '/machines', user)) as { machines: MachineView[] }).machines,
    advance(ms) {
      nowMs += ms;
    },
    async close() {
      await detach();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        for (const s of sockets) s.destroy();
      });
      await hub.close();
      await store.close();
    },
  };
}

/** A scripted terminal: `answers` are typed in order (a missing one fails the question), `stdin` is what a pipe holds. */
export function fakeTerminal(o: { tty?: boolean; answers?: string[]; stdin?: string } = {}) {
  const answers = [...(o.answers ?? [])];
  const questions: Array<{ question: string; hidden: boolean }> = [];
  return {
    questions,
    stdinIsTTY: o.tty === true,
    stdoutIsTTY: o.tty === true,
    async ask(question: string, a: { hidden?: boolean } = {}) {
      questions.push({ question, hidden: a.hidden === true });
      const next = answers.shift();
      if (next === undefined) throw new Error(`nobody answers: ${question}`);
      return next;
    },
    async readAll() {
      return o.stdin ?? '';
    },
  };
}

/** An `Io` that keeps what a command prints. */
export function captureIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (t: string) => void stdout.push(t), err: (t: string) => void stderr.push(t), text: () => [...stdout, ...stderr].join('\n') };
}

export const TEST_MANIFEST: CapabilityManifest = { version: 1, files: 'workspace', network: { allow: [] }, shell: 'none', tools: [], skills: [], maxPermission: 'write' };

/** Only the testkit fake runtime (`config.runtimes.extra`): no real runtime is probed. */
export const TEST_CONFIG = {
  runtimes: { claude: { enabled: false }, codex: { enabled: false }, acp: [], extra: [{ id: 'fake', module: '@uncage/testkit/fake-runtime' }] },
};

export type LogLine = { level: string; msg: string; fields?: Record<string, unknown> };

/**
 * A throwaway `UNCAGE_HOME` (file secret store, fake runtime only), a loopback site serving
 * `capabilities`, and the command seams pointing at both: Linux without a display (no dialog), the
 * weak sandbox, a browser that approves the pair page as `u1`.
 */
export async function cliWorld(o: { capabilities?: CapabilityManifest } = {}) {
  const home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-cli-')));
  await mkdir(join(home, '.uncage'), { recursive: true });
  await writeFile(configFile(home), JSON.stringify(TEST_CONFIG));
  const env: NodeJS.ProcessEnv = { UNCAGE_HOME: home, UNCAGE_SECRET_STORE: 'file', UNCAGE_TEST: '1', PATH: process.env.PATH ?? '' };
  const site = await startLoopbackSite({ capabilities: o.capabilities ?? TEST_MANIFEST });
  const logs: LogLine[] = [];
  const logger: AgentLogger = Object.fromEntries(
    (['debug', 'info', 'warn', 'error'] as const).map((level) => [level, (msg: string, fields?: Record<string, unknown>) => void logs.push({ level, msg, ...(fields && { fields }) })]),
  ) as AgentLogger;
  const pages: string[] = [];
  const deps = (extra: Partial<CommandDeps> = {}): CommandDeps => ({
    env,
    platform: 'linux',
    sandbox: 'weak',
    context: () => openContext({ home, env }),
    findCommand: async () => null,
    dialogExec: async () => {
      throw new Error('no dialog in tests');
    },
    openBrowser: async (url) => void pages.push(await site.approve(url)),
    loopbackTimeoutMs: 15_000,
    confirmTimeoutMs: 5_000,
    hostname: 'test-box',
    logger,
    terminal: fakeTerminal(),
    ...extra,
  });
  return {
    home,
    env,
    site,
    logs,
    pages,
    deps,
    hash: () => manifestHash(o.capabilities ?? TEST_MANIFEST),
    context: () => openContext({ home, env }),
    async close() {
      await site.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}
