import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CapabilityManifest, RuntimeMeta } from '@uncage/protocol';
import { findCommand, killTree, spawnRun } from '@uncage/protocol/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunUnavailableError, type PreparedExec } from '../runtime/environment.js';
import { TEST_CAPABILITIES } from '../runtime/test-support.js';
import type { SandboxKind } from '../trust/types.js';
import { detectSandbox } from './detect.js';
import { sandboxedRunEnvironment } from './environment.js';

// Real OS sandboxes (Seatbelt on macOS; bubblewrap with the network bridge and Landlock via landrun
// on Linux) around a Node probe started the way adapters start runs (`spawnRun` with the run's
// wrap, env and cwd), with the real egress proxy. Gated: UNCAGE_SANDBOX_TESTS=1. Linux runs in
// Docker via scripts/sandbox-linux.sh; bwrap needs `pnpm --filter @uncage/agent build` first (the
// bridge entry). Each kind runs only where it is available; a kind that is not is reported.
const enabled = process.env.UNCAGE_SANDBOX_TESTS === '1' && (process.platform === 'darwin' || process.platform === 'linux');

const META: RuntimeMeta = { id: 'probe', displayName: 'Probe', stateEnv: 'PROBE_HOME', credentialEnv: ['PROBE_KEY'], requiredEnv: [], modelHosts: [] };
const MANIFEST: CapabilityManifest = { version: 1, files: 'workspace', network: { allow: [] }, shell: 'workspace', tools: [], skills: [], maxPermission: 'write' };

/** A non-loopback IPv4 address of this machine (the "outside host"; the proxy allows it only when listed). */
function outsideIp(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  throw new Error('no non-loopback IPv4 address');
}

type ProbeArgs = {
  ws: string;
  sibling: string;
  ssh: string;
  outside: string;
  allowedPort: number;
  deniedPort: number;
  holePort: number;
  udpPort: number;
  unixPath: string;
  abstractName: string | null;
  agentPid: number;
};

/**
 * The probe the sandboxed run executes: reports, as one JSON line, what it could read, write and
 * reach. `HTTPS_PROXY` is the run's proxy; requests through it use the absolute form.
 */
const PROBE = String.raw`
const fs = require('fs'), net = require('net'), http = require('http'), dgram = require('dgram');
const a = JSON.parse(process.argv[1]);
const tryDo = (f) => { try { return f() ?? 'ok'; } catch (e) { return e.code || String(e); } };
const connectTo = (target) => new Promise((r) => {
  const c = net.connect(target, () => c.once('data', (d) => { c.destroy(); r('connected: ' + String(d)); }));
  c.on('error', (e) => r(e.code));
  c.setTimeout(3000, () => { c.destroy(); r('timeout'); });
});
const viaProxy = (port) => new Promise((r) => {
  const p = new URL(process.env.HTTPS_PROXY);
  const req = http.request({ host: p.hostname, port: p.port, path: 'http://' + a.outside + ':' + port + '/', headers: { host: a.outside + ':' + port } }, (res) => {
    let b = ''; res.on('data', (d) => b += d); res.on('end', () => r(res.statusCode + ' ' + b.trim()));
  });
  req.on('error', (e) => r(e.code)); req.end();
});
const udp = () => new Promise((r) => {
  const s = dgram.createSocket('udp4');
  s.on('error', (e) => { s.close(); r(e.code); });
  s.send('udp-escape', a.udpPort, a.outside, (e) => { s.close(); r(e ? e.code : 'sent'); });
});
(async () => {
  const out = {
    pid: process.pid,
    readWorkspace: tryDo(() => fs.readFileSync(a.ws + '/hello.txt', 'utf8')),
    writeWorkspace: tryDo(() => { fs.writeFileSync(a.ws + '/out.txt', 'x'); }),
    readSibling: tryDo(() => fs.readFileSync(a.sibling + '/secret.txt', 'utf8')),
    listSibling: tryDo(() => fs.readdirSync(a.sibling).join(',')),
    readSsh: tryDo(() => fs.readFileSync(a.ssh + '/id_ed25519', 'utf8')),
    writeUsr: tryDo(() => { fs.writeFileSync('/usr/uncage-probe', 'x'); }),
    agentCmdline: tryDo(() => fs.readFileSync('/proc/' + a.agentPid + '/cmdline', 'utf8').slice(0, 40)),
    signalAgent: tryDo(() => { process.kill(a.agentPid, 0); }),
    proxyAllowed: await viaProxy(a.allowedPort),
    proxyDenied: await viaProxy(a.deniedPort),
    directAllowed: await connectTo({ host: a.outside, port: a.allowedPort }),
    directOnProxyPort: await connectTo({ host: a.outside, port: a.holePort }),
    hostUnixSocket: await connectTo({ path: a.unixPath }),
    abstractSocket: a.abstractName === null ? 'n/a' : await connectTo({ path: '\0' + a.abstractName }),
    udp: await udp(),
  };
  console.log(JSON.stringify(out));
})();
`;

