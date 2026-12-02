import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STOP_WAIT_MS } from '@uncage/protocol/node';
import {
  CONTROL_CALL_TIMEOUT_MS,
  CONTROL_CHANGE_TIMEOUT_MS,
  HUB_CALL_TIMEOUT_MS,
  controlClient,
  controlOpTimeoutMs,
  controlSocketPath,
  controlTokenFile,
  helloProof,
  startControlServer,
  type ControlServer,
} from './control.js';

let home: string;
let server: ControlServer | undefined;
beforeEach(async () => {
  home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-ctl-')));
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(home, { recursive: true, force: true });
});

const STATUS = { pid: 123, version: '0.0.0', sites: [], runtimes: [] };
const handlers = {
  status: async () => STATUS,
  echo: async (args: Record<string, unknown>) => args,
  fails: async () => {
    throw Object.assign(new Error('the site is not connected'), { code: 'not_connected' });
  },
};

/** Sends raw lines on a fresh connection; every answer until the server closes it (or `want` answers). */
function raw(lines: string[], want = lines.length): Promise<{ answers: unknown[]; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const s = connect(controlSocketPath(home));
    const answers: unknown[] = [];
    let buf = '';
    s.setEncoding('utf8');
    s.on('error', reject);
    s.on('data', (d: string) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        answers.push(JSON.parse(buf.slice(0, nl)));
        buf = buf.slice(nl + 1);
      }
      if (answers.length >= want) setTimeout(() => (s.destroy(), resolve({ answers, closed: false })), 50);
    });
    s.on('close', () => resolve({ answers, closed: true }));
    s.on('connect', () => s.write(lines.map((l) => `${l}\n`).join('')));
  });
}

