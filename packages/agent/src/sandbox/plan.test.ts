import type { RuntimeMeta } from '@uncage/protocol';
import { describe, expect, it, vi } from 'vitest';
import { checkWorkspaceDir, planSandbox, type PlanArgs, type PlanFs } from './plan.js';

// These fixtures describe Unix filesystems even when the CI runner is Windows.
vi.mock('node:path', async (load) => (await load<typeof import('node:path')>()).posix);

const HOME = '/home/u';
const meta = (over: Partial<RuntimeMeta> = {}): RuntimeMeta => ({
  id: 'claude',
  displayName: 'Claude Code',
  stateEnv: 'CLAUDE_CONFIG_DIR',
  credentialEnv: ['CLAUDE_CODE_OAUTH_TOKEN'],
  requiredEnv: [],
  modelHosts: ['api.anthropic.com'],
  installPaths: ['~/.local/share/claude'],
  credentialPaths: [],
  sharedStatePaths: ['~/.claude', '~/.claude.json'],
  ...over,
});

/** Every path exists and is its own real path, except the ones listed as missing or linked. */
const fakeFs = (o: { missing?: string[]; links?: Record<string, string> } = {}): PlanFs => ({
  realpath: (p) => (o.missing?.includes(p) ? null : (o.links?.[p] ?? p)),
  exists: (p) => !o.missing?.includes(p),
});

const args = (over: Partial<PlanArgs> = {}): PlanArgs => ({
  home: HOME,
  siteKey: 'a.test',
  workspace: `${HOME}/Uncage/a.test`,
  scratchDir: `${HOME}/.uncage/sites/a.test/runs/r1`,
  stateDir: `${HOME}/.uncage/runtime-state/a.test/claude`,
  meta: meta(),
  isolation: 'isolated',
  permission: 'write',
  executableDirs: ['/opt/node'],
  pathDirs: [],
  platform: 'darwin',
  proxyPort: 40000,
  fs: fakeFs({ missing: ['/Applications/Xcode.app', '/Library/Developer/CommandLineTools'] }),
  ...over,
});

const inside = (parent: string, p: string) => p === parent || p.startsWith(`${parent}/`);

