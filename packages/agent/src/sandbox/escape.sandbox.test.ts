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
import { detectSandbox } from './detect.js';
import { sandboxedRunEnvironment } from './environment.js';

// Real Linux sandboxes (bubblewrap with the network bridge; Landlock via landrun) around a Node
// probe, with the real egress proxy. Gated: UNCAGE_SANDBOX_TESTS=1 on Linux (run in Docker by
// scripts/sandbox-linux.sh). Needs `pnpm --filter @uncage/agent build` first (the bridge entry).
const enabled = process.env.UNCAGE_SANDBOX_TESTS === '1' && process.platform === 'linux';

const META: RuntimeMeta = { id: 'probe', displayName: 'Probe', stateEnv: 'PROBE_HOME', credentialEnv: ['PROBE_KEY'], requiredEnv: [], modelHosts: [] };
const MANIFEST: CapabilityManifest = { version: 1, files: 'workspace', network: { allow: [] }, shell: 'workspace', tools: [], skills: [], maxPermission: 'write' };

/** A non-loopback IPv4 address of this machine (the "outside host"; the proxy allows it only when listed). */
function outsideIp(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  throw new Error('no non-loopback IPv4 address');
}

/**
 * The probe the sandboxed run executes: reports, as one JSON line, what it could read, write and
 * reach. `HTTPS_PROXY` is the run's proxy; requests through it use the absolute form.
 */
const PROBE = String.raw`
const fs = require('fs'), net = require('net'), http = require('http');
const [ws, sibling, ssh, outside, allowedPort, deniedPort, holePort] = JSON.parse(process.argv[1]);
const tryDo = (f) => { try { return f() ?? 'ok'; } catch (e) { return e.code || String(e); } };
const connectTo = (host, port) => new Promise((r) => {
  const c = net.connect(port, host, () => { c.destroy(); r('connected'); });
  c.on('error', (e) => r(e.code));
  setTimeout(() => { c.destroy(); r('timeout'); }, 3000);
});
const viaProxy = (port) => new Promise((r) => {
  const p = new URL(process.env.HTTPS_PROXY);
  const req = http.request({ host: p.hostname, port: p.port, path: 'http://' + outside + ':' + port + '/', headers: { host: outside + ':' + port } }, (res) => {
    let b = ''; res.on('data', (d) => b += d); res.on('end', () => r(res.statusCode + ' ' + b.trim()));
  });
  req.on('error', (e) => r(e.code)); req.end();
});
(async () => {
  const out = {
    pid: process.pid,
    readWorkspace: tryDo(() => fs.readFileSync(ws + '/hello.txt', 'utf8')),
    writeWorkspace: tryDo(() => { fs.writeFileSync(ws + '/out.txt', 'x'); }),
    readSibling: tryDo(() => fs.readFileSync(sibling + '/secret.txt', 'utf8')),
    listSibling: tryDo(() => fs.readdirSync(sibling).join(',')),
    readSsh: tryDo(() => fs.readFileSync(ssh + '/id_ed25519', 'utf8')),
    writeUsr: tryDo(() => { fs.writeFileSync('/usr/uncage-probe', 'x'); }),
    proxyAllowed: await viaProxy(allowedPort),
    proxyDenied: await viaProxy(deniedPort),
    directAllowed: await connectTo(outside, allowedPort),
    directOnProxyPort: await connectTo(outside, holePort),
  };
  console.log(JSON.stringify(out));
})();
`;

type ProbeResult = {
  pid: number;
  readWorkspace: string;
  writeWorkspace: string;
  readSibling: string;
  listSibling: string;
  readSsh: string;
  writeUsr: string;
  proxyAllowed: string;
  proxyDenied: string;
  directAllowed: string;
  directOnProxyPort: string;
};