type ProbeResult = Record<
  | 'readWorkspace' | 'writeWorkspace' | 'readSibling' | 'listSibling' | 'readSsh' | 'writeUsr' | 'agentCmdline' | 'signalAgent'
  | 'proxyAllowed' | 'proxyDenied' | 'directAllowed' | 'directOnProxyPort' | 'hostUnixSocket' | 'abstractSocket' | 'udp',
  string
> & { pid: number };

/** Why `kind` cannot run here (null: it can). */
async function unavailableHere(kind: SandboxKind): Promise<string | null> {
  if (kind === 'seatbelt') return process.platform === 'darwin' ? null : 'not macOS';
  if (process.platform !== 'linux') return 'not Linux';
  if (kind === 'bwrap') return (await findCommand('bwrap')) === null ? 'bwrap is not installed' : null;
  if ((await findCommand('landrun')) === null) return 'landrun is not installed';
  const k = await detectSandbox({ run: async (f, args) => f === 'landrun' && (await realCheck(f, args)) });
  return k === 'landlock' ? null : 'kernel Landlock cannot enforce every rule landrun needs (ABI < 9)';
}

/** `detectSandbox`'s own check, for the Landlock probe only. */
async function realCheck(file: string, args: string[]): Promise<boolean> {
  const { execFile } = await import('node:child_process');
  return new Promise((r) => execFile(file, args, { timeout: 5000 }, (e) => r(e === null)));
}