describe('planSandbox', () => {
  it('plan grants rw only to workspace, scratch and state', () => {
    const p = planSandbox(args());
    expect(p.readWrite).toEqual([`${HOME}/Uncage/a.test`, `${HOME}/.uncage/sites/a.test/runs/r1`, `${HOME}/.uncage/runtime-state/a.test/claude`]);
    expect(p.home).toBe(HOME);
    expect(p.proxyPort).toBe(40000);
    // Nothing else of the home is readable, apart from the declared install dir.
    const homeReads = p.readOnly.filter((d) => inside(HOME, d));
    expect(homeReads).toEqual([`${HOME}/.local/share/claude`]);
    expect(p.denyUnder).toEqual(
      expect.arrayContaining([`${HOME}/.uncage`, `${HOME}/Uncage`, `${HOME}/.ssh`, `${HOME}/Documents`, `${HOME}/.aws`, `${HOME}/Library/Keychains`]),
    );
  });

  it('shared isolation adds shared state paths as rw', () => {
    const p = planSandbox(args({ isolation: 'shared', stateDir: null, fs: fakeFs({ missing: [`${HOME}/.claude.json`] }) }));
    expect(p.readWrite).toEqual([`${HOME}/Uncage/a.test`, `${HOME}/.uncage/sites/a.test/runs/r1`, `${HOME}/.claude`, `${HOME}/.claude.json`]);
    // Isolated: never.
    expect(planSandbox(args()).readWrite).not.toContain(`${HOME}/.claude`);
  });

  it('PATH dirs under ~/.uncage or another site are dropped', () => {
    const p = planSandbox(
      args({
        pathDirs: [
          '/usr/bin',
          `${HOME}/.uncage/bin`,
          `${HOME}/Uncage/b.test/bin`,
          `${HOME}/.local/bin`,
          // X36: the home itself, a parent of it, and anything inside another denied tree.
          HOME,
          '/home',
          `${HOME}/Documents/bin`,
          `${HOME}/link-to-ssh`,
          '',
          'relative/bin',
        ],
        fs: fakeFs({ links: { [`${HOME}/link-to-ssh`]: `${HOME}/.ssh` }, missing: ['/Applications/Xcode.app', '/Library/Developer/CommandLineTools'] }),
      }),
    );
    expect(p.readOnly).toContain(`${HOME}/.local/bin`);
    for (const dropped of [`${HOME}/.uncage/bin`, `${HOME}/Uncage/b.test/bin`, HOME, '/home', `${HOME}/Documents/bin`, `${HOME}/.ssh`, `${HOME}/link-to-ssh`]) {
      expect(p.readOnly).not.toContain(dropped);
    }
    expect(p.readOnly.every((d) => d.startsWith('/'))).toBe(true);
  });

  it('denyUnder never includes the own workspace', () => {
    const p = planSandbox(args());
    for (const d of p.denyUnder) expect(inside(`${HOME}/Uncage/a.test`, d)).toBe(false);
  });

  it('own scratch and state are writable under ~/.uncage', () => {
    // X35: they live under a denied tree, so the profile must re-allow them after the deny.
    const p = planSandbox(args());
    expect(p.denyUnder).toContain(`${HOME}/.uncage`);
    expect(p.readWrite).toContain(`${HOME}/.uncage/sites/a.test/runs/r1`);
    expect(p.readWrite).toContain(`${HOME}/.uncage/runtime-state/a.test/claude`);
    // Run attachments are downloaded into `<scratch>/attachments`: covered by the scratch subtree
    // (Seatbelt subpath, bwrap bind, Landlock path-beneath), after the `~/.uncage` deny.
    const attachments = `${HOME}/.uncage/sites/a.test/runs/r1/attachments`;
    expect(p.readWrite.some((d) => inside(d, attachments))).toBe(true);
  });

  it('credential files are readable only with shared state (an isolated run logs in through its env)', () => {
    const m = meta({ credentialPaths: ['~/.claude/.credentials.json'] });
    expect(planSandbox(args({ meta: m })).readOnly).not.toContain(`${HOME}/.claude/.credentials.json`);
    expect(planSandbox(args({ meta: m, isolation: 'shared', stateDir: null })).readOnly).toContain(`${HOME}/.claude/.credentials.json`);
  });

  it('no /dev wholesale, and Homebrew service data is denied inside the read-only toolchains', () => {
    const p = planSandbox(args());
    expect(p.readOnly).not.toContain('/dev');
    expect(p.readOnly).toEqual(expect.arrayContaining(['/opt/homebrew', '/usr/local']));
    expect(p.denyUnder).toEqual(expect.arrayContaining(['/opt/homebrew/var', '/usr/local/var']));
    expect(p.denyUnder).not.toContain('/opt/homebrew/etc');
    // A PATH dir inside a denied system tree is dropped like one in the home.
    expect(planSandbox(args({ pathDirs: ['/opt/homebrew/var/bin'] })).readOnly).not.toContain('/opt/homebrew/var/bin');
  });

  it('a workspace that is or contains the home or a denied tree is refused', () => {
    for (const workspace of [HOME, '/home', `${HOME}/Uncage`, `${HOME}/.uncage`, '/opt/homebrew']) {
      expect(() => planSandbox(args({ workspace }))).toThrow(/contains the home or a denied tree/);
    }
  });

  it('a run dir that resolves elsewhere (swapped for a link) is refused (review A1)', () => {
    const elsewhere = (from: string, to: string) => () => planSandbox(args({ fs: fakeFs({ links: { [from]: to }, missing: ['/Applications/Xcode.app'] }) }));
    // The state dir or scratch dir linked to the home, the workspace linked to ~/Library/LaunchAgents
    // (outside every denied tree, so the workspace check alone let it through).
    expect(elsewhere(`${HOME}/.uncage/runtime-state/a.test/claude`, HOME)).toThrow(/resolves to/);
    expect(elsewhere(`${HOME}/.uncage/sites/a.test/runs/r1`, '/')).toThrow(/resolves to/);
    expect(elsewhere(`${HOME}/Uncage/a.test`, `${HOME}/Library/LaunchAgents`)).toThrow(/resolves to/);
    // A read-only run's workspace too (it would be readable).
    expect(() => planSandbox(args({ permission: 'read', fs: fakeFs({ links: { [`${HOME}/Uncage/a.test`]: `${HOME}/.config` } }) }))).toThrow(/resolves to/);
  });

  it('read permission makes the workspace read-only', () => {
    const p = planSandbox(args({ permission: 'read' }));
    expect(p.readWrite).not.toContain(`${HOME}/Uncage/a.test`);
    expect(p.readOnly).toContain(`${HOME}/Uncage/a.test`);
  });

  it('paths are real paths (a symlinked home and workspace resolve)', () => {
    const p = planSandbox(
      args({
        home: '/var/h',
        workspace: '/var/h/Uncage/a.test',
        scratchDir: '/var/h/.uncage/sites/a.test/runs/r1',
        stateDir: null,
        fs: fakeFs({
          links: {
            '/var/h': '/private/var/h',
            '/var/h/Uncage/a.test': '/private/var/h/Uncage/a.test',
            '/var/h/.uncage/sites/a.test/runs/r1': '/private/var/h/.uncage/sites/a.test/runs/r1',
          },
        }),
      }),
    );
    expect(p.home).toBe('/private/var/h');
    expect(p.readWrite).toEqual(['/private/var/h/Uncage/a.test', '/private/var/h/.uncage/sites/a.test/runs/r1']);
    expect(p.denyUnder).toContain('/private/var/h/.ssh');
  });

  it('platform system dirs and installs are read-only; loopback ports are kept', () => {
    const p = planSandbox(
      args({
        meta: meta({ credentialPaths: ['~/.claude/.credentials.json'], installPaths: ['~/.local/share/claude', '~/.nope'] }),
        fs: fakeFs({ missing: [`${HOME}/.nope`, '/Applications/Xcode.app'] }),
        loopbackPorts: [41000],
      }),
    );
    expect(p.readOnly).toEqual(expect.arrayContaining(['/usr', '/bin', '/System', '/private/etc', '/opt/node', '/Library/Developer/CommandLineTools']));
    expect(p.readOnly).not.toContain('/Applications/Xcode.app');
    expect(p.readOnly).not.toContain(`${HOME}/.nope`);
    expect(p.allowLoopbackPorts).toEqual([41000]);
    const linux = planSandbox(args({ platform: 'linux', fs: fakeFs({ missing: ['/lib32', '/libx32'] }) }));
    expect(linux.readOnly).toEqual(expect.arrayContaining(['/usr', '/bin', '/lib', '/lib64', '/etc', '/opt', '/sys', '/proc']));
    expect(linux.readOnly).not.toContain('/lib32');
    expect(linux.denyUnder).not.toContain(`${HOME}/Library/Keychains`);
  });

  it('plan has no readOnly parent of home', () => {
    // Landlock cannot deny inside an allowed tree, so no read-only entry may contain the home or a
    // denied tree: a home under a system dir (/opt) drops that system dir.
    const h = '/opt/users/u';
    const p = planSandbox(
      args({
        home: h,
        workspace: `${h}/Uncage/a.test`,
        scratchDir: `${h}/.uncage/sites/a.test/runs/r1`,
        stateDir: `${h}/.uncage/runtime-state/a.test/claude`,
        platform: 'linux',
        executableDirs: ['/opt/users', '/usr/local'],
        pathDirs: ['/', '/opt'],
        fs: fakeFs({ missing: ['/lib32', '/libx32'] }),
      }),
    );
    expect(p.readOnly).toEqual(expect.arrayContaining(['/usr', '/etc', '/usr/local']));
    for (const r of p.readOnly) {
      expect(inside(r, h)).toBe(false);
      for (const d of p.denyUnder) expect(inside(r, d)).toBe(false);
    }
    expect(p.readOnly).not.toContain('/opt');
  });
});

