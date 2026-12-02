import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { planSandbox, type SandboxPlan } from './plan.js';
import { SEATBELT_MACH_SERVICES, sbplString, seatbeltProfile, seatbeltWrap } from './seatbelt.js';

const plan = (over: Partial<SandboxPlan> = {}): SandboxPlan => ({
  home: '/Users/u',
  readWrite: ['/Users/u/Uncage/a.test', '/Users/u/.uncage/sites/a.test/runs/r1', '/Users/u/.uncage/runtime-state/a.test/claude'],
  readOnly: ['/usr', '/bin', '/System', '/Users/u/.local/share/claude'],
  denyUnder: ['/Users/u/.uncage', '/Users/u/Uncage', '/Users/u/.ssh'],
  proxyPort: 40000,
  proxySocket: null,
  allowLoopbackPorts: [],
  ...over,
});

/** The profile's non-comment lines. */
const rules = (profile: string) =>
  profile
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(';'));

describe('seatbeltProfile', () => {
  it('profile is deny-default and allows only the proxy port', () => {
    const p = seatbeltProfile(plan({ allowLoopbackPorts: [41000] }));
    const r = rules(p);
    expect(r[0]).toBe('(version 1)');
    expect(r[1]).toBe('(deny default)');
    const net = r.filter((l) => l.includes('network'));
    expect(net).toEqual(['(allow network-outbound (remote ip "localhost:40000") (remote ip "localhost:41000"))']);
    expect(p).not.toMatch(/network-inbound|network\*|\(allow default\)|\(allow mach-lookup\)/);
    // Mach services: a pinned allowlist, and the escape hatches denied explicitly (X39).
    expect(p).toContain(`(allow mach-lookup ${SEATBELT_MACH_SERVICES.map((s) => `(global-name "${s}")`).join(' ')})`);
    expect(p).toMatch(/\(deny mach-lookup [^\n]*com\.apple\.coreservices\.launchservicesd[^\n]*com\.apple\.coreservices\.appleevents/);
    // No proxy at all: no outbound network.
    expect(seatbeltProfile(plan({ proxyPort: null }))).not.toContain('network-outbound');
  });

  it('own dirs under a denied tree are allowed after the deny (last match wins, X35)', () => {
    const r = rules(seatbeltProfile(plan({ readOnly: ['/usr', '/Users/u/Uncage/a.test'], readWrite: ['/Users/u/.uncage/sites/a.test/runs/r1'] })));
    const deny = r.findIndex((l) => l.startsWith('(deny file-read* file-write*'));
    const allowRw = r.findIndex((l) => l.startsWith('(allow file-read* file-write*') && l.includes('/runs/r1'));
    const reRead = r.findIndex((l) => l.startsWith('(allow file-read*') && !l.includes('file-write') && l.includes('/Uncage/a.test'));
    expect(deny).toBeGreaterThan(-1);
    expect(allowRw).toBeGreaterThan(deny);
    expect(reRead).toBeGreaterThan(deny);
    // A read-only dir outside every denied tree is allowed before the deny, once.
    expect(r.findIndex((l) => l.startsWith('(allow file-read*') && l.includes('"/usr"'))).toBeLessThan(deny);
  });

  it('the read-write roots themselves cannot be removed, renamed or recreated (review A1)', () => {
    const r = rules(seatbeltProfile(plan()));
    const allowRw = r.findIndex((l) => l.startsWith('(allow file-read* file-write*') && l.includes('/runs/r1'));
    const pin = r.findIndex((l) => l.startsWith('(deny file-write-unlink file-write-create'));
    expect(pin).toBeGreaterThan(allowRw);
    expect(r[pin]).toBe(
      '(deny file-write-unlink file-write-create (literal "/Users/u/Uncage/a.test") (literal "/Users/u/.uncage/sites/a.test/runs/r1") (literal "/Users/u/.uncage/runtime-state/a.test/claude"))',
    );
  });

  it('devices: a few literals, never /dev wholesale or another terminal', () => {
    const p = rules(seatbeltProfile(plan())).join('\n');
    expect(p).not.toMatch(/subpath "\/dev"\)|regex #"\^\/dev\/tty"|ttys|pty/);
    for (const dev of ['/dev/null', '/dev/zero', '/dev/tty', '/dev/random', '/dev/urandom']) expect(p).toContain(`(literal "${dev}")`);
  });

  it('paths with quotes and backslashes are escaped', () => {
    expect(sbplString('/a/"b"\\c')).toBe('"/a/\\"b\\"\\\\c"');
    const p = seatbeltProfile(plan({ readOnly: ['/x/q"uote', '/x/back\\slash'] }));
    expect(p).toContain('(subpath "/x/q\\"uote")');
    expect(p).toContain('(subpath "/x/back\\\\slash")');
    // A path that cannot be a string literal is refused, never emitted.
    expect(() => seatbeltProfile(plan({ readOnly: ['/x/new\nline'] }))).toThrow(/control character/);
    expect(() => seatbeltProfile(plan({ readOnly: ['relative'] }))).toThrow(/absolute/);
  });

  it('profile snapshot', () => {
    expect(seatbeltProfile(plan({ readOnly: ['/usr', '/Users/u/Uncage/a.test'], allowLoopbackPorts: [41000] }))).toMatchInlineSnapshot(`
      "(version 1)
      (deny default)
      ; Processes: run and fork anything readable; signal only processes of this sandbox.
      (allow process-exec process-fork)
      (allow signal (target same-sandbox))
      (allow sysctl-read)
      ; Mach services: a pinned allowlist (SEATBELT_MACH_SERVICES); the escape hatches are denied explicitly.
      (allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership"))
      (deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents") (global-name "com.apple.SecurityServer") (global-name-regex #"^com\\.apple\\.securityd"))
      ; Metadata everywhere (path traversal); the root directory's listing.
      (allow file-read-metadata)
      (allow file-read-data (literal "/"))
      ; Read-only: system, toolchain, runtime install and credential paths.
      (allow file-read* (subpath "/usr"))
      ; Denied trees (also inside the allowances above; the last matching rule wins).
      (deny file-read* file-write* (subpath "/Users/u/.uncage") (subpath "/Users/u/Uncage") (subpath "/Users/u/.ssh"))
      ; Read-only paths inside a denied tree (the workspace of a read-only run).
      (allow file-read* (subpath "/Users/u/Uncage/a.test"))
      ; Read-write: the workspace, the run's scratch dir and the runtime's state.
      (allow file-read* file-write* (subpath "/Users/u/Uncage/a.test") (subpath "/Users/u/.uncage/sites/a.test/runs/r1") (subpath "/Users/u/.uncage/runtime-state/a.test/claude"))
      ; Their roots stay put: a run may not remove, rename or recreate them (a root swapped for a
      ; link would widen the next run's profile, review A1). Their contents stay writable.
      (deny file-write-unlink file-write-create (literal "/Users/u/Uncage/a.test") (literal "/Users/u/.uncage/sites/a.test/runs/r1") (literal "/Users/u/.uncage/runtime-state/a.test/claude"))
      ; Devices: these only. \`/dev/tty\` is the run's own controlling terminal (runs start on pipes and
      ; have none); another terminal's tty (\`/dev/ttys*\`, \`/dev/pty*\`) is never openable.
      (allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (subpath "/dev/fd"))
      (allow file-read* (literal "/dev/random") (literal "/dev/urandom"))
      ; Network: only the egress proxy and the run's loopback servers.
      (allow network-outbound (remote ip "localhost:40000") (remote ip "localhost:41000"))
      "
    `);
  });
});

describe('seatbeltWrap', () => {
  it('runs the command through sandbox-exec with the profile', () => {
    expect(seatbeltWrap('/p/profile.sb')({ file: '/bin/echo', args: ['ok', '-f'] })).toEqual({
      file: '/usr/bin/sandbox-exec',
      args: ['-f', '/p/profile.sb', '/bin/echo', 'ok', '-f'],
    });
  });
});

const sandboxTests = process.env.UNCAGE_SANDBOX_TESTS === '1' && process.platform === 'darwin';

describe.skipIf(!sandboxTests)('seatbelt.sandbox (real sandbox-exec)', () => {
  it('seatbelt profile runs echo', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'uncage-sb-')));
    try {
      const file = join(dir, 'profile.sb');
      await writeFile(file, seatbeltProfile(plan({ home: dir, readOnly: ['/usr', '/bin', '/System', '/private/etc', '/dev'], readWrite: [dir], denyUnder: [], proxyPort: null })));
      const spec = seatbeltWrap(file)({ file: '/bin/echo', args: ['ok'] });
      const { stdout } = await promisify(execFile)(spec.file, spec.args);
      expect(stdout).toBe('ok\n');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('another terminal and Homebrew service data are out of reach; /dev/null works', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'uncage-sbh-')));
    try {
      const ws = join(home, 'Uncage', 'a.test');
      const scratch = join(home, '.uncage', 'sites', 'a.test', 'runs', 'r1');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(ws, { recursive: true });
      await mkdir(scratch, { recursive: true });
      const p = planSandbox({
        home,
        siteKey: 'a.test',
        workspace: ws,
        scratchDir: scratch,
        stateDir: null,
        meta: { id: 'x', displayName: 'X', stateEnv: null, credentialEnv: [], requiredEnv: [], modelHosts: [] },
        isolation: 'isolated',
        permission: 'write',
        executableDirs: [],
        pathDirs: ['/usr/bin', '/bin'],
        platform: 'darwin',
        proxyPort: null,
      });
      const file = `${scratch}.sb`;
      await writeFile(file, seatbeltProfile(p));
      const sh = async (script: string) => {
        const spec = seatbeltWrap(file)({ file: '/bin/sh', args: ['-c', script] });
        return promisify(execFile)(spec.file, spec.args, { cwd: ws }).then(
          (r) => ({ ok: true, out: r.stdout }),
          () => ({ ok: false, out: '' }),
        );
      };
      expect(await sh('echo x > /dev/null && head -c 4 /dev/urandom | wc -c')).toEqual({ ok: true, out: expect.stringMatching(/4/) });
      const ttys = (await readdir('/dev')).filter((n) => /^ttys\d+$/.test(n));
      expect(ttys.length).toBeGreaterThan(0);
      for (const t of ttys.slice(0, 3)) {
        expect(await sh(`exec 3</dev/${t}`)).toMatchObject({ ok: false });
        expect(await sh(`exec 3>/dev/${t}`)).toMatchObject({ ok: false });
      }
      for (const v of ['/opt/homebrew/var', '/usr/local/var']) {
        if (existsSync(v)) expect(await sh(`ls ${v}`)).toMatchObject({ ok: false });
      }
      // The toolchain around it stays readable.
      if (existsSync('/opt/homebrew/etc')) expect(await sh('ls /opt/homebrew/etc')).toMatchObject({ ok: true });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