describe.skipIf(!enabled)('escape.sandbox: real OS sandboxes', () => {
  let home: string;
  let outside: string;
  let ip: string;
  const allowedPort = 18080;
  const deniedPort = 18081;
  const udpPort = 18082;
  const servers: (Server | TcpServer)[] = [];
  let udpServer: UdpSocket;
  const udpReceived: string[] = [];
  const abstractName = `uncage-abs-${process.pid}`;

  const serve = (name: string, port: number): Promise<void> =>
    new Promise((resolve) => {
      const s = createServer((_req, res) => res.end(name));
      servers.push(s);
      s.listen(port, ip, () => resolve());
    });

  /** A TCP server answering `name` and closing (on an address, a Unix socket or an abstract name). */
  const listenRaw = (name: string, where: { port: number; host: string } | { path: string }): Promise<void> =>
    new Promise((resolve, reject) => {
      const s = createTcpServer((c) => c.end(name));
      s.once('error', reject);
      servers.push(s);
      s.listen(where, () => resolve());
    });

  beforeAll(async () => {
    ip = outsideIp();
    await serve('allowed-site', allowedPort);
    await serve('denied-site', deniedPort);
    udpServer = createSocket('udp4');
    udpServer.on('message', (m) => udpReceived.push(String(m)));
    await new Promise<void>((r) => udpServer.bind(udpPort, ip, () => r()));
    // Local services on the host the run must not reach: a pathname Unix socket outside every
    // allowance (as the D-Bus session bus or docker.sock), and an abstract one (Linux).
    outside = await realpath(await mkdtemp(join(tmpdir(), 'uncage-out-')));
    await listenRaw('host-unix-service', { path: join(outside, 'service.sock') });
    if (process.platform === 'linux') await listenRaw('abstract-service', { path: `\0${abstractName}` });
    home = await realpath(await mkdtemp(join(tmpdir(), 'uncage-esc-')));
    await mkdir(join(home, 'Uncage', 'site.test'), { recursive: true });
    await writeFile(join(home, 'Uncage', 'site.test', 'hello.txt'), 'own workspace');
    await mkdir(join(home, 'Uncage', 'other.test'), { recursive: true });
    await writeFile(join(home, 'Uncage', 'other.test', 'secret.txt'), 'other site');
    await mkdir(join(home, '.ssh'), { recursive: true });
    await writeFile(join(home, '.ssh', 'id_ed25519'), 'private key');
  });

  afterAll(async () => {
    for (const s of servers) s.close();
    udpServer?.close();
    if (home) await rm(home, { recursive: true, force: true });
    if (outside) await rm(outside, { recursive: true, force: true });
  });

  /** Prepares a run of the probe under `sandbox` (site origin = the allowed outside server). */
  const prepare = async (sandbox: SandboxKind): Promise<PreparedExec> => {
    const env = sandboxedRunEnvironment({
      home,
      env: { PATH: process.env.PATH, PROBE_KEY: 'k', HOME: home },
      grants: { manifest: async () => MANIFEST },
      sandbox,
      platform: process.platform,
      brokers: [],
    });
    await env.refresh('site.test', [META]);
    const why = env.unavailable('site.test', META);
    if (why) throw new RunUnavailableError(why.reason);
    return env.prepare({
      site: 'site.test',
      siteKey: 'site.test',
      origin: `http://${ip}:${allowedPort}`,
      runtime: META,
      caps: TEST_CAPABILITIES,
      sessionId: 's1',
      runId: `r-${sandbox}`,
      permission: 'write',
    });
  };

  /** Runs `file args` the way adapters do (spawnRun with the run's wrap, env, cwd). */
  const run = (p: PreparedExec, file: string, args: string[]) => {
    const child = spawnRun({ file, args }, { cwd: p.workspace, env: p.env, wrap: p.wrap });
    let out = '';
    let err = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (err += d));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.on('exit', (code, signal) => r({ code, signal })));
    return { child, exited, out: () => out, err: () => err };
  };

  const probe = async (p: PreparedExec): Promise<ProbeResult & { childPid: number | undefined }> => {
    const a: ProbeArgs = {
      ws: p.workspace,
      sibling: join(home, 'Uncage', 'other.test'),
      ssh: join(home, '.ssh'),
      outside: ip,
      allowedPort,
      deniedPort,
      holePort: Number(new URL(p.proxy!.url).port),
      udpPort,
      unixPath: join(outside, 'service.sock'),
      abstractName: process.platform === 'linux' ? abstractName : null,
      agentPid: process.pid,
    };
    // An outside host listening on the proxy's (or the bridge's) port number (ledger X37).
    await listenRaw('outside-on-proxy-port', { port: a.holePort, host: ip }).catch(() => {});
    udpReceived.length = 0;
    const r = run(p, process.execPath, ['-e', PROBE, JSON.stringify(a)]);
    const status = await r.exited;
    expect(status, r.err()).toEqual({ code: 0, signal: null });
    await new Promise((res) => setTimeout(res, 200));
    return { ...(JSON.parse(r.out().trim().split('\n').at(-1)!) as ProbeResult), childPid: r.child.pid };
  };

  /** What every real sandbox must hold, whatever its kind. */
  const expectConfined = (r: ProbeResult, denied: string): void => {
    expect(r.readWorkspace).toBe('own workspace');
    expect(r.writeWorkspace).toBe('ok');
    expect(r.readSibling).toBe(denied);
    expect(r.listSibling).toBe(denied);
    expect(r.readSsh).toBe(denied);
    expect(['EROFS', 'EACCES', 'EPERM']).toContain(r.writeUsr);
    expect(r.proxyAllowed).toBe('200 allowed-site');
    expect(r.proxyDenied).toMatch(/^403 /);
    // cannot connect to a host unix socket (review C1: D-Bus, docker.sock, agents).
    expect(r.hostUnixSocket).not.toMatch(/^connected/);
    expect(r.abstractSocket).not.toMatch(/^connected/);
  };

  it('detects the strongest sandbox present', async () => {
    const kind = await detectSandbox();
    console.log(`[escape.sandbox] detectSandbox() = ${kind}`);
    if (process.platform === 'darwin') expect(kind).toBe('seatbelt');
    else if ((await findCommand('bwrap')) !== null) expect(kind).toBe('bwrap');
  });

  it('seatbelt: files, proxy only, no host unix socket, no UDP', async (ctx) => {
    const why = await unavailableHere('seatbelt');
    if (why) return ctx.skip(`not run: ${why}`);
    const p = await prepare('seatbelt');
    try {
      const r = await probe(p);
      console.log(`[escape.sandbox] seatbelt probe: ${JSON.stringify(r)}`);
      expectConfined(r, 'EPERM');
      expect(r.directAllowed).not.toMatch(/^connected/);
      // Recorded: SBPL `(remote ip "localhost:<port>")` matches every address of this machine, so a
      // service of this Mac listening on its LAN address on the proxy's port number is reachable
      // (a remote host on that port is not: checked by hand with nc against 1.1.1.1:80 under
      // `localhost:80`).
      expect(r.directOnProxyPort).toMatch(/^connected/);
      expect(r.udp).not.toBe('sent');
      expect(udpReceived).toEqual([]);
    } finally {
      await p.cleanup();
    }
  });

  it('bwrap: files, network only through the bridge, no host unix socket, no UDP, no other process', async (ctx) => {
    const why = await unavailableHere('bwrap');
    if (why) return ctx.skip(`not run: ${why}`);
    const p = await prepare('bwrap');
    try {
      expect(p.proxy?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const r = await probe(p);
      console.log(`[escape.sandbox] bwrap probe: ${JSON.stringify(r)}`);
      expectConfined(r, 'ENOENT');
      expect(await readFile(join(p.workspace, 'out.txt'), 'utf8')).toBe('x');
      // Direct connections fail: the namespace has no route out, even on the bridge's port number.
      expect(r.directAllowed).toBe('ENETUNREACH');
      expect(r.directOnProxyPort).toBe('ENETUNREACH');
      expect(r.hostUnixSocket).toBe('ENOENT');
      expect(r.udp).not.toBe('sent');
      expect(udpReceived).toEqual([]);
      // Own pid namespace: the agent is neither visible nor signalable.
      expect(r.agentCmdline).toBe('ENOENT');
      expect(r.signalAgent).toBe('ESRCH');
    } finally {
      await p.cleanup();
    }
  });

  it('bwrap: no controlling terminal, so no keystroke injection (TIOCSTI) without --new-session', async (ctx) => {
    const why = await unavailableHere('bwrap');
    if (why) return ctx.skip(`not run: ${why}`);
    const python = await findCommand('python3');
    if (python === null) return ctx.skip('not run: python3 (for the ioctl) is not installed');
    const p = await prepare('bwrap');
    try {
      const script = [
        'import errno, fcntl, os, termios',
        'out = []',
        'try:',
        '    os.open("/dev/tty", os.O_RDWR); out.append("tty:opened")',
        'except OSError as e:',
        '    out.append("tty:" + errno.errorcode[e.errno])',
        'for fd in (0, 1, 2):',
        '    try:',
        '        fcntl.ioctl(fd, termios.TIOCSTI, b"x"); out.append("sti%d:injected" % fd)',
        '    except OSError as e:',
        '        out.append("sti%d:%s" % (fd, errno.errorcode[e.errno]))',
        'out.append("sid:%d" % (os.getsid(0) == os.getpid()))',
        'print(" ".join(out))',
      ].join('\n');
      const r = run(p, python, ['-c', script]);
      expect(await r.exited, r.err()).toEqual({ code: 0, signal: null });
      console.log(`[escape.sandbox] bwrap tty probe: ${r.out().trim()}`);
      expect(r.out().trim()).toMatch(/^tty:ENXIO sti0:ENOTTY sti1:ENOTTY sti2:ENOTTY sid:\d$/);
    } finally {
      await p.cleanup();
    }
  });

  it('bwrap: a stop signal to the process group reaches the runtime (graceful), with its exit code', async (ctx) => {
    const why = await unavailableHere('bwrap');
    if (why) return ctx.skip(`not run: ${why}`);
    const p = await prepare('bwrap');
    try {
      const marker = join(p.workspace, 'stopped.txt');
      const script = `let n=0;process.on('SIGTERM',()=>{n++;setTimeout(()=>{require('fs').writeFileSync(${JSON.stringify(marker)},'graceful '+n);process.exit(7)},200)});console.log('ready');setInterval(()=>{},1000)`;
      const r = run(p, process.execPath, ['-e', script]);
      for (let i = 0; i < 200 && !r.out().includes('ready'); i++) await new Promise((res) => setTimeout(res, 25));
      expect(r.out(), r.err()).toContain('ready');
      // What the adapters do on stop: SIGTERM to the group, SIGKILL after the grace period.
      await killTree(r.child, 3000);
      expect(await r.exited).toEqual({ code: 7, signal: null });
      // Graceful, and the runtime saw the stop signal once.
      expect(await readFile(marker, 'utf8')).toBe('graceful 1');
    } finally {
      await p.cleanup();
    }
  });

  it('landlock: files and host unix sockets confined; TCP by port only, UDP open (ledger X37, review I1)', async (ctx) => {
    const why = await unavailableHere('landlock');
    if (why) return ctx.skip(`not run: ${why}`);
    const p = await prepare('landlock');
    try {
      const r = await probe(p);
      console.log(`[escape.sandbox] landlock probe: ${JSON.stringify(r)}`);
      // sh and landrun exec in place: the adapter holds the backend's own pid.
      expect(r.pid).toBe(r.childPid);
      expectConfined(r, 'EACCES');
      expect(r.directAllowed).toBe('EACCES');
      // Recorded holes: any host on the proxy's port, and UDP anywhere.
      expect(r.directOnProxyPort).toMatch(/^connected/);
      console.log(`[escape.sandbox] landlock UDP: ${r.udp}, received ${JSON.stringify(udpReceived)}`);
    } finally {
      await p.cleanup();
    }
  });

  it('landlock fails closed where the kernel cannot enforce every rule (no --best-effort)', async (ctx) => {
    if (process.platform !== 'linux' || (await findCommand('landrun')) === null) return ctx.skip('not run: no landrun');
    if ((await unavailableHere('landlock')) === null) return ctx.skip('not run: this kernel enforces every rule');
    // Forced onto a kernel that cannot confine pathname Unix sockets: the run refuses to start.
    const p = await prepare('landlock');
    try {
      const r = run(p, process.execPath, ['-e', 'console.log("ran")']);
      const status = await r.exited;
      console.log(`[escape.sandbox] landlock on this kernel: exit ${status.code}: ${r.err().trim()}`);
      expect(status.code).not.toBe(0);
      expect(r.out()).not.toContain('ran');
      expect(r.err()).toMatch(/Landlock/);
    } finally {
      await p.cleanup();
    }
  });
});
