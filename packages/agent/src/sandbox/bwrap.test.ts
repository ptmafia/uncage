import { describe, expect, it } from 'vitest';
import { BWRAP_STOP_SCRIPT, bwrapArgs, bwrapWrap, type BwrapOptions } from './bwrap.js';
import type { SandboxPlan } from './plan.js';

const HOME = '/home/u';
const plan = (over: Partial<SandboxPlan> = {}): SandboxPlan => ({
  home: HOME,
  readWrite: [`${HOME}/Uncage/a.test`, `${HOME}/.uncage/sites/a.test/runs/r1`, `${HOME}/.uncage/runtime-state/a.test/claude`],
  readOnly: ['/usr', '/etc', '/proc', '/sys', `${HOME}/.local/share/claude`, '/opt/node'],
  denyUnder: [`${HOME}/.uncage`, `${HOME}/Uncage`, `${HOME}/.ssh`, `${HOME}/Documents`],
  proxyPort: null,
  proxySocket: '/tmp/uncage-x/p',
  allowLoopbackPorts: [],
  ...over,
});

const opts = (over: Partial<BwrapOptions> = {}): BwrapOptions => ({
  bwrap: '/usr/bin/bwrap',
  bridgeMain: '/opt/uncage/dist/sandbox/bridge-main.js',
  node: '/opt/node/bin/node',
  innerPort: 3128,
  cwd: `${HOME}/Uncage/a.test`,
  ...over,
});

/** The mount operations of an argument list, as [flag, ...operands] in order. */
function mounts(args: string[]): string[][] {
  const two = new Set(['--ro-bind', '--bind', '--symlink']);
  const one = new Set(['--tmpfs', '--dev', '--proc']);
  const out: string[][] = [];
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const a = args[i]!;
    if (two.has(a)) out.push([a, args[++i]!, args[++i]!]);
    else if (one.has(a)) out.push([a, args[++i]!]);
  }
  return out;
}

const inside = (parent: string, p: string) => p === parent || p.startsWith(`${parent}/`);

describe('bwrapArgs', () => {
  it('args default-deny home and bind only the plan', () => {
    const p = plan();
    const args = bwrapArgs(p, opts());
    const m = mounts(args);
    // The home is an empty tmpfs, laid down before anything inside it is bound.
    const homeAt = m.findIndex((x) => x[0] === '--tmpfs' && x[1] === HOME);
    expect(homeAt).toBeGreaterThan(-1);
    m.forEach((x, i) => {
      if (x[0] !== '--tmpfs' && inside(HOME, x[2] ?? x[1]!) && x[1] !== HOME) expect(i).toBeGreaterThan(homeAt);
    });
    // Read-write: exactly the plan's; read-only: the plan's (procfs is fresh) plus the bridge and sockets.
    expect(m.filter((x) => x[0] === '--bind').map((x) => x[1]).sort()).toEqual([...p.readWrite].sort());
    expect(m.filter((x) => x[0] === '--bind').every((x) => x[1] === x[2])).toBe(true);
    expect(m.filter((x) => x[0] === '--ro-bind').map((x) => x[1]).sort()).toEqual(
      ['/usr', '/etc', '/sys', `${HOME}/.local/share/claude`, '/opt/node', '/opt/uncage/dist/sandbox/bridge-main.js', '/tmp/uncage-x/p'].sort(),
    );
    // Nothing denied is mounted, except the run's own dirs inside it.
    for (const x of m) {
      const src = x[0] === '--bind' || x[0] === '--ro-bind' ? x[1]! : null;
      if (src && p.denyUnder.some((d) => inside(d, src))) expect(p.readWrite).toContain(src);
    }
    expect(m.some((x) => x[1] === '/' || (x[0] !== '--tmpfs' && inside(x[1]!, HOME)))).toBe(false);
    // Fresh /dev (no host device), fresh /proc for the new pid namespace, private /tmp.
    expect(m).toEqual(expect.arrayContaining([['--dev', '/dev'], ['--proc', '/proc'], ['--tmpfs', '/tmp']]));
    // Parents before children: /tmp before the socket bound inside it.
    expect(m.findIndex((x) => x[1] === '/tmp')).toBeLessThan(m.findIndex((x) => x[1] === '/tmp/uncage-x/p'));
    expect(args.slice(args.indexOf('--chdir'), args.indexOf('--chdir') + 2)).toEqual(['--chdir', `${HOME}/Uncage/a.test`]);
    // No environment is set here: spawnRun passes the run's env through bwrap.
    expect(args).not.toContain('--setenv');
    expect(args).not.toContain('--clearenv');
  });

  it('merged-usr links are recreated, and a missing loopback socket or an odd path is refused', () => {
    const args = bwrapArgs(plan(), opts({ links: [{ path: '/bin', target: 'usr/bin' }] }));
    expect(mounts(args)).toContainEqual(['--symlink', 'usr/bin', '/bin']);
    expect(() => bwrapArgs(plan({ allowLoopbackPorts: [4000] }), opts())).toThrow(/4000/);
    expect(() => bwrapArgs(plan({ readOnly: ['relative/dir'] }), opts())).toThrow(/absolute/);
  });

  it('args unshare net and pass the proxy socket', () => {
    const args = bwrapArgs(plan({ allowLoopbackPorts: [4000] }), opts({ loopbackSockets: [{ port: 4000, socket: '/tmp/uncage-x/l4000' }] }));
    const head = args.slice(0, args.indexOf('--chdir'));
    expect(head).toEqual(expect.arrayContaining(['--die-with-parent', '--unshare-all', '--cap-drop', 'ALL']));
    expect(args.join(' ')).not.toMatch(/--share-net|--new-session/);
    expect(mounts(args)).toEqual(expect.arrayContaining([['--ro-bind', '/tmp/uncage-x/p', '/tmp/uncage-x/p'], ['--ro-bind', '/tmp/uncage-x/l4000', '/tmp/uncage-x/l4000']]));
    // The command is the bridge (proxy socket → 127.0.0.1:3128, MCP socket → its own port), ending in `--`.
    expect(args.slice(args.indexOf('--chdir') + 2)).toEqual([
      '--',
      '/opt/node/bin/node',
      '/opt/uncage/dist/sandbox/bridge-main.js',
      '/tmp/uncage-x/p',
      '3128',
      '4000=/tmp/uncage-x/l4000',
      '--',
    ]);
    // The inner proxy port may not collide with a forwarded one.
    expect(() => bwrapArgs(plan({ allowLoopbackPorts: [3128] }), opts({ loopbackSockets: [{ port: 3128, socket: '/s' }] }))).toThrow(/3128/);
    // No proxy at all: no bridge, no network.
    const offline = bwrapArgs(plan({ proxySocket: null }), opts());
    expect(offline.slice(offline.indexOf('--chdir') + 2)).toEqual(['--']);
  });

  it('wrap runs bwrap with SIGTERM ignored outside so the bridge stops the run gracefully', () => {
    const spec = bwrapWrap(plan(), opts())({ file: '/opt/node/bin/claude', args: ['-p', 'hi'] });
    expect(spec.file).toBe('/bin/sh');
    expect(spec.args.slice(0, 4)).toEqual(['-c', BWRAP_STOP_SCRIPT, 'uncage-bwrap', '/usr/bin/bwrap']);
    expect(BWRAP_STOP_SCRIPT).toBe('trap "" TERM INT HUP; exec "$@"');
    expect(spec.args.slice(4, -3)).toEqual(bwrapArgs(plan(), opts()));
    expect(spec.args.slice(-3)).toEqual(['/opt/node/bin/claude', '-p', 'hi']);
  });
});
