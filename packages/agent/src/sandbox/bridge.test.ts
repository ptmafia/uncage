import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { forwardTcpToUnix, forwardUnixToTcp, parseBridgeArgs } from './bridge.js';

const BRIDGE_TS = fileURLToPath(new URL('./bridge.ts', import.meta.url));

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const tempDir = async (): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), 'uncage-br-'));
  cleanups.push(() => rm(d, { recursive: true, force: true }));
  return d;
};

const closing = (s: Server): Server => {
  cleanups.push(() => new Promise<void>((r) => s.close(() => r())));
  return s;
};

/** A server that answers every chunk upper-cased, on a Unix socket or 127.0.0.1:0. */
function upperServer(where: { path: string } | { port: 0 }): Promise<Server> {
  const s = createServer((c) => c.on('data', (d) => c.write(d.toString().toUpperCase())).on('error', () => {}));
  return new Promise((resolve) => s.listen({ ...where, ...('port' in where && { host: '127.0.0.1' }) }, () => resolve(closing(s))));
}

/** Sends `text` to `target` and resolves with the first answer. */
function roundTrip(target: { port: number; host: string } | { path: string }, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = connect(target, () => c.write(text));
    c.once('data', (d) => {
      resolve(d.toString());
      c.destroy();
    });
    c.once('error', reject);
  });
}

const portOf = (s: Server): number => (s.address() as AddressInfo).port;

/** A port that was free a moment ago on 127.0.0.1. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = portOf(s);
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** Runs the bridge CLI from source (type stripping) as its own process (`detached`: its own group, as under spawnRun). */
function bridgeProcess(argv: string[], o: { detached?: boolean } = {}) {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', `import { bridgeCli } from ${JSON.stringify(pathToFileURL(BRIDGE_TS).href)}; await bridgeCli(process.argv.slice(1));`, ...argv],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: o.detached ?? false },
  );
  cleanups.push(() => {
    try {
      process.kill(o.detached ? -child.pid! : child.pid!, 'SIGKILL');
    } catch {
      /* gone */
    }
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.on('exit', (code, signal) => r({ code, signal })));
  const waitOut = async (text: string): Promise<void> => {
    for (let i = 0; i < 200 && !out.includes(text); i++) await new Promise((r) => setTimeout(r, 25));
    if (!out.includes(text)) throw new Error(`no ${JSON.stringify(text)} in output: ${out} ${err}`);
  };
  return { child, exited, waitOut, out: () => out, err: () => err };
}

/** The bridge (bubblewrap, Linux) speaks filesystem Unix sockets: never run on Windows (review B4). */
const posixIt = it.skipIf(process.platform === 'win32');

