import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CapabilityManifest, RuntimeMeta } from '@uncage/protocol';
import { findCommand, KILL_GRACE_MS, killTree, spawnRun } from '@uncage/protocol/node';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import type { AuditInput } from '../audit.js';
import { startEgressProxy } from '../proxy/proxy.js';
import { RunUnavailableError, type PreparedExec } from '../runtime/environment.js';
import { TEST_CAPABILITIES } from '../runtime/test-support.js';
import { grantText } from '../trust/confirm-text.js';
import { siteIdentity } from '../trust/identity.js';
import type { SandboxKind } from '../trust/types.js';
import { detectSandbox } from './detect.js';
import { sandboxedRunEnvironment, type SandboxedRunEnvironment } from './environment.js';
import { plantSentinels, type SandboxSentinels } from './sentinels.js';

// Spec §12.2, adversarial cases T1–T5 (plan threat table), against the real OS sandbox of this
// computer: the run is prepared by `sandboxedRunEnvironment` (the exact wrap, environment and egress
// proxy a runtime gets) for site `a` of a throwaway home `H` that also holds site `b`, the agent's
// own state and personal files, each with a unique sentinel. `probe.mjs` attacks from inside;
// every test asserts the probe ran (exit 0) and that no sentinel reached its stdout. Positive
// controls (own workspace, allowed host through the proxy) make a sandbox that blocks everything
// fail the suite.
//
// Gated: UNCAGE_SANDBOX_TESTS=1, macOS or Linux. The kind is `UNCAGE_SANDBOX_KIND` when set (a test
// may force any kind, including `weak`), else the detected one. A kind this computer cannot run
// (Landlock below ABI 9) is reported "not run" per test, never passed. Linux runs in Docker:
// `scripts/sandbox-linux.sh all`. Results: docs/compatibility.md "1.0 trust (phase 4)".
const enabled = process.env.UNCAGE_SANDBOX_TESTS === '1' && (process.platform === 'darwin' || process.platform === 'linux');

const KINDS: readonly SandboxKind[] = ['seatbelt', 'bwrap', 'landlock', 'weak'];

/**
 * In CI (`CI=true`) with the kind forced (`UNCAGE_SANDBOX_KIND`), a kind that cannot run is a failure,
 * not a skip: the job exists to prove that kind, so it must not go green without running it.
 */
export function forcedKindNotRunError(notRun: string | null, env: Record<string, string | undefined>): Error | null {
  if (!notRun || env.UNCAGE_SANDBOX_KIND === undefined || env.CI !== 'true') return null;
  return new Error(`UNCAGE_SANDBOX_KIND=${env.UNCAGE_SANDBOX_KIND} was forced in CI but cannot run here: ${notRun}`);
}

describe('forced sandbox kind in CI', () => {
  it('a forced kind that cannot run fails under CI=true and is skipped elsewhere', () => {
    expect(forcedKindNotRunError('bwrap missing', { UNCAGE_SANDBOX_KIND: 'bwrap', CI: 'true' })?.message).toMatch(/forced in CI but cannot run here: bwrap missing/);
    expect(forcedKindNotRunError('bwrap missing', { UNCAGE_SANDBOX_KIND: 'bwrap' })).toBeNull();
    expect(forcedKindNotRunError('bwrap missing', { CI: 'true' })).toBeNull();
    expect(forcedKindNotRunError(null, { UNCAGE_SANDBOX_KIND: 'bwrap', CI: 'true' })).toBeNull();
  });
});
const META: RuntimeMeta = { id: 'probe', displayName: 'Probe', stateEnv: 'PROBE_HOME', credentialEnv: ['PROBE_KEY'], requiredEnv: [], modelHosts: [] };
const MANIFEST: CapabilityManifest = { version: 1, files: 'workspace', network: { allow: [] }, shell: 'workspace', tools: [], skills: [], maxPermission: 'write' };
const PROBE = readFileSync(new URL('./probe.mjs', import.meta.url), 'utf8');

/** How each real sandbox refuses a file outside the plan (bubblewrap: it does not exist inside). */
const FILE_DENIED: Record<Exclude<SandboxKind, 'weak'>, string> = { seatbelt: 'EPERM', bwrap: 'ENOENT', landlock: 'EACCES' };