describe('checkWorkspaceDir', () => {
  const fs: PlanFs = { realpath: () => null, exists: () => false };
  const check = (dir: string, platform: NodeJS.Platform = 'darwin') => () => checkWorkspaceDir('/Users/u', dir, { fs, platform });
  it('accepts a folder outside the denied trees, as its real path', () => {
    expect(check('/tmp/project')()).toBe('/tmp/project');
    expect(check('/Users/u/code/site')()).toBe('/Users/u/code/site');
  });
  it('refuses the home, an ancestor, a relative path, a denied tree and anything inside one', () => {
    expect(check('/Users/u')).toThrow('home directory');
    expect(check('/Users')).toThrow('home directory');
    expect(check('/')).toThrow('home directory');
    expect(check('code/site')).toThrow('not an absolute path');
    for (const d of ['.ssh', '.ssh/keys', 'Documents/p', 'Uncage/other.site', '.uncage', '.uncage/sites', 'Library/Keychains', '.aws/x']) {
      expect(check(`/Users/u/${d}`), d).toThrow('no run may use');
    }
    // Homebrew's var (brew services data) and a tree containing it.
    expect(check('/opt/homebrew/var/postgres')).toThrow('no run may use');
    expect(check('/opt/homebrew')).toThrow('no run may use');
    expect(check('/opt/homebrew', 'linux')()).toBe('/opt/homebrew');
  });
  it('resolves links before checking', () => {
    const linked: PlanFs = { realpath: (p) => (p === '/tmp/link' ? '/Users/u/.ssh' : null), exists: () => true };
    expect(() => checkWorkspaceDir('/Users/u', '/tmp/link', { fs: linked, platform: 'darwin' })).toThrow('no run may use');
  });
});
