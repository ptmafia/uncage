import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { grantFile, listSites, siteDir, siteKey, takeAgentLock, agentLockHolder, tokenAccount } from '@uncage/agent';
import { manifestHash, type CapabilityManifest } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDaemon, type Daemon } from '../daemon/agent-daemon.js';
import { controlSocketPath, controlTokenFile, helloProof } from '../daemon/control.js';
import { main } from '../main.js';
import { captureIo, cliWorld, fakeTerminal, TEST_MANIFEST } from '../test-site.js';
import { connectCommand } from './connect.js';
import { NOT_ANSWERING } from './shared.js';
import { SITE_FOLDER_NOTE, SITES_HELP, sitesCommand } from './sites.js';

let w: Awaited<ReturnType<typeof cliWorld>>;
let key: string;
let daemon: Daemon | undefined;
let release: (() => Promise<void>) | null = null;
const WAIT = { timeout: 15_000, interval: 25 };

beforeEach(async () => {
  w = await cliWorld();
  key = siteKey(w.site.origin);
});
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  await release?.();
  release = null;
  await w.close();
});

/** `uncage connect <site> --accept-grant <hash>` (the site's manifest): connected, no question. */
async function connect(): Promise<string> {
  expect(await connectCommand(w.deps()).run([w.site.origin, '--accept-grant', await w.hash()], captureIo())).toBe(0);
  const [entry] = await listSites(w.home);
  return entry!.machineId;
}

const revokedOnHub = async (machineId: string) => (await w.site.store.tx((t) => t.getMachine(machineId)))?.revokedAt ?? null;

describe('uncage sites list', () => {
  it('lists origin, status, connectedAt and machine id; --json; pending sites', async () => {
    const empty = captureIo();
    expect(await sitesCommand(w.deps()).run([], empty)).toBe(0);
    expect(empty.stdout.join('\n')).toContain('This computer is not connected to any site');

    const machineId = await connect();
    const io = captureIo();
    expect(await sitesCommand(w.deps()).run(['list'], io)).toBe(0);
    const out = io.stdout.join('\n');
    expect(out).toMatch(new RegExp(`^ORIGIN\\s+STATUS\\s+CONNECTED AT\\s+MACHINE\\n${w.site.origin.replace(/[.]/g, '\\.')}\\s+offline\\s+\\S+\\s+${machineId}$`, 'm'));
    expect(out).toContain('The agent is not running');

    const j = captureIo();
    expect(await sitesCommand(w.deps()).run(['--json'], j)).toBe(0);
    const parsed = JSON.parse(j.stdout[0]!) as { agentRunning: boolean; sites: Array<Record<string, string>> };
    expect(parsed.agentRunning).toBe(false);
    expect(parsed.sites).toEqual([{ site: key, origin: w.site.origin, status: 'offline', connectedAt: expect.any(String), machineId }]);

    // The link stored a newer manifest: pending.
    const v2: CapabilityManifest = { ...TEST_MANIFEST, version: 2, shell: 'workspace' };
    await (await w.context()).grants.setPending(key, { manifest: v2, manifestHash: await manifestHash(v2) });
    const p = captureIo();
    expect(await sitesCommand(w.deps()).run(['list', '--json'], p)).toBe(0);
    expect((JSON.parse(p.stdout[0]!) as { sites: Array<{ status: string }> }).sites[0]!.status).toBe('pending');
  });

  it('sites --help carries the A14 sentence about site folders', async () => {
    const io = captureIo();
    expect(await main(['sites', '--help'], io)).toBe(0);
    expect(io.stdout[0]).toBe(SITES_HELP);
    expect(io.stdout[0]).toContain(
      "Everything in ~/Uncage/<site> was written by that site's runs: treat it like a downloads folder from that website. Do not run, open with macros, or source files from it outside a sandbox.",
    );
    expect(SITES_HELP).toContain(SITE_FOLDER_NOTE);
    const help = captureIo();
    expect(await main(['help'], help)).toBe(0);
    for (const c of ['connect', 'agent', 'sites', 'activity', 'version']) expect(help.stdout[0]).toMatch(new RegExp(`^\\s+${c}\\s+`, 'm'));
  });
});