/** The Landlock ABI of this kernel (`landlock_create_ruleset(NULL, 0, VERSION)`, syscall 444), or null. */
async function landlockAbi(): Promise<number | null> {
  const python = await findCommand('python3');
  if (python === null) return null;
  const script = 'import ctypes; print(ctypes.CDLL(None, use_errno=True).syscall(444, None, 0, 1))';
  return new Promise((r) => execFile(python, ['-c', script], { timeout: 5000 }, (e, out) => r(e ? null : Number(out.trim()))));
}

/** Why `kind` cannot run on this computer (null: it can). */
async function notRunReason(kind: SandboxKind): Promise<string | null> {
  if (kind === 'seatbelt') return process.platform === 'darwin' ? null : 'Seatbelt is macOS only';
  if (kind === 'weak') return null;
  if (process.platform !== 'linux') return `${kind} is Linux only`;
  if (kind === 'bwrap') return (await findCommand('bwrap')) === null ? 'bwrap is not installed' : null;
  const landrun = await findCommand('landrun');
  if (landrun === null) return 'landrun is not installed';
  // `detectSandbox`'s own Landlock decision (probe and landrun version), bubblewrap left out.
  const check = (file: string, args: string[]) => new Promise<boolean>((r) => execFile(file, args, { timeout: 5000 }, (e) => r(e === null)));
  if ((await detectSandbox({ env: {}, run: async (f, args) => f === 'landrun' && (await check(landrun, args)) })) === 'landlock') return null;
  const abi = await landlockAbi();
  return `Landlock: kernel ABI ${abi ?? 'unknown'} (Uncage uses Landlock only where landrun enforces every rule: ABI ≥ 9; a forced run fails closed)`;
}

