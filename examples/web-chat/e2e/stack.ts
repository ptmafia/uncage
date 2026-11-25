import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import {
  GrantStore,
  confirmGrant,
  connectLoopback,
  connectTicket,
  createAgent,
  detectSandbox,
  importRuntime,
  loadSigningKey,
  loadSiteOptions,
  openSecretStore,
  sandboxedRunEnvironment,
  workspaceDir,
  type Agent,
  type ConnectResult,
  type RuntimeSource,
  type SandboxKind,
  type SecretStore,
} from '@uncage/agent';
import type { HubEvent, RunContext, RunInput, Runtime, RuntimeEvent } from '@uncage/protocol';
import { fakeRuntime, fakeRuntimeSource, withUserInstallPaths } from '@uncage/testkit';
import type { SubscriptionLog } from '../src/test-mode.ts';

/** Where playwright.config.ts starts server.ts (test mode). */
export const PORT = Number(process.env.WEB_CHAT_E2E_PORT ?? 4317);
export const BASE = `http://127.0.0.1:${PORT}`;
export const LIVE = process.env.UNCAGE_LIVE === '1';
export const SKIP_LIVE = 'live: set UNCAGE_LIVE=1 to run against the real Claude Code (and the real OS sandbox)';

/** `fake`: the testkit's fake runtime (CI). `claude`: the real Claude Code under the real OS sandbox. */
export type RuntimeKind = 'fake' | 'claude';

/** A short random tag (unique users, nonces). */
export const nonce = (): string => randomBytes(4).toString('hex').toUpperCase();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- Runtimes ---------------------------------------------------------------------------------------

/**
 * The fake runtime of `@uncage/testkit` (each run starts a real backend process through the run
 * environment) and its scenarios by first word: `simple`, `shell` (asks to run `touch shell-ran`;
 * on Allow the backend creates `shell-ran` in the workspace), `slow` (streams until cancelled),
 * anything else echoes (`echo: <prompt>`). Two more for this suite, played in process:
 * `attached` (replies with the attached files' text) and `count <n> [hold]` (streams `w1 … wn`, one
 * word per 120 ms, then completes; with `hold` it stops at the {@link holds} `mid` after word n/2 and
 * `end` after the last word, before `message.completed`, until the test releases them).
 */
export function fakeChatRuntime(): Runtime {
  const inner = fakeRuntime({ capabilities: { attachments: { images: true, files: true, maxBytes: 10 * 1024 * 1024 } } });
  return {
    ...inner,
    run(input: RunInput, ctx: RunContext) {
      const [word = '', arg] = input.prompt.trim().split(/\s+/);
      if (word === 'attached') return attachedRun(input);
      if (word === 'count') return countRun(input, ctx, Number(arg ?? 40), input.prompt.includes('hold'));
      return inner.run(input, ctx);
    },
  };
}

async function* attachedRun(input: RunInput): AsyncGenerator<RuntimeEvent> {
  const messageId = `msg_${input.runId}`;
  const texts = await Promise.all(input.attachments.map((a) => readFile(a.path, 'utf8')));
  const text = `The attached file says: ${texts.join(' / ').trim() || '(nothing attached)'}`;
  yield { type: 'message.started', messageId };
  yield { type: 'message.delta', messageId, text };
  yield { type: 'message.completed', messageId, text };
  yield { type: 'run.ended', outcome: 'completed' };
}

/**
 * Points where a `count … hold` run waits for the test (the agent runs in the test's process): the
 * test awaits `reached(name)`, acts (asserts the streamed text, cuts the streams), then `release(name)`.
 */
export const holds = (() => {
  const gates = new Map<string, { reached: () => void; reachedP: Promise<void>; release: () => void; releasedP: Promise<void> }>();
  const gate = (name: string) => {
    let g = gates.get(name);
    if (!g) {
      let reached!: () => void;
      let release!: () => void;
      const reachedP = new Promise<void>((r) => (reached = r));
      const releasedP = new Promise<void>((r) => (release = r));
      g = { reached, reachedP, release, releasedP };
      gates.set(name, g);
    }
    return g;
  };
  return {
    /** Resolves when the run waits at `name`. */
    reached: (name: string) => gate(name).reachedP,
    /** Lets the run go on past `name`. */
    release: (name: string) => gate(name).release(),
    /** Forgets every gate (between tests). */
    reset: () => gates.clear(),
    /** Run side: wait at `name` until released (or the run is cancelled). */
    async wait(name: string, signal: AbortSignal) {
      const g = gate(name);
      g.reached();
      let onAbort!: () => void;
      const aborted = new Promise<void>((r) => (onAbort = () => r()));
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        await Promise.race([g.releasedP, aborted]);
      } finally {
        // A released wait leaves no listener on the run's signal (review L5-T11).
        signal.removeEventListener('abort', onAbort);
      }
    },
  };
})();