describe('bridge', () => {
  posixIt('bridge forwards bytes to the unix socket', async () => {
    const dir = await tempDir();
    const sock = join(dir, 'p');
    await upperServer({ path: sock });
    const bridge = closing(await forwardTcpToUnix(0, sock));
    expect(await roundTrip({ port: portOf(bridge), host: '127.0.0.1' }, 'hello proxy')).toBe('HELLO PROXY');
    // Bound to loopback only.
    expect((bridge.address() as AddressInfo).address).toBe('127.0.0.1');

    // The agent's side for a loopback server (the site MCP server): socket in, TCP out.
    const mcp = await upperServer({ port: 0 });
    const inbound = join(dir, 'l');
    closing(await forwardUnixToTcp(inbound, portOf(mcp)));
    expect(await roundTrip({ path: inbound }, 'tools/list')).toBe('TOOLS/LIST');
  });

  posixIt('a command reaches the unix socket through the bridge port', async () => {
    const dir = await tempDir();
    const sock = join(dir, 'p');
    await upperServer({ path: sock });
    const [inner, extra] = [await freePort(), await freePort()];
    const mcp = join(dir, 'm');
    await upperServer({ path: mcp });
    const probe = `const net=require('net');const ask=(p,t)=>new Promise((r)=>{const c=net.connect(p,'127.0.0.1',()=>c.write(t));c.once('data',(d)=>{r(String(d));c.destroy()})});(async()=>{console.log(await ask(${inner},'via proxy'));console.log(await ask(${extra},'via mcp'))})()`;
    const b = bridgeProcess([sock, String(inner), `${extra}=${mcp}`, '--', process.execPath, '-e', probe]);
    expect(await b.exited).toEqual({ code: 0, signal: null });
    expect(b.out()).toBe('VIA PROXY\nVIA MCP\n');
  });

  posixIt('bridge forwards SIGTERM and exit code', async () => {
    const dir = await tempDir();
    const sock = join(dir, 'p');
    await upperServer({ path: sock });
    const marker = join(dir, 'stopped');
    // The command shuts down gracefully on SIGTERM (writes a marker) and exits 7.
    const graceful = `process.on('SIGTERM',()=>{require('fs').writeFileSync(${JSON.stringify(marker)},'graceful');process.exit(7)});console.log('ready');setInterval(()=>{},1000)`;
    const b = bridgeProcess([sock, String(await freePort()), '--', process.execPath, '-e', graceful]);
    await b.waitOut('ready');
    // Only the bridge is signalled (as when bwrap's namespace init ignores it): it passes it on.
    b.child.kill('SIGTERM');
    expect(await b.exited).toEqual({ code: 7, signal: null });
    expect(await readFile(marker, 'utf8')).toBe('graceful');

    // A plain exit code and a death by signal come out the same way.
    const plain = bridgeProcess([sock, String(await freePort()), '--', process.execPath, '-e', 'process.exit(3)']);
    expect(await plain.exited).toEqual({ code: 3, signal: null });
    const killed = bridgeProcess([sock, String(await freePort()), '--', process.execPath, '-e', "process.kill(process.pid,'SIGKILL')"]);
    expect(await killed.exited).toEqual({ code: null, signal: 'SIGKILL' });
    const missing = bridgeProcess([sock, String(await freePort()), '--', join(dir, 'no-such-command')]);
    expect((await missing.exited).code).toBe(127);
  });

  posixIt('a half-closed request still gets its answer', async () => {
    const dir = await tempDir();
    const sock = join(dir, 'p');
    // Answers only once the client has finished sending (it half-closes).
    const s = createServer({ allowHalfOpen: true }, (c) => {
      let got = '';
      c.on('data', (d) => (got += d)).on('end', () => c.end(`got ${got}`));
    });
    await new Promise<void>((r) => s.listen(sock, () => r()));
    closing(s);
    const bridge = closing(await forwardTcpToUnix(0, sock));
    const answer = await new Promise<string>((resolve, reject) => {
      let out = '';
      const c = connect({ port: portOf(bridge), host: '127.0.0.1', allowHalfOpen: true }, () => c.end('request'));
      c.on('data', (d) => (out += d)).on('end', () => resolve(out)).on('error', reject);
    });
    expect(answer).toBe('got request');
  });

  it.skipIf(process.platform === 'win32')('a stop signal to the whole group reaches the command once', async () => {
    const dir = await tempDir();
    const sock = join(dir, 'p');
    await upperServer({ path: sock });
    const marker = join(dir, 'count');
    // Counts SIGTERMs (a runtime may treat a second one as "force quit"), reports after a moment.
    const counting = `let n=0;process.on('SIGTERM',()=>{n++;setTimeout(()=>{require('fs').writeFileSync(${JSON.stringify(marker)},String(n));process.exit(0)},300)});console.log('ready');setInterval(()=>{},1000)`;
    const b = bridgeProcess([sock, String(await freePort()), '--', process.execPath, '-e', counting], { detached: true });
    await b.waitOut('ready');
    process.kill(-b.child.pid!, 'SIGTERM');
    expect(await b.exited).toEqual({ code: 0, signal: null });
    expect(await readFile(marker, 'utf8')).toBe('1');
  });

  it('parses its arguments strictly', () => {
    expect(parseBridgeArgs(['/s', '3128', '4000=/m', '--', 'node', '-v'])).toEqual({
      forwards: [
        { socket: '/s', port: 3128 },
        { socket: '/m', port: 4000 },
      ],
      command: ['node', '-v'],
    });
    for (const bad of [['/s', '3128', 'node'], ['/s', '3128', '--'], ['/s', '0', '--', 'x'], ['/s', '3128', '3128=/m', '--', 'x'], ['/s', '3128', '=/m', '--', 'x'], ['/s', '12a', '--', 'x']]) {
      expect(() => parseBridgeArgs(bad)).toThrow();
    }
  });
});