describe('uncage sites revoke', () => {
  it('sites revoke without a daemon takes the lock, revokes on the hub, deletes token and grant', async () => {
    const machineId = await connect();
    let lockHeldDuringRevoke: number | null = null;
    const fetchSpy: typeof fetch = async (input, init) => {
      const url = new Request(input, init).url;
      if (url.endsWith('/agent/revoke')) lockHeldDuringRevoke = await agentLockHolder(w.home);
      return fetch(input, init);
    };
    const term = fakeTerminal({ tty: true, answers: ['127.0.0.1'] });
    const io = captureIo();
    expect(await sitesCommand(w.deps({ terminal: term, fetch: fetchSpy })).run(['revoke', w.site.origin], io)).toBe(0);
    expect(term.questions[0]!.question).toContain("Type the site's domain to disconnect (127.0.0.1)");
    expect(lockHeldDuringRevoke).toBe(process.pid);
    expect(await agentLockHolder(w.home)).toBeNull();
    expect(await revokedOnHub(machineId)).not.toBeNull();
    const ctx = await w.context();
    expect(await ctx.secrets.get(tokenAccount(key))).toBeNull();
    expect(existsSync(grantFile(w.home, key))).toBe(false);
    expect(existsSync(siteDir(w.home, key))).toBe(false);
    expect(await listSites(w.home)).toEqual([]);
    expect(io.stdout.join('\n')).toContain(`Disconnected this computer from ${w.site.origin}.`);
    // Connecting again (any account) works now.
    expect(await connectCommand(w.deps()).run([w.site.origin, '--accept-grant', await w.hash()], captureIo())).toBe(0);
  });

  it('a wrong domain keeps the site; without a terminal --yes is required', async () => {
    const machineId = await connect();
    expect(await sitesCommand(w.deps({ terminal: fakeTerminal({ tty: true, answers: ['y'] }) })).run(['revoke', key], captureIo())).toBe(1);
    await expect(sitesCommand(w.deps({ terminal: fakeTerminal({ tty: false }) })).run(['revoke', key], captureIo())).rejects.toMatchObject({
      exitCode: 2,
      message: expect.stringContaining('--yes'),
    });
    expect((await listSites(w.home)).length).toBe(1);
    expect(await revokedOnHub(machineId)).toBeNull();
    await expect(sitesCommand(w.deps()).run(['revoke', 'https://other.test', '--yes'], captureIo())).rejects.toMatchObject({ code: 'not_connected' });
    expect(await sitesCommand(w.deps()).run(['revoke', key, '--yes'], captureIo())).toBe(0);
  });

  it('sites revoke while the lock is held and no socket answers fails clearly', async () => {
    const machineId = await connect();
    release = await takeAgentLock(w.home);
    expect(release).not.toBeNull();
    await expect(sitesCommand(w.deps()).run(['revoke', w.site.origin, '--yes'], captureIo())).rejects.toMatchObject({
      code: 'agent_not_answering',
      message: `The agent is running but not answering; stop it with uncage service stop (agent process ${process.pid}).`,
    });
    expect(NOT_ANSWERING).toBe('The agent is running but not answering; stop it with uncage service stop');
    const listed = captureIo();
    expect(await sitesCommand(w.deps()).run([], listed)).toBe(0);
    expect(listed.stdout.join('\n')).toContain(NOT_ANSWERING);
    expect((await listSites(w.home)).length).toBe(1);
    expect(await revokedOnHub(machineId)).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('a hung or stopped agent', () => {
  const TOKEN = 'a'.repeat(64);
  let fake: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (fake ? fake.close(() => resolve()) : resolve()));
    fake = undefined;
  });

  /** Holds the lock (as the agent would) and listens on its socket with `onLine` answering each line. */
  async function hungAgent(onLine: (line: Record<string, unknown>, s: Socket) => void): Promise<void> {
    release = await takeAgentLock(w.home);
    expect(release).not.toBeNull();
    await mkdir(join(w.home, '.uncage'), { recursive: true, mode: 0o700 });
    await writeFile(controlTokenFile(w.home), `${TOKEN}\n`, { mode: 0o600 });
    fake = createServer((s) => {
      s.setEncoding('utf8');
      s.on('error', () => undefined);
      s.on('data', (d: string) => {
        for (const line of d.split('\n').filter(Boolean)) onLine(JSON.parse(line) as Record<string, unknown>, s);
      });
    });
    await new Promise<void>((resolve) => fake!.listen(controlSocketPath(w.home), resolve));
  }

  const control = { helloTimeoutMs: 300, callTimeoutMs: 300 };
  const notAnsweringMessage = `${NOT_ANSWERING} (agent process ${process.pid}).`;

  it('an agent that accepts and never replies is "not answering", naming uncage service stop and its pid', async () => {
    const machineId = await connect();
    await hungAgent(() => undefined);
    await expect(sitesCommand(w.deps({ control })).run(['revoke', w.site.origin, '--yes'], captureIo())).rejects.toMatchObject({
      code: 'agent_not_answering',
      message: notAnsweringMessage,
    });
    // sites list does not hang either, and says the same.
    const listed = captureIo();
    expect(await sitesCommand(w.deps({ control })).run([], listed)).toBe(0);
    expect(listed.stdout.join('\n')).toContain(NOT_ANSWERING);
    expect((await listSites(w.home)).length).toBe(1);
    expect(await revokedOnHub(machineId)).toBeNull();
  });

  it('an agent that proves itself and then stalls mid-op makes revoke and accept fail as "not answering"', async () => {
    await connect();
    const ops: string[] = [];
    await hungAgent((l, s) => {
      if (l.op === 'hello') s.write(`${JSON.stringify({ id: 0, ok: true, result: { proof: helloProof(TOKEN, (l.args as { nonce: string }).nonce) } })}\n`);
      else ops.push(l.op as string);
    });
    await expect(sitesCommand(w.deps({ control })).run(['revoke', w.site.origin, '--yes'], captureIo())).rejects.toMatchObject({
      code: 'agent_not_answering',
      message: notAnsweringMessage,
    });
    await expect(sitesCommand(w.deps({ control })).run(['accept', w.site.origin], captureIo())).rejects.toMatchObject({
      code: 'agent_not_answering',
      message: notAnsweringMessage,
    });
    expect(ops).toEqual(['revoke', 'accept']);
    expect((await listSites(w.home)).length).toBe(1);
  });
});

describe('uncage sites accept', () => {
  const V2: CapabilityManifest = { ...TEST_MANIFEST, version: 2, shell: 'workspace', network: { allow: ['api.example.com'] } };

  it('sites accept applies a pending upgrade', async () => {
    await connect();
    const ctx = await w.context();
    const v1 = await w.hash();
    const v2 = await manifestHash(V2);
    // What the agent's link stores when the hub serves a new manifest.
    await ctx.grants.setPending(key, { manifest: V2, manifestHash: v2 });

    // No terminal, no hash: stays pending with the follow-ups.
    const none = captureIo();
    expect(await sitesCommand(w.deps()).run(['accept', w.site.origin], none)).toBe(3);
    expect(none.stdout.join('\n')).toContain(`uncage sites accept ${w.site.origin} --accept-grant ${v2}`);
    // Another hash: still pending.
    expect(await sitesCommand(w.deps()).run(['accept', w.site.origin, '--accept-grant', v1], captureIo())).toBe(3);
    // A wrong domain on the terminal: the old grant stays.
    expect(await sitesCommand(w.deps({ terminal: fakeTerminal({ tty: true, answers: ['nope'] }) })).run(['accept', key], captureIo())).toBe(1);
    expect((await ctx.grants.get(key))?.manifestHash).toBe(v1);
    expect((await ctx.grants.getPending(key))?.manifestHash).toBe(v2);

    // The terminal shows what is new and the user types the domain.
    const io = captureIo();
    const term = fakeTerminal({ tty: true, answers: ['127.0.0.1'] });
    expect(await sitesCommand(w.deps({ terminal: term })).run(['accept', key], io)).toBe(0);
    const out = io.stdout.join('\n');
    expect(out).toContain('Allow 127.0.0.1 to use more of this computer?');
    expect(out).toContain('New: Run commands in that folder');
    expect(out).toContain('New: Reach these websites: 127.0.0.1');
    expect((await ctx.grants.get(key))?.manifestHash).toBe(v2);
    expect(await ctx.grants.getPending(key)).toBeNull();
    // Nothing waits any more.
    const again = captureIo();
    expect(await sitesCommand(w.deps()).run(['accept', key], again)).toBe(0);
    expect(again.stdout.join('\n')).toContain('Nothing to accept');
  });

  it('--accept-grant with the exact hash accepts without asking', async () => {
    await connect();
    const ctx = await w.context();
    const v2 = await manifestHash(V2);
    await ctx.grants.setPending(key, { manifest: V2, manifestHash: v2 });
    const term = fakeTerminal({ tty: true });
    expect(await sitesCommand(w.deps({ terminal: term })).run(['accept', key, '--accept-grant', v2], captureIo())).toBe(0);
    expect(term.questions).toEqual([]);
    expect((await ctx.grants.get(key))?.manifestHash).toBe(v2);
  });

  it('declining the first grant of a pending site disconnects it', async () => {
    const io = captureIo();
    expect(await connectCommand(w.deps()).run([w.site.origin], io)).toBe(3);
    const [entry] = await listSites(w.home);
    expect(await sitesCommand(w.deps({ terminal: fakeTerminal({ tty: true, answers: ['no'] }) })).run(['accept', key], captureIo())).toBe(1);
    expect(await listSites(w.home)).toEqual([]);
    expect(await revokedOnHub(entry!.machineId)).not.toBeNull();
  });
});

describe('with the agent daemon running', () => {
  it('connect while the daemon runs hot-adds the site; list, accept and revoke go through it', async () => {
    const ctx = await w.context();
    daemon = await startDaemon({
      ctx,
      foreground: true,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      test: { sandbox: 'weak', link: { backoff: { minMs: 20, maxMs: 200 }, flushDelayMs: 5 }, notify: async () => undefined, watch: false },
    });
    const d = daemon;
    const io = captureIo();
    expect(await connectCommand(w.deps()).run([w.site.origin, '--accept-grant', await w.hash()], io)).toBe(0);
    expect(io.stdout.join('\n')).toContain('The running agent picked it up.');
    // Linked by the reload the command asked for (the watcher is off).
    await vi.waitFor(() => expect(d.status().sites.find((s) => s.site === key)?.state).toBe('online'), WAIT);

    const j = captureIo();
    expect(await sitesCommand(w.deps()).run(['list', '--json'], j)).toBe(0);
    expect(JSON.parse(j.stdout[0]!)).toMatchObject({ agentRunning: true, sites: [{ site: key, status: 'connected' }] });

    // An upgrade accepted through the daemon.
    const V2: CapabilityManifest = { ...TEST_MANIFEST, version: 2, shell: 'workspace' };
    const v2 = await manifestHash(V2);
    await ctx.grants.setPending(key, { manifest: V2, manifestHash: v2 });
    expect(await sitesCommand(w.deps({ terminal: fakeTerminal({ tty: true, answers: ['127.0.0.1'] }) })).run(['accept', key], captureIo())).toBe(0);
    expect((await ctx.grants.get(key))?.manifestHash).toBe(v2);

    // Revoke through the daemon: the link stops, then the site is forgotten and revoked on the hub.
    const [entry] = await listSites(w.home);
    expect(await sitesCommand(w.deps()).run(['revoke', key, '--yes'], captureIo())).toBe(0);
    expect(d.status().sites.find((s) => s.site === key)).toBeUndefined();
    expect(await revokedOnHub(entry!.machineId)).not.toBeNull();
    expect(await ctx.secrets.get(tokenAccount(key))).toBeNull();
    expect(existsSync(grantFile(w.home, key))).toBe(false);
  });
});