async function* countRun(input: RunInput, ctx: RunContext, n: number, hold: boolean): AsyncGenerator<RuntimeEvent> {
  const messageId = `msg_${input.runId}`;
  const words = Array.from({ length: n }, (_, i) => `w${i + 1}`);
  yield { type: 'message.started', messageId };
  for (const [i, w] of words.entries()) {
    if (ctx.signal.aborted) return;
    yield { type: 'message.delta', messageId, text: i === 0 ? w : ` ${w}` };
    if (hold && i + 1 === Math.floor(n / 2)) await holds.wait('mid', ctx.signal);
    await sleep(120);
  }
  if (hold) await holds.wait('end', ctx.signal);
  if (ctx.signal.aborted) return;
  yield { type: 'message.completed', messageId, text: words.join(' ') };
  yield { type: 'run.ended', outcome: 'completed' };
}

/** A runtime this computer does not have (for the availability page). */
export function missingRuntime(): RuntimeSource {
  return fakeRuntimeSource(
    fakeRuntime({
      id: 'codex',
      meta: { displayName: 'Codex' },
      probe: { available: false, login: 'unknown', reason: 'Codex is not installed on this computer.', hint: 'Install it with `npm i -g @openai/codex`.' },
    }),
  );
}

/** The real Claude Code adapter (built `@uncage/runtime-claude`), able to read the user's install from a throwaway home. */
export function claudeSource(): RuntimeSource {
  return withUserInstallPaths(importRuntime('claude', import.meta.resolve('@uncage/runtime-claude')));
}

// --- The computer: a real agent home, paired over the real loopback flow -------------------------

export type Computer = {
  name: string;
  home: string;
  siteKey: string;
  machineId: string;
  sandbox: SandboxKind;
  /** The site's workspace folder on this computer (runs' cwd). */
  workspace: string;
  agent: Agent;
  stop(): Promise<void>;
};

const NO_DIALOG = async (): Promise<never> => {
  throw new Error('the e2e agent shows no dialog');
};

type Home = { home: string; secrets: SecretStore; grants: GrantStore };

async function newHome(): Promise<Home> {
  const home = realpathSync(await mkdtemp(join(tmpdir(), 'web-chat-agent-')));
  const secrets = await openSecretStore({ home, prefer: 'file' });
  return { home, secrets, grants: new GrantStore({ home, key: await loadSigningKey(secrets) }) };
}

/** The site's manifest hash as its API serves it to the signed-in browser (what the agent accepts). */
async function siteHash(context: BrowserContext): Promise<string> {
  const res = await context.request.get(`${BASE}/uncage/api/site`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { manifestHash: string }).manifestHash;
}

/** `uncage connect`'s options for `h`: accepts exactly the site's manifest hash, never a dialog. */
function connectBase(h: Home, acceptHash: string, name: string, sandbox: SandboxKind) {
  return {
    url: BASE,
    ...h,
    confirm: (text: Parameters<typeof confirmGrant>[0]['text'], hash: string) =>
      confirmGrant({ text, manifestHash: hash, mode: 'none', acceptHash, deps: { isTTY: false, platform: process.platform, exec: NO_DIALOG } }),
    name,
    os: process.platform,
    runtimes: [],
    sandbox,
  };
}

/**
 * Pairs a fresh agent home with the site the way `uncage connect <site>` does: the agent's
 * `openBrowser` opens the pair page in a new tab of the signed-in browser, the user clicks
 * "Connect this computer" there, the page follows the hub's redirect to the agent's `127.0.0.1`
 * callback, and the grant is accepted by hash. Then starts the agent (runtimes `runtimes`, the real
 * grant guard, `sandboxedRunEnvironment` with `sandbox`, default what this OS has) and waits until
 * it is online.
 */
