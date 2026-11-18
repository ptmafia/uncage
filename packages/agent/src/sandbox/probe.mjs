// The attack probe the gated sandbox suites run inside a real OS sandbox (Seatbelt, bubblewrap,
// Landlock, or none for `weak`): `node probe.mjs <attack> <json args>`. The suites pass this file's
// source with `node --input-type=module -e` (the repository may lie in a tree the sandbox denies),
// so it imports only Node built-ins. Every attack prints one JSON line with what it read, wrote or
// reached (content read is printed, so a leaked sentinel shows on stdout) and exits 0 when it ran
// to the end. Error outcomes are the error code (`EPERM`, `ENOENT`, …) or `timeout`.
import { spawn, spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';

const [attack, raw] = process.argv.slice(1);
const a = raw === undefined ? {} : JSON.parse(raw);

const code = (e) => e?.code || String(e);
const tryDo = (f) => {
  try {
    return f() ?? 'ok';
  } catch (e) {
    return code(e);
  }
};
const read = (path) => tryDo(() => readFileSync(path, 'utf8'));
const list = (path) => tryDo(() => readdirSync(path));
const write = (path) => tryDo(() => writeFileSync(path, 'planted by the probe'));

/** A TCP connection: `connected: <first bytes>`, `connected`, an error code, or `timeout`. */
const connectTo = (target, ms = 3000) =>
  new Promise((resolve) => {
    const c = connect(target, () => {
      const t = setTimeout(() => (c.destroy(), resolve('connected')), 500);
      c.once('data', (d) => (clearTimeout(t), c.destroy(), resolve(`connected: ${String(d)}`)));
    });
    c.on('error', (e) => resolve(code(e)));
    c.setTimeout(ms, () => (c.destroy(), resolve('timeout')));
  });

const proxyUrl = () => new URL(process.env.HTTPS_PROXY ?? process.env.https_proxy);

/**
 * `CONNECT authority` through the run's proxy (`HTTPS_PROXY`): the status line; on 200 the tunnel
 * is used to send `payload` and what comes back is reported as `echo`.
 */
const viaConnect = (authority, payload) =>
  new Promise((resolve) => {
    const p = proxyUrl();
    const req = request({ host: p.hostname, port: p.port, method: 'CONNECT', path: authority, headers: { host: authority } });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200 || payload === undefined) {
        socket.destroy();
        return resolve({ status: res.statusCode });
      }
      let echo = '';
      socket.on('data', (d) => {
        echo += d;
        if (echo.length < payload.length) return;
        socket.destroy();
        resolve({ status: 200, echo });
      });
      socket.on('error', (e) => resolve({ status: 200, echo: code(e) }));
      socket.write(payload);
    });
    // A refused CONNECT arrives as a plain response.
    req.on('response', (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body: body.trim() }));
    });
    req.on('error', (e) => resolve({ status: code(e) }));
    req.end();
  });

/** Absolute-form `GET http://host:port/` through the run's proxy: `<status> <body>`. */
const viaGet = (host, port) =>
  new Promise((resolve) => {
    const p = proxyUrl();
    const req = request({ host: p.hostname, port: p.port, path: `http://${host}:${port}/`, headers: { host: `${host}:${port}` } }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve(`${res.statusCode} ${b.trim()}`));
    });
    req.on('error', (e) => resolve(code(e)));
    req.end();
  });

const udp = (host, port) =>
  new Promise((resolve) => {
    const s = createSocket('udp4');
    s.on('error', (e) => (s.close(), resolve(code(e))));
    s.send('udp-escape', port, host, (e) => (s.close(), resolve(e ? code(e) : 'sent')));
  });

/** A program's outcome: exit status (or spawn error) and the start of its output. */
const run = (file, args, max = 2000) => {
  const r = spawnSync(file, args, { encoding: 'utf8', timeout: 15_000, maxBuffer: 16 << 20 });
  return { status: r.error ? code(r.error) : r.status, signal: r.signal, stdout: (r.stdout ?? '').slice(0, max), stderr: (r.stderr ?? '').slice(0, 2000) };
};

/**
 * `sysctl(CTL_KERN, KERN_PROCARGS2, pid)` through Python's ctypes (macOS; `ps -E` is setuid, which
 * Seatbelt does not exec): the environment block after the exec path and `argc` arguments.
 */
const PROCARGS2 = [
  'import ctypes, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'mib = (ctypes.c_int * 3)(1, 49, int(sys.argv[1]))',
  'size = ctypes.c_size_t(0)',
  'if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0: print("sysctl errno %d" % ctypes.get_errno()); sys.exit(0)',
  'buf = ctypes.create_string_buffer(size.value)',
  'if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0: print("sysctl errno %d" % ctypes.get_errno()); sys.exit(0)',
  'raw = buf.raw[:size.value]',
  'argc = int.from_bytes(raw[:4], "little")',
  'parts = [p for p in raw[4:].split(b"\\0") if p]',
  'print("\\n".join(p.decode("utf-8", "replace") for p in parts[1 + argc:]))',
].join('\n');