describe.skipIf(process.platform === 'win32')('control socket', () => {
  it('rejects a request without the token', async () => {
    server = await startControlServer({ home, handlers });
    const token = (await readFile(controlTokenFile(home), 'utf8')).trim();
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const missing = await raw([JSON.stringify({ id: 1, op: 'status', args: {} })]);
    expect(missing.answers).toEqual([{ id: 1, ok: false, error: { code: 'unauthorized', message: expect.any(String) } }]);
    expect(missing.closed).toBe(true);

    const wrong = await raw([JSON.stringify({ id: 2, token: token.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')), op: 'status' })]);
    expect(wrong.answers).toMatchObject([{ id: 2, ok: false, error: { code: 'unauthorized' } }]);
    expect(wrong.closed).toBe(true);

    // The same connection with the token works.
    const right = await raw([JSON.stringify({ id: 3, token, op: 'status' })]);
    expect(right.answers).toEqual([{ id: 3, ok: true, result: STATUS }]);
  });

  it('socket is 0600 inside a 0700 dir', async () => {
    // A pre-existing, looser ~/.uncage is tightened.
    await mkdir(join(home, '.uncage'), { mode: 0o755 });
    server = await startControlServer({ home, handlers });
    const path = controlSocketPath(home);
    expect(path).toBe(join(home, '.uncage', 'agent.sock'));
    const sock = await stat(path);
    expect(sock.isSocket()).toBe(true);
    expect(sock.mode & 0o777).toBe(0o600);
    expect((await stat(join(home, '.uncage'))).mode & 0o777).toBe(0o700);
    expect((await stat(controlTokenFile(home))).mode & 0o777).toBe(0o600);
  });

  it('status round-trip', async () => {
    server = await startControlServer({ home, handlers });
    const client = (await controlClient(home))!;
    expect(client).not.toBeNull();
    try {
      expect(await client.call('status')).toEqual(STATUS);
      expect(await client.call('echo', { siteKey: 'a.test' })).toEqual({ siteKey: 'a.test' });
      // Concurrent calls on one connection are matched by id.
      expect(await Promise.all([client.call('echo', { n: 1 }), client.call('echo', { n: 2 })])).toEqual([{ n: 1 }, { n: 2 }]);
      await expect(client.call('fails')).rejects.toMatchObject({ code: 'not_connected', message: 'the site is not connected' });
      await expect(client.call('nope')).rejects.toMatchObject({ code: 'unknown_op' });
      // Inherited object keys are not ops.
      await expect(client.call('constructor')).rejects.toMatchObject({ code: 'unknown_op' });
    } finally {
      client.close();
    }
  });

  it('the token changes at each start, and a stale socket file is replaced', async () => {
    server = await startControlServer({ home, handlers });
    const first = await readFile(controlTokenFile(home), 'utf8');
    // A daemon that crashed leaves its socket file behind; nothing listens on it.
    await server.close();
    server = await startControlServer({ home, handlers });
    expect(await readFile(controlTokenFile(home), 'utf8')).not.toBe(first);
    const client = (await controlClient(home))!;
    expect(await client.call('status')).toEqual(STATUS);
    client.close();
  });

  it('controlClient is null when no daemon runs', async () => {
    expect(await controlClient(home)).toBeNull();
    // A token left by a daemon that is gone, and no socket.
    await mkdir(join(home, '.uncage'), { recursive: true });
    await writeFile(controlTokenFile(home), 'f'.repeat(64));
    expect(await controlClient(home)).toBeNull();
    // A socket file nobody listens on.
    server = await startControlServer({ home, handlers });
    const path = server.path;
    await server.close();
    server = undefined;
    expect(await controlClient(home)).toBeNull();
    expect(path).toBe(controlSocketPath(home));
  });

  it('refuses to replace a path that is not a socket', async () => {
    await mkdir(join(home, '.uncage'), { recursive: true });
    await writeFile(join(home, '.uncage', 'agent.sock'), 'not a socket');
    await expect(startControlServer({ home, handlers })).rejects.toMatchObject({ code: 'control_path_taken' });
  });
});

/**
 * Another process holding the daemon's socket or pipe name first (on Windows: another local user
 * creating the pipe): it answers each line with `answer(line)` (or closes when that is null) and
 * records everything it was sent.
 */
async function squatter(answer: (line: Record<string, unknown>) => string | null): Promise<{ server: Server; received: () => string }> {
  await mkdir(join(home, '.uncage'), { recursive: true, mode: 0o700 });
  let received = '';
  const srv = createServer((s) => {
    s.setEncoding('utf8');
    s.on('error', () => undefined);
    s.on('data', (d: string) => {
      received += d;
      for (const line of d.split('\n').filter(Boolean)) {
        const a = answer(JSON.parse(line) as Record<string, unknown>);
        if (a === null) s.destroy();
        else s.write(`${a}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => srv.listen(controlSocketPath(home), resolve));
  return { server: srv, received: () => received };
}

describe.skipIf(process.platform === 'win32')('control handshake (the client authenticates the server)', () => {
  const TOKEN = 'a'.repeat(64);
  let fake: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (fake ? fake.close(() => resolve()) : resolve()));
    fake = undefined;
  });

  /** Connects to whatever listens and, if a client comes back, makes it send a request. */
  async function tryClient(): Promise<unknown> {
    const r = await controlClient(home).catch((e: unknown) => e);
    if (r && typeof r === 'object' && 'call' in r) {
      const c = r as Awaited<ReturnType<typeof controlClient>> & object;
      await Promise.race([c.call('status').catch(() => undefined), new Promise((res) => setTimeout(res, 200))]);
      c.close();
    }
    return r;
  }

  it('the token is never sent to a server that cannot prove it knows it', async () => {
    await mkdir(join(home, '.uncage'), { recursive: true, mode: 0o700 });
    await writeFile(controlTokenFile(home), `${TOKEN}\n`, { mode: 0o600 });
    for (const proof of ['0'.repeat(64), helloProof('b'.repeat(64), 'c'.repeat(64)), 'zz', 42]) {
      const sq = await squatter((l) => JSON.stringify({ id: l.id ?? 0, ok: true, result: { proof } }));
      fake = sq.server;
      expect(await tryClient()).toMatchObject({ code: 'control_untrusted' });
      expect(sq.received()).not.toContain(TOKEN);
      expect(sq.received()).toContain('"op":"hello"');
      await new Promise<void>((resolve) => sq.server.close(() => resolve()));
      fake = undefined;
    }
    // One that just hangs up: no reply at all, so silent (not a wrong proof).
    const sq = await squatter(() => null);
    fake = sq.server;
    expect(await tryClient()).toMatchObject({ code: 'control_silent' });
    expect(sq.received()).not.toContain(TOKEN);
  });

  it('a listener that accepts and never replies is silent, not untrusted, once the hello wait ends', async () => {
    await mkdir(join(home, '.uncage'), { recursive: true, mode: 0o700 });
    await writeFile(controlTokenFile(home), `${TOKEN}\n`, { mode: 0o600 });
    let received = '';
    fake = createServer((s) => {
      s.setEncoding('utf8');
      s.on('error', () => undefined);
      s.on('data', (d: string) => void (received += d));
    });
    await new Promise<void>((resolve) => fake!.listen(controlSocketPath(home), resolve));
    const started = Date.now();
    await expect(controlClient(home, { helloTimeoutMs: 300 })).rejects.toMatchObject({ code: 'control_silent' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(received).toContain('"op":"hello"');
    expect(received).not.toContain(TOKEN);
  });

  it('a call the daemon never answers fails with control_timeout after its wait', async () => {
    await mkdir(join(home, '.uncage'), { recursive: true, mode: 0o700 });
    await writeFile(controlTokenFile(home), `${TOKEN}\n`, { mode: 0o600 });
    // Proves the handshake, then stalls on every op.
    const sq = await squatter((l) =>
      l.op === 'hello' ? JSON.stringify({ id: 0, ok: true, result: { proof: helloProof(TOKEN, (l.args as { nonce: string }).nonce) } }) : '',
    );
    fake = sq.server;
    const client = (await controlClient(home, { callTimeoutMs: 300 }))!;
    expect(client).not.toBeNull();
    await expect(client.call('revoke', { siteKey: 'x' })).rejects.toMatchObject({ code: 'control_timeout', message: expect.stringContaining('revoke') });
    await expect(client.call('status')).rejects.toMatchObject({ code: 'daemon_gone' });
    client.close();
  });

  it('every op has a bounded default wait; revoke and accept outlast stopping runs', () => {
    expect(controlOpTimeoutMs('status')).toBe(CONTROL_CALL_TIMEOUT_MS);
    for (const op of ['revoke', 'accept']) {
      expect(controlOpTimeoutMs(op)).toBe(CONTROL_CHANGE_TIMEOUT_MS);
      expect(controlOpTimeoutMs(op)).toBeGreaterThan(STOP_WAIT_MS + HUB_CALL_TIMEOUT_MS);
    }
    expect(controlOpTimeoutMs('toString')).toBe(CONTROL_CALL_TIMEOUT_MS);
  });

  it('the real server answers hello with the HMAC of the nonce, without a token', async () => {
    server = await startControlServer({ home, handlers });
    const token = (await readFile(controlTokenFile(home), 'utf8')).trim();
    const nonce = 'd'.repeat(64);
    const { answers } = await raw([JSON.stringify({ id: 0, op: 'hello', args: { nonce } }), JSON.stringify({ id: 1, op: 'hello', args: { nonce: 'short' } })]);
    expect(answers).toEqual([
      { id: 0, ok: true, result: { proof: helloProof(token, nonce) } },
      { id: 1, ok: false, error: { code: 'bad_request', message: expect.any(String) } },
    ]);
  });
});

describe('controlSocketPath', () => {
  it('is a named pipe on Windows, one per home', () => {
    const a = controlSocketPath('C:\\Users\\a', 'win32');
    expect(a).toMatch(/^\\\\\.\\pipe\\uncage-agent-[0-9a-f]{16}$/);
    expect(controlSocketPath('C:\\Users\\b', 'win32')).not.toBe(a);
    expect(controlSocketPath('/home/a', 'linux')).toBe(join('/home/a', '.uncage', 'agent.sock'));
  });
});