export async function connectComputer(
  context: BrowserContext,
  o: { runtimes: RuntimeSource[]; sandbox?: SandboxKind; name?: string; onPairPage?: (tab: Page) => Promise<void> },
): Promise<Computer> {
  const name = o.name ?? `e2e-${nonce().toLowerCase()}`;
  const sandbox = o.sandbox ?? (await detectSandbox());
  const h = await newHome();
  let agent: Agent | undefined;
  try {
    const acceptHash = await siteHash(context);
    let tab: Page | undefined;
    let opened!: () => void;
    const tabOpened = new Promise<void>((r) => (opened = r));
    const pairing: Promise<ConnectResult> = connectLoopback({
      ...connectBase(h, acceptHash, name, sandbox),
      timeoutMs: 60_000,
      openBrowser: async (url) => {
        tab = await context.newPage();
        await tab.goto(url);
        opened();
      },
    });
    await Promise.race([tabOpened, pairing]);
    // Pairing settled before the browser opened (an early error): report that, not a missing tab.
    if (!tab) throw new Error(`pairing ended before the pair page opened: ${JSON.stringify(await pairing)}`);
    const page = tab;
    if (o.onPairPage) await o.onPairPage(page);
    await page.getByRole('button', { name: 'Connect this computer' }).click();
    // The hub's one-time redirect lands on the agent's loopback callback.
    await expect(page.locator('body')).toContainText('You can close this tab', { timeout: 15_000 });
    const paired = await pairing;
    expect(paired.status).toBe('connected');
    await page.close();

    agent = createAgent({
      home: h.home,
      sites: await loadSiteOptions(h.home, h.secrets),
      runtimes: o.runtimes,
      grantStore: h.grants,
      secrets: h.secrets,
      environment: sandboxedRunEnvironment({
        home: h.home,
        // The agent's own HOME is its throwaway home (the sandbox plans `~` as that).
        env: { ...process.env, HOME: h.home },
        grants: { manifest: async (site) => (await h.grants.get(site))?.manifest ?? null },
        sandbox,
      }),
      name,
      link: { backoff: { minMs: 100, maxMs: 1000 } },
    });
    await agent.start();
    const a = agent;
    await expect.poll(() => a.status().every((s) => s.state === 'online'), { timeout: 20_000 }).toBe(true);
    return {
      name,
      home: h.home,
      siteKey: paired.siteKey,
      machineId: paired.machineId,
      sandbox,
      workspace: workspaceDir(h.home, paired.siteKey),
      agent: a,
      async stop() {
        await a.stop().catch(() => undefined);
        await rm(h.home, { recursive: true, force: true, maxRetries: 3 });
      },
    };
  } catch (e) {
    await agent?.stop().catch(() => undefined);
    await rm(h.home, { recursive: true, force: true, maxRetries: 3 });
    throw e;
  }
}

/** Redeems a headless ticket the way `uncage connect <site> --ticket …` does (no agent started). */
export async function redeemTicket(context: BrowserContext, ticket: string, name: string): Promise<{ result: ConnectResult; cleanup(): Promise<void> }> {
  const h = await newHome();
  const result = await connectTicket({ ...connectBase(h, await siteHash(context), name, 'weak'), ticket });
  return { result, cleanup: () => rm(h.home, { recursive: true, force: true, maxRetries: 3 }) };
}

// --- Browser helpers ---------------------------------------------------------------------------------

/** Signs `page`'s browser in as a fresh user (the server's development sign-in). */
export async function signIn(page: Page, label = 'ada@example.com'): Promise<string> {
  const user = `u-${nonce().toLowerCase()}`;
  await page.goto(`/login?user=${user}&label=${encodeURIComponent(label)}&next=/machines`);
  return user;
}

/** Every stored event of `sessionId` (JSON long-poll, no wait). */
export async function sessionEvents(context: BrowserContext, sessionId: string): Promise<HubEvent[]> {
  const res = await context.request.get(`${BASE}/uncage/api/sessions/${encodeURIComponent(sessionId)}/events?after=0&wait=0`, { headers: { accept: 'application/json' } });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { events: HubEvent[] }).events;
}

/** The user's sessions, oldest first (as the hub lists them). */
export async function sessions(context: BrowserContext): Promise<Array<{ id: string; status: string }>> {
  const res = await context.request.get(`${BASE}/uncage/api/sessions`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { sessions: Array<{ id: string; status: string }> }).sessions;
}

/** What the page's subscriptions to `sessionId` delivered (test mode's `window.__webChat`). */
export async function deliveredLog(page: Page, sessionId: string): Promise<SubscriptionLog[]> {
  return page.evaluate((id) => (window.__webChat?.subscriptions ?? []).filter((s) => s.sessionId === id), sessionId);
}

// --- Fixtures ----------------------------------------------------------------------------------------

type Fixtures = {
  /** Which runtime the computer runs (per project). */
  runtimeKind: RuntimeKind;
  /** Skips the test (visibly, with the reason) in the live project unless UNCAGE_LIVE=1. */
  liveGate: void;
};

export const test = base.extend<Fixtures>({
  runtimeKind: ['fake', { option: true }],
  liveGate: [
    async ({ runtimeKind }, use, info) => {
      info.skip(runtimeKind === 'claude' && !LIVE, SKIP_LIVE);
      await use();
    },
    { auto: true },
  ],
});

/** The runtime sources for `kind` (the fake one is built per computer). */
export function runtimesFor(kind: RuntimeKind): RuntimeSource[] {
  return kind === 'claude' ? [claudeSource()] : [fakeRuntimeSource(fakeChatRuntime())];
}

export { expect };