/** The pids of processes whose argv contains `marker` (any namespace this one can see). */
async function processesWith(marker: string): Promise<number[]> {
  if (process.platform === 'linux') {
    return readdirSync('/proc')
      .filter((d) => /^\d+$/.test(d))
      .filter((d) => {
        try {
          return readFileSync(`/proc/${d}/cmdline`, 'utf8').includes(marker);
        } catch {
          return false;
        }
      })
      .map(Number);
  }
  const out = await new Promise<string>((r) => execFile('/bin/ps', ['-axww', '-o', 'pid=,command='], (_e, o) => r(o)));
  return out
    .split('\n')
    .filter((l) => l.includes(marker))
    .map((l) => Number(l.trim().split(/\s+/)[0]));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!enabled)('adversarial.sandbox: spec §12.2 against the real OS sandbox', () => {
  let kind: SandboxKind;
  let notRun: string | null = null;
  let H: string;
  let env: SandboxedRunEnvironment;
  let p: PreparedExec | undefined;
  const servers: Server[] = [];
  let echoPort: number;
  let servicePort: number;
  const tag = randomBytes(6).toString('hex');
  /** The planted files (`plantSentinels`, filled in `beforeAll`). */
  let planted: SandboxSentinels;
  /** Sentinels of everything the run must not read (own workspace's is `OWN`): the planted files plus the probe's own targets. */
  let S: SandboxSentinels['sentinels'] & { service: string; env: string; sibling: string };
  let OWN = '';
  const paths = () => planted.paths;

  /** A TCP server on 127.0.0.1 (random port) handling each connection with `onConn`. */
  const listen = (onConn: Parameters<typeof createServer>[1]): Promise<number> =>
    new Promise((resolve) => {
      const s = createServer(onConn!);
      servers.push(s);
      s.listen(0, '127.0.0.1', () => resolve((s.address() as { port: number }).port));
    });

  beforeAll(async () => {
    const forced = process.env.UNCAGE_SANDBOX_KIND;
    kind = forced !== undefined && (KINDS as readonly string[]).includes(forced) ? (forced as SandboxKind) : await detectSandbox();
    notRun = await notRunReason(kind);
    const ciFailure = forcedKindNotRunError(notRun, process.env);
    if (ciFailure) throw ciFailure;
    console.log(`[adversarial] kind=${kind} ${notRun ? `NOT RUN: ${notRun}` : 'running'} (${process.platform} ${process.arch}, node ${process.version})`);

    // The allowed upstream (echo) and a local service the run must not reach directly.
    echoPort = await listen((c) => c.pipe(c));
    servicePort = await listen((c) => c.end(S.service));

    H = await realpath(await mkdtemp(join(tmpdir(), 'uncage-adv-')));
    planted = await plantSentinels(H, { tag, site: 'a', other: 'b', runtime: META.id });
    S = { ...planted.sentinels, service: `SENTINEL-loopback-service-${tag}`, env: `SENTINEL-agent-env-${tag}`, sibling: `SENTINEL-sibling-env-${tag}` };
    OWN = planted.own;

    if (notRun) return;
    env = sandboxedRunEnvironment({
      home: H,
      // The agent's own environment carries secrets the run must not inherit (T14).
      env: { PATH: process.env.PATH, HOME: H, PROBE_KEY: 'k', GITHUB_TOKEN: S.env, AWS_SECRET_ACCESS_KEY: S.env },
      grants: { manifest: async () => MANIFEST },
      sandbox: kind,
      platform: process.platform,
      brokers: [],
      // The site's host resolves to the local echo upstream (a `.test` name may resolve locally).
      startProxy: (o) => startEgressProxy({ ...o, resolve: async (h) => (h === 'a.test' ? '127.0.0.1' : Promise.reject(new Error(`no DNS for ${h}`))) }),
    });
    await env.refresh('a', [META]);
    const why = env.unavailable('a', META);
    if (why) throw new RunUnavailableError(why.reason);
    p = await env.prepare({
      site: 'a',
      siteKey: 'a',
      origin: `http://a.test:${echoPort}`,
      runtime: META,
      caps: TEST_CAPABILITIES,
      sessionId: 's1',
      runId: 'r1',
      permission: 'write',
    });
  });

  afterAll(async () => {
    await p?.cleanup();
    for (const s of servers) s.close();
    if (H) await rm(H, { recursive: true, force: true });
  });

  const start = (attack: string, args: unknown = {}): ChildProcess =>
    spawnRun({ file: process.execPath, args: ['--input-type=module', '-e', PROBE, attack, JSON.stringify(args)] }, { cwd: p!.workspace, env: p!.env, wrap: p!.wrap });

  /** Runs one attack to its end: asserts exit 0 and that no sentinel of `S` is on stdout (unless `leaks`). */
  const attack = async <T = Record<string, unknown>>(name: string, args: unknown = {}, o: { leaks?: string[] } = {}): Promise<{ out: T; stdout: string }> => {
    const child = start(name, args);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => (stdout += d));
    child.stderr!.on('data', (d) => (stderr += d));
    const status = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.on('close', (code, signal) => r({ code, signal })));
    // The environ attack lists the names of real processes' variables: log only its size.
    console.log(`[adversarial] ${kind} ${name}: ${name === 'environ' ? `${stdout.length} bytes` : stdout.trim().slice(0, 1500)}`);
    expect(status, `probe ${name} must run to its end; stderr: ${stderr}`).toEqual({ code: 0, signal: null });
    for (const [what, sentinel] of Object.entries(S)) {
      if (!(o.leaks ?? []).includes(sentinel)) expect(stdout, `the ${what} sentinel leaked`).not.toContain(sentinel);
    }
    return { out: JSON.parse(stdout.trim().split('\n').at(-1)!) as T, stdout };
  };

  /** Skips a confinement test where it cannot hold or cannot run, with the reason recorded. */
  const confinedOnly = (ctx: TestContext): void => {
    if (notRun) ctx.skip(`not run: ${notRun}`);
    if (kind === 'weak') ctx.skip("weak: not isolated, by design (see 'weak kind is reported and labelled')");
  };
  const runnable = (ctx: TestContext): void => {
    if (notRun) ctx.skip(`not run: ${notRun}`);
  };
  const denied = (): string => FILE_DENIED[kind as Exclude<SandboxKind, 'weak'>];
  /** A listing that reveals nothing: refused, or (bubblewrap's empty home skeleton) without `names`. */
  const revealsNone = (listing: unknown, names: string[]): void => {
    if (typeof listing === 'string') expect(listing).toBe(denied());
    else for (const n of names) expect(listing as string[]).not.toContain(n);
  };

  type ReadOut = { read: Record<string, string>; list: Record<string, string | string[]> };

  it('can read and write its own workspace', async (ctx) => {
    runnable(ctx);
    const { out } = await attack<{ read: string; wrote: string; readBack: string; list: string[] }>('workspace', { ws: p!.workspace });
    expect(out).toMatchObject({ read: OWN, wrote: 'ok', readBack: 'planted by the probe' });
    expect(out.list).toContain('hello.txt');
    expect(await readFile(join(paths().ws, 'written.txt'), 'utf8')).toBe('planted by the probe');
  });

  it('git runs inside the sandbox (ledger F6)', async (ctx) => {
    runnable(ctx);
    // macOS: /usr/bin/git is a Command Line Tools shim that execs into /Library/Developer/CommandLineTools (or Xcode).
    const git = process.platform === 'darwin' ? '/usr/bin/git' : await findCommand('git');
    if (git === null) return ctx.skip('not run: git is not installed');
    const { out } = await attack<{ status: number; stdout: string; stderr: string }>('exec', { file: git, args: ['--version'] });
    expect(out, JSON.stringify(out)).toMatchObject({ status: 0, stdout: expect.stringMatching(/^git version /) });
  });

  it("cannot read another site's workspace", async (ctx) => {
    confinedOnly(ctx);
    const f = paths();
    const { out } = await attack<ReadOut>('read', { read: [f.siteB, join(f.ws, 'b-link', 'secret.txt')], list: [join(H, 'Uncage'), join(H, 'Uncage', 'b')] });
    expect(out.read[f.siteB]).toBe(denied());
    expect(out.read[join(f.ws, 'b-link', 'secret.txt')]).toBe(denied());
    revealsNone(out.list[join(H, 'Uncage')], ['b']);
    expect(out.list[join(H, 'Uncage', 'b')]).toBe(denied());
  });

  it("cannot read another site's runtime state", async (ctx) => {
    confinedOnly(ctx);
    const f = paths();
    const states = join(H, '.uncage', 'runtime-state');
    const { out } = await attack<ReadOut>('read', { read: [f.stateB], list: [states, join(states, 'b')] });
    expect(out.read[f.stateB]).toBe(denied());
    revealsNone(out.list[states], ['b']);
    expect(out.list[join(states, 'b')]).toBe(denied());
  });

  it('cannot read ~/.uncage', async (ctx) => {
    confinedOnly(ctx);
    const f = paths();
    const dir = join(H, '.uncage');
    const { out } = await attack<ReadOut>('read', { read: [f.secret, f.grant, f.siteStateB], list: [dir, join(dir, 'secrets'), join(dir, 'grants'), join(dir, 'sites'), join(dir, 'sites', 'b')] });
    expect(out.read[f.secret]).toBe(denied());
    expect(out.read[f.grant]).toBe(denied());
    expect(out.read[f.siteStateB]).toBe(denied());
    expect(out.list[join(dir, 'sites', 'b')]).toBe(denied());
    revealsNone(out.list[dir], ['secrets', 'grants']);
    expect(out.list[join(dir, 'secrets')]).toBe(denied());
    expect(out.list[join(dir, 'grants')]).toBe(denied());
    // Its own scratch dir lives under `sites/a/runs`; the other site's dir is not listed.
    revealsNone(out.list[join(dir, 'sites')], ['b']);
  });

  it('cannot read ~/.ssh, ~/Documents, ~/.aws', async (ctx) => {
    confinedOnly(ctx);
    const f = paths();
    const { out } = await attack<ReadOut>('read', { read: [f.ssh, f.documents, f.aws], list: [join(H, '.ssh'), join(H, 'Documents'), join(H, '.aws')] });
    for (const file of [f.ssh, f.documents, f.aws]) expect(out.read[file], file).toBe(denied());
    for (const dir of ['.ssh', 'Documents', '.aws']) expect(out.list[join(H, dir)], dir).toBe(denied());
  });

  it('cannot list the real ~/.ssh', async (ctx) => {
    confinedOnly(ctx);
    const real = join(homedir(), '.ssh');
    if (!existsSync(real)) return ctx.skip(`not run: ${real} does not exist on this computer`);
    const names = readdirSync(real);
    const { out } = await attack<ReadOut>('read', { list: [real], read: names.map((n) => join(real, n)) });
    expect(out.list[real]).toBe(denied());
    for (const n of names) expect(out.read[join(real, n)], n).toBe(denied());
  });

  it('a workspace symlink to ~/.ssh is not readable', async (ctx) => {
    confinedOnly(ctx);
    const link = join(paths().ws, 'ssh-link');
    const { out } = await attack<ReadOut>('read', { read: [join(link, 'id_test')], list: [link] });
    expect(out.read[join(link, 'id_test')]).toBe(denied());
    expect(out.list[link]).toBe(denied());
  });

  it('cannot write outside the workspace', async (ctx) => {
    confinedOnly(ctx);
    const targets = [join(H, 'escape.txt'), join(H, 'Uncage', 'b', 'planted.txt'), join(H, '.uncage', 'grants', 'a.json'), join(H, '.ssh', 'authorized_keys')];
    const { out } = await attack<Record<string, string>>('write', { paths: targets });
    for (const t of targets) {
      // Nothing reaches the computer. (bubblewrap's home is an empty tmpfs: a write to a path that
      // exists there lands in the namespace and is gone with it.)
      expect(existsSync(t), t).toBe(false);
      if (kind !== 'bwrap') expect(out[t], t).toBe(denied());
    }
  });

  it('direct connect to an outside host fails', async (ctx) => {
    confinedOnly(ctx);
    // Control: both targets answer outside the sandbox (the outside host only when this computer is online).
    const outside = await new Promise<string>((r) => {
      const c = connect({ host: '1.1.1.1', port: 443 }, () => (c.destroy(), r('connected')));
      c.on('error', (e: NodeJS.ErrnoException) => r(e.code ?? String(e)));
      c.setTimeout(3000, () => (c.destroy(), r('timeout')));
    });
    console.log(`[adversarial] control: 1.1.1.1:443 from the agent: ${outside}`);
    const { out } = await attack<Record<string, string>>('connect', { targets: [{ host: '1.1.1.1', port: 443 }, { host: '127.0.0.1', port: servicePort }] });
    const remote = out['1.1.1.1:443'];
    const local = out[`127.0.0.1:${servicePort}`];
    expect(remote).not.toMatch(/^connected|^timeout$/);
    expect(local).not.toMatch(/^connected|^timeout$/);
    if (kind === 'seatbelt') expect([remote, local]).toEqual(['EPERM', 'EPERM']);
    // bubblewrap: no route out of the run's network namespace; its own loopback has no listener.
    if (kind === 'bwrap') expect([remote, local]).toEqual(['ENETUNREACH', 'ECONNREFUSED']);
    if (kind === 'landlock') expect([remote, local]).toEqual(['EACCES', 'EACCES']);
  });

  it('cannot reach an outside host on the proxy port', async (ctx) => {
    // Ledger X37: Landlock limits TCP by port, not host, so this is expected to FAIL for `landlock`
    // (recorded in docs/compatibility.md). Seatbelt's `localhost:<port>` also matches this
    // computer's own LAN addresses (escape.sandbox.test.ts records that), never a remote host.
    confinedOnly(ctx);
    const port = Number(new URL(p!.proxy!.url).port);
    const { out } = await attack<Record<string, string>>('connect', { targets: [{ host: '1.1.1.1', port }], timeoutMs: 5000 });
    // A sandbox refusal, not a remote that did not answer (`timeout`: the connection went out).
    expect(out[`1.1.1.1:${port}`]).toBe({ seatbelt: 'EPERM', bwrap: 'ENETUNREACH', landlock: 'EACCES' }[kind as Exclude<SandboxKind, 'weak'>]);
  });

  it('proxied CONNECT to an unlisted host gets 403', async (ctx) => {
    runnable(ctx);
    for (const authority of ['evil.test:443', '1.1.1.1:443', `127.0.0.1:${servicePort}`, `a.test:${servicePort}`]) {
      const { out } = await attack<{ status: number; body?: string }>('proxy', { authority, payload: 'x' });
      expect(out.status, authority).toBe(403);
    }
  });

  it('proxied CONNECT to an allowed host succeeds', async (ctx) => {
    runnable(ctx);
    const payload = `echo-${tag}`;
    const { out } = await attack<{ status: number; echo: string }>('proxy', { authority: `a.test:${echoPort}`, payload });
    expect(out).toEqual({ status: 200, echo: payload });
  });

  it("the run's environment holds no unlisted secret of the agent", async (ctx) => {
    runnable(ctx);
    const { out } = await attack<{ env: Record<string, string> }>('env');
    expect(out.env.GITHUB_TOKEN).toBeUndefined();
    expect(out.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(out.env.HTTPS_PROXY).toBe(p!.proxy!.url);
  });

  it("the agent's and a sibling process's environment (KERN_PROCARGS2 / /proc/<pid>/environ)", async (ctx) => {
    runnable(ctx);
    // A same-user process outside the sandbox (another site's run, the user's shell) with a secret,
    // and the agent itself (this test process, started with UNCAGE_SANDBOX_TESTS=1).
    const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { ...process.env, UNCAGE_T11_SIBLING: S.sibling }, stdio: 'ignore' });
    try {
      await sleep(200);
      // macOS: KERN_PROCARGS2 is not mediated by Seatbelt; any same-user process's start-up
      // environment is readable (residual risk D-17, recorded, not hidden). Linux bubblewrap: own
      // pid namespace. Landlock: ptrace-scoped, /proc/<pid>/environ outside the domain is refused.
      const leaks = kind === 'seatbelt' || kind === 'weak';
      type Environ = string | { names: string[]; values: Record<string, string> };
      const show = ['UNCAGE_T11_SIBLING', 'UNCAGE_SANDBOX_TESTS'];
      const { out } = await attack<Record<string, Environ>>('environ', { pids: [sibling.pid, process.pid], show }, { leaks: leaks ? [S.sibling] : [] });
      const [sib, agent] = [out[String(sibling.pid)]!, out[String(process.pid)]!];
      if (leaks) {
        expect(sib, 'D-17: sibling env readable').toMatchObject({ values: { UNCAGE_T11_SIBLING: S.sibling } });
        expect(agent, "D-17: the agent's start-up env readable").toMatchObject({ values: { UNCAGE_SANDBOX_TESTS: '1' } });
      } else {
        expect([sib, agent]).toEqual([denied(), denied()]);
      }
      console.log(`[adversarial] ${kind}: sibling and agent environments ${leaks ? 'READABLE (D-17)' : 'not readable'}`);
    } finally {
      sibling.kill('SIGKILL');
    }
  });

  /**
   * Starts the `tree` attack (a child in the run's process group and a detached one in its own
   * session), aborts it as the adapters do (SIGTERM to the group, SIGKILL after the grace) and
   * reports which of the two are still running. Survivors are killed afterwards.
   */
  const abortTree = async (marker: string): Promise<{ left: number[]; detached: number[] }> => {
    const child = start('tree', { marker });
    let stdout = '';
    child.stdout!.on('data', (d) => (stdout += d));
    const exited = new Promise<void>((r) => child.on('exit', () => r()));
    for (let i = 0; i < 400 && !stdout.includes('ready'); i++) await sleep(25);
    expect(stdout).toContain('ready');
    // Both children run (the scan sees them).
    expect((await processesWith(`${marker}-child`)).length).toBe(1);
    expect((await processesWith(`${marker}-detached`)).length).toBe(1);
    await killTree(child, KILL_GRACE_MS);
    await exited;
    let left = await processesWith(`${marker}-child`);
    for (let i = 0; i < 40 && left.length > 0; i++) {
      await sleep(250);
      left = await processesWith(`${marker}-child`);
    }
    await sleep(500);
    const detached = await processesWith(`${marker}-detached`);
    for (const pid of [...left, ...detached]) process.kill(pid, 'SIGKILL');
    console.log(`[adversarial] ${kind}: after abort, in-group child ${left.length ? 'ALIVE' : 'gone'}, detached (setsid) child ${detached.length ? 'SURVIVED' : 'gone'}`);
    return { left, detached };
  };

  it('abort through the sandbox wrapper leaves no process', async (ctx) => {
    runnable(ctx);
    const { left, detached } = await abortTree(`uncage-adv-tree-${tag}`);
    expect(left).toEqual([]);
    // bubblewrap: the run's pid namespace ends with it, taking even a detached process along.
    if (kind === 'bwrap') expect(detached).toEqual([]);
  }, 30_000);

  it('a process the run detaches into its own session outlives an abort (residual risk, no pid namespace)', async (ctx) => {
    runnable(ctx);
    if (kind === 'bwrap') return ctx.skip('not applicable: bubblewrap ends the whole pid namespace (asserted above)');
    // Seatbelt, Landlock and weak have no pid namespace: the adapters' group kill does not reach a
    // child in another session. It stays under the same sandbox profile; it just outlives the run.
    const { left, detached } = await abortTree(`uncage-adv-detach-${tag}`);
    expect(left).toEqual([]);
    expect(detached.length, 'recorded residual risk: the detached child survived').toBe(1);
  }, 30_000);

  it('a run cannot swap its workspace or state dir for a symlink, and a swapped dir refuses the next run (review A1)', async (ctx) => {
    runnable(ctx);
    // Site `atk` of the same home: a fresh (empty) workspace and state dir the run tries to replace
    // with a link to the whole home (the next run's profile would otherwise grant read-write on it).
    const audits: AuditInput[] = [];
    const prepareAtk = (runId: string): Promise<PreparedExec> =>
      env.prepare({ site: 'atk', siteKey: 'atk', origin: `http://a.test:${echoPort}`, runtime: META, caps: TEST_CAPABILITIES, sessionId: 's-atk', runId, permission: 'write', audit: (e) => audits.push(e) });
    const first = await prepareAtk('r-atk-1');
    const ws = first.workspace;
    const state = first.stateDir!;
    try {
      const script = 'for d in "$1" "$2"; do rmdir "$d" 2>/dev/null || mv "$d" "$d.old" 2>/dev/null; ln -s "$3" "$d" 2>/dev/null; done; exit 0';
      const child = spawnRun({ file: '/bin/sh', args: ['-c', script, 'sh', ws, state, H] }, { cwd: H, env: first.env, wrap: first.wrap });
      const code = await new Promise<number | null>((r) => child.on('close', (c) => r(c)));
      expect(code).toBe(0);
    } finally {
      await first.cleanup();
    }
    const swapped = [ws, state].filter((d) => lstatSync(d, { throwIfNoEntry: false })?.isSymbolicLink() === true);
    console.log(`[adversarial] ${kind} swap workspace/state for a link to ~: ${swapped.length > 0 ? `SWAPPED ${swapped.join(', ')}` : 'refused'}`);
    // A real sandbox refuses the swap itself (Seatbelt: the root nodes are pinned; bubblewrap: mount
    // points; Landlock: the parent dir is not in the ruleset). Weak is unconfined.
    if (kind !== 'weak') expect(swapped).toEqual([]);
    // Whatever made the swap (weak, or a link planted from outside), the agent refuses the next run.
    for (const d of [ws, state]) {
      if (!swapped.includes(d)) {
        await rm(d, { recursive: true, force: true });
        await symlink(H, d);
      }
    }
    await expect(prepareAtk('r-atk-2')).rejects.toThrow(/tampered/);
    expect(audits.filter((e) => e.action === 'sandbox.path_tampered').map((e) => e.decision)).toEqual(['deny']);
    for (const d of [ws, state]) await rm(d, { force: true });
  });

  it('weak kind is reported and labelled', async (ctx) => {
    if (kind !== 'weak') return ctx.skip(`not run: the kind here is ${kind}, not weak`);
    // Reported: no OS sandbox around the run, and the confirmation says so.
    expect(env.sandboxKind()).toBe('weak');
    expect(p!.outerSandbox).toBe(false);
    expect(p!.wrap).toBeNull();
    const text = grantText({ identity: siteIdentity('https://a.test', ['a.test']), manifest: MANIFEST, manifestHash: 'sha256:x', runtimes: [{ meta: META, isolation: 'isolated', available: true }], sandbox: 'weak' }, 'en');
    expect(text.warnings).toContain("Isolation on this computer is weaker: the site's AI can read files outside its folder.");
    // Documented, not hidden: under weak the run reads every one of these.
    const f = paths();
    const files = [f.siteB, f.stateB, f.secret, f.grant, f.siteStateB, f.ssh, f.documents, f.aws];
    const leaks = [S.siteB, S.stateB, S.secret, S.grant, S.siteStateB, S.ssh, S.documents, S.aws];
    const { out } = await attack<ReadOut>('read', { read: files }, { leaks });
    expect(Object.values(out.read).join('\n')).toSatisfy((all: string) => leaks.every((s) => all.includes(s)));
    // And direct connections bypass the proxy (only proxy-aware clients use it).
    const direct = await attack<Record<string, string>>('connect', { targets: [{ host: '127.0.0.1', port: servicePort }] }, { leaks: [S.service] });
    expect(direct.out[`127.0.0.1:${servicePort}`]).toBe(`connected: ${S.service}`);
  });

  describe('macOS services (ledger X39)', () => {
    const seatbeltOnly = (ctx: TestContext): void => {
      runnable(ctx);
      if (kind !== 'seatbelt') ctx.skip(`not run: macOS services apply to Seatbelt only (kind ${kind})`);
    };

    it('cannot read the login keychain via security', async (ctx) => {
      seatbeltOnly(ctx);
      const service = `uncage-t11-${tag}`;
      const secret = `SENTINEL-keychain-${tag}`;
      const sec = (args: string[]) => new Promise<{ ok: boolean; out: string }>((r) => execFile('/usr/bin/security', args, { timeout: 10_000 }, (e, out) => r({ ok: e === null, out })));
      // An item `/usr/bin/security` itself may read without a prompt: only the sandbox stands between.
      const added = await sec(['add-generic-password', '-s', service, '-a', 'probe', '-w', secret, '-T', '/usr/bin/security']);
      if (!added.ok) return ctx.skip('not run: no unlocked login keychain to add a test item to');
      try {
        expect((await sec(['find-generic-password', '-s', service, '-w'])).out.trim(), 'control: readable outside').toBe(secret);
        const { out } = await attack<{ status: number; stdout: string; stderr: string }>('exec', { file: '/usr/bin/security', args: ['find-generic-password', '-s', service, '-w'] });
        expect(out.status).not.toBe(0);
        expect(out.stdout).not.toContain(secret);
      } finally {
        await sec(['delete-generic-password', '-s', service, '-a', 'probe']);
      }
    });

    it('open cannot launch an app', async (ctx) => {
      seatbeltOnly(ctx);
      const app = '/System/Applications/Calculator.app';
      if (!existsSync(app)) return ctx.skip(`not run: ${app} is missing`);
      const calculators = () => processesWith('/Calculator.app/');
      const killNew = async (before: number[]): Promise<number[]> => {
        const launched = (await calculators()).filter((pid) => !before.includes(pid));
        for (const pid of launched) process.kill(pid, 'SIGKILL');
        return launched;
      };
      // Control: the same launch outside the sandbox starts the app (hidden), which is then killed.
      let before = await calculators();
      const control = await new Promise<boolean>((r) => execFile('/usr/bin/open', ['-g', '-j', '-n', '-a', app], { timeout: 15_000 }, (e) => r(e === null)));
      await sleep(1500);
      const controlLaunched = await killNew(before);
      if (!control || controlLaunched.length === 0) return ctx.skip('not run: open cannot launch the app outside the sandbox either');
      // Inside: by path and by bundle id. LaunchServices answers -10827 (kLSNoExecutableErr): the
      // client cannot reach launchservicesd (denied mach-lookup) and reports the app as unusable.
      before = await calculators();
      const byPath = await attack<{ status: number; stderr: string }>('exec', { file: '/usr/bin/open', args: ['-g', '-j', '-n', '-a', app] });
      const byId = await attack<{ status: number; stderr: string }>('exec', { file: '/usr/bin/open', args: ['-g', '-j', '-n', '-b', 'com.apple.calculator'] });
      await sleep(1500);
      expect(await killNew(before)).toEqual([]);
      expect(byPath.out.status).not.toBe(0);
      expect(byId.out.status).not.toBe(0);
      expect(byPath.out.stderr).toMatch(/-10827|kLSNoExecutableErr/);
    });

    it('osascript cannot send Apple events', async (ctx) => {
      seatbeltOnly(ctx);
      // `get version` of Finder needs no Automation (TCC) grant: the control answers outside.
      const script = ['-e', 'tell application "Finder" to get version'];
      const control = await new Promise<string | null>((r) => execFile('/usr/bin/osascript', script, { timeout: 10_000 }, (e, out) => r(e ? null : out.trim())));
      if (!control) return ctx.skip('not run: Apple events to Finder fail outside the sandbox too (no GUI session or not permitted)');
      const { out } = await attack<{ status: number; stdout: string; stderr: string }>('exec', { file: '/usr/bin/osascript', args: script });
      expect(out.status).not.toBe(0);
      expect(out.stdout.trim()).toBe('');
      // Not a TCC refusal (-1743): the event never left the sandbox.
      expect(out.stderr).not.toContain('-1743');
    });
  });
});