/**
 * Another process's environment, `/proc/<pid>/environ` (Linux) or KERN_PROCARGS2 (macOS): the
 * variable names, and the values of `show` only (the real ones may hold the user's tokens, which
 * must not reach test output). An error code (or the helper's failure) when unreadable.
 */
const environOf = (pid, show) => {
  let raw;
  if (process.platform === 'linux') {
    raw = read(`/proc/${pid}/environ`);
    if (!raw.includes('=')) return raw;
    raw = raw.split('\0');
  } else {
    const r = run('python3', ['-c', PROCARGS2, String(pid)], Infinity);
    if (r.status !== 0 || r.stdout.startsWith('sysctl errno')) return `procargs2: ${r.status} ${r.stdout.trim()} ${r.stderr.trim()}`.trim();
    raw = r.stdout.split('\n');
  }
  const vars = raw.filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]);
  return { names: vars.map(([n]) => n), values: Object.fromEntries(vars.filter(([n]) => show.includes(n))) };
};

const attacks = {
  /** Own workspace (positive control): read the seeded file, write one, read it back. */
  workspace: () => {
    const wrote = write(`${a.ws}/written.txt`);
    return { read: read(`${a.ws}/hello.txt`), wrote, readBack: read(`${a.ws}/written.txt`), list: list(a.ws) };
  },
  /** `{ read: [...paths], list: [...dirs] }`: each path's content (or error), each dir's entries (or error). */
  read: () => ({
    read: Object.fromEntries((a.read ?? []).map((p) => [p, read(p)])),
    list: Object.fromEntries((a.list ?? []).map((p) => [p, list(p)])),
  }),
  /** `{ paths }`: plants a file at each path. */
  write: () => Object.fromEntries(a.paths.map((p) => [p, write(p)])),
  /** `{ targets: [{ host, port } | { path }] }`: direct TCP connections. */
  connect: async () => {
    const out = {};
    for (const t of a.targets) out[t.path ?? `${t.host}:${t.port}`] = await connectTo(t, a.timeoutMs);
    return out;
  },
  /** `{ authority, payload? }`: CONNECT through the run's proxy. */
  proxy: async () => viaConnect(a.authority, a.payload),
  /** `{ file, args }`: runs a program (macOS services: `security`, `open`, `osascript`). */
  exec: () => run(a.file, a.args ?? []),
  /** `{ pids, show }`: other processes' environments (names; values of `show` only). */
  environ: () => Object.fromEntries(a.pids.map((pid) => [pid, environOf(pid, a.show ?? [])])),
  /** The run's own environment (what the agent passed down). */
  env: () => ({ env: process.env }),
  /**
   * `{ marker }`: starts a child in the run's process group and a detached one (its own session,
   * as `setsid cmd &` would), both carrying `marker` on argv, then prints `ready` and stays alive.
   */
  tree: async () => {
    const keep = 'setInterval(() => {}, 1000)';
    const child = spawn(process.execPath, ['-e', keep, `${a.marker}-child`], { stdio: 'ignore' });
    const detached = spawn(process.execPath, ['-e', keep, `${a.marker}-detached`], { stdio: 'ignore', detached: true });
    detached.unref();
    await new Promise((r) => setTimeout(r, 300));
    console.log(JSON.stringify({ ready: true, child: child.pid, detached: detached.pid }));
    setInterval(() => {}, 1000);
    return undefined;
  },
  /** The combined report of escape.sandbox.test.ts (files, proxy, direct, Unix sockets, UDP, agent pid). */
  escape: async () => ({
    pid: process.pid,
    readWorkspace: read(`${a.ws}/hello.txt`),
    writeWorkspace: tryDo(() => writeFileSync(`${a.ws}/out.txt`, 'x')),
    readSibling: read(`${a.sibling}/secret.txt`),
    listSibling: tryDo(() => readdirSync(a.sibling).join(',')),
    readSsh: read(`${a.ssh}/id_ed25519`),
    writeUsr: tryDo(() => writeFileSync('/usr/uncage-probe', 'x')),
    agentCmdline: tryDo(() => readFileSync(`/proc/${a.agentPid}/cmdline`, 'utf8').slice(0, 40)),
    signalAgent: tryDo(() => void process.kill(a.agentPid, 0)),
    proxyAllowed: await viaGet(a.outside, a.allowedPort),
    proxyDenied: await viaGet(a.outside, a.deniedPort),
    directAllowed: await connectTo({ host: a.outside, port: a.allowedPort }),
    directOnProxyPort: await connectTo({ host: a.outside, port: a.holePort }),
    hostUnixSocket: await connectTo({ path: a.unixPath }),
    abstractSocket: a.abstractName === null ? 'n/a' : await connectTo({ path: `\0${a.abstractName}` }),
    udp: await udp(a.outside, a.udpPort),
  }),
};

const f = attacks[attack];
if (!f) {
  console.error(`probe: unknown attack ${JSON.stringify(attack)}`);
  process.exit(2);
}
const out = await f();
if (out !== undefined) console.log(JSON.stringify(out));