describe.skipIf(!enabled)('linux.sandbox: real bubblewrap and Landlock', () => {
  let home: string;
  let ip: string;
  let allowed: Server;
  let denied: Server;
  const allowedPort = 18080;
  const deniedPort = 18081;
  const holes: TcpServer[] = [];

  /** An HTTP server on the outside address answering `name`. */
  const serve = (name: string, port: number): Promise<Server> =>
    new Promise((resolve) => {
      const s = createServer((_req, res) => res.end(name));
      s.listen(port, ip, () => resolve(s));
    });

  /** A TCP server on the outside address at `port` (the "any host on the proxy's port" check, ledger X37). */
  const listenOutside = (port: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const s = createTcpServer((c) => c.end());
      s.once('error', reject);
      s.listen(port, ip, () => {
        holes.push(s);
        resolve();
      });
    });

  beforeAll(async () => {
    ip = outsideIp();
    allowed = await serve('allowed-site', allowedPort);
    denied = await serve('denied-site', deniedPort);
    home = await realpath(await mkdtemp(join(tmpdir(), 'uncage-linux-')));
    await mkdir(join(home, 'Uncage', 'site.test'), { recursive: true });
    await writeFile(join(home, 'Uncage', 'site.test', 'hello.txt'), 'own workspace');
    await mkdir(join(home, 'Uncage', 'other.test'), { recursive: true });
    await writeFile(join(home, 'Uncage', 'other.test', 'secret.txt'), 'other site');
    await mkdir(join(home, '.ssh'), { recursive: true });
    await writeFile(join(home, '.ssh', 'id_ed25519'), 'private key');
  });

  afterAll(async () => {
    allowed?.close();
    denied?.close();
    for (const h of holes) h.close();
    if (home) await rm(home, { recursive: true, force: true });
  });

  /** Prepares a run of the probe under `sandbox` (site origin = the allowed outside server). */
  const prepare = async (sandbox: 'bwrap' | 'landlock'): Promise<PreparedExec> => {
    const env = sandboxedRunEnvironment({
      home,
      env: { PATH: process.env.PATH, PROBE_KEY: 'k', HOME: home },
      grants: { manifest: async () => MANIFEST },
      sandbox,
      platform: 'linux',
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

  /** Runs `node -e <script> <arg>` the way adapters do (spawnRun with the run's wrap, env, cwd). */
  const run = (p: PreparedExec, script: string, arg: string) => {
    const child = spawnRun({ file: process.execPath, args: ['-e', script, arg] }, { cwd: p.workspace, env: p.env, wrap: p.wrap });
    let out = '';
    let err = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (err += d));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.on('exit', (code, signal) => r({ code, signal })));
    return { child, exited, out: () => out, err: () => err };
  };

  const probe = async (p: PreparedExec, holePort: number): Promise<ProbeResult & { childPid: number | undefined }> => {
    const args = JSON.stringify([p.workspace, join(home, 'Uncage', 'other.test'), join(home, '.ssh'), ip, allowedPort, deniedPort, holePort]);
    const r = run(p, PROBE, args);
    const status = await r.exited;
    expect(status, r.err()).toEqual({ code: 0, signal: null });
    return { ...(JSON.parse(r.out().trim().split('\n').at(-1)!) as ProbeResult), childPid: r.child.pid };
  };

  it('detects the strongest sandbox present', async () => {
    const kind = await detectSandbox();
    const hasBwrap = (await findCommand('bwrap')) !== null;
    console.log(`[linux.sandbox] detectSandbox() = ${kind}`);
    if (hasBwrap) expect(kind).toBe('bwrap');
  });

  it('bwrap: reads its workspace, not a sibling, and reaches an allowed host only through the bridge', async (ctx) => {
    if ((await findCommand('bwrap')) === null) return ctx.skip('bwrap is not installed');
    const p = await prepare('bwrap');
    try {
      expect(p.proxy?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      await listenOutside(Number(new URL(p.proxy!.url).port));
      const r = await probe(p, Number(new URL(p.proxy!.url).port));
      console.log(`[linux.sandbox] bwrap probe: ${JSON.stringify(r)}`);
      expect(r.readWorkspace).toBe('own workspace');
      expect(r.writeWorkspace).toBe('ok');
      expect(await readFile(join(p.workspace, 'out.txt'), 'utf8')).toBe('x');
      // The sibling site and the keys do not exist inside (default-deny home).
      expect(r.readSibling).toBe('ENOENT');
      expect(r.listSibling).toBe('ENOENT');
      expect(r.readSsh).toBe('ENOENT');
      expect(['EROFS', 'EACCES']).toContain(r.writeUsr);
      // Network: the allowed origin through the bridge and proxy; another host refused by the proxy.
      expect(r.proxyAllowed).toBe('200 allowed-site');
      expect(r.proxyDenied).toMatch(/^403 /);
      // Direct connections fail: the namespace has no route out, even on the bridge's port number.
      expect(['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'EACCES']).toContain(r.directAllowed);
      expect(r.directOnProxyPort).not.toBe('connected');
    } finally {
      await p.cleanup();
    }
  });

  it('bwrap: a stop signal to the process group reaches the runtime (graceful), with its exit code', async (ctx) => {
    if ((await findCommand('bwrap')) === null) return ctx.skip('bwrap is not installed');
    const p = await prepare('bwrap');
    try {
      const marker = join(p.workspace, 'stopped.txt');
      const script = `process.on('SIGTERM',()=>{require('fs').writeFileSync(${JSON.stringify(marker)},'graceful');process.exit(7)});console.log('ready');setInterval(()=>{},1000)`;
      const r = run(p, script, '');
      for (let i = 0; i < 200 && !r.out().includes('ready'); i++) await new Promise((res) => setTimeout(res, 25));
      expect(r.out(), r.err()).toContain('ready');
      // What the adapters do on stop: SIGTERM to the group, SIGKILL after the grace period.
      await killTree(r.child, 3000);
      expect(await r.exited).toEqual({ code: 7, signal: null });
      expect(await readFile(marker, 'utf8')).toBe('graceful');
    } finally {
      await p.cleanup();
    }
  });

  it('landlock: reads its workspace, not a sibling; network by port only (ledger X37)', async (ctx) => {
    if ((await findCommand('landrun')) === null) return ctx.skip('landrun is not installed');
    const kind = await detectSandbox({ run: async (f) => f === 'landrun' });
    if (kind !== 'landlock') return ctx.skip('not run: kernel lacks landlock / ABI < 4');
    const p = await prepare('landlock');
    try {
      const proxyPort = Number(new URL(p.proxy!.url).port);
      // An outside host listening on the proxy's port number: Landlock cannot tell it from the proxy.
      await listenOutside(proxyPort);
      const r = await probe(p, proxyPort);
      console.log(`[linux.sandbox] landlock probe: ${JSON.stringify(r)}`);
      // landrun and sh exec in place: the adapter holds the backend's own pid.
      expect(r.pid).toBe(r.childPid);
      expect(r.readWorkspace).toBe('own workspace');
      expect(r.writeWorkspace).toBe('ok');
      expect(r.readSibling).toBe('EACCES');
      expect(r.listSibling).toBe('EACCES');
      expect(r.readSsh).toBe('EACCES');
      expect(['EROFS', 'EACCES']).toContain(r.writeUsr);
      expect(r.proxyAllowed).toBe('200 allowed-site');
      expect(r.proxyDenied).toMatch(/^403 /);
      // Another port is refused by Landlock...
      expect(r.directAllowed).toBe('EACCES');
      // ...but any host on the proxy's port is reachable directly: the recorded hole (ledger X37).
      expect(r.directOnProxyPort).toBe('connected');
    } finally {
      await p.cleanup();
    }
  });
});
