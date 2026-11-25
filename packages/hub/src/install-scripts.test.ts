import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { checkWebEntry } from '../scripts/web-entry-check.mjs';
import { INSTALL_CLI_VERSION, installOrigin, psQuote, renderInstallScript, shQuote } from './install-scripts.js';

const posixOnly = process.platform === 'win32' ? it.skip : it;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'uncage-install-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const sh = (origin: string, version?: string) => renderInstallScript('sh', { origin, scriptUrl: `${origin}/uncage/install.sh`, ...(version && { version }) });

/** Fakes of node, npm and uncage on PATH; each call is logged (argv, and stdin for `--ticket -`). */
async function fakes(o: { nodeOk?: boolean } = {}) {
  const bin = join(dir, 'bin');
  const prefix = join(dir, 'prefix');
  await mkdir(bin);
  await mkdir(join(prefix, 'lib', 'node_modules'), { recursive: true });
  await mkdir(join(prefix, 'bin'), { recursive: true });
  const log = join(dir, 'calls.log');
  const w = (name: string, body: string) => writeFile(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  await w('node', o.nodeOk === false ? `[ "$1" = "-v" ] && echo v20.1.0\nexit 1` : 'exit 0');
  await w('npm', `if [ "$1" = prefix ]; then echo '${prefix}'; exit 0; fi\necho "npm $*" >> '${log}'`);
  await w(
    'uncage',
    `echo "uncage $*" >> '${log}'\ncase "$*" in *"--ticket -"*) printf 'stdin %s\\n' "$(cat)" >> '${log}' ;; esac\nenv | grep -q '^UNCAGE_TICKET=' && echo "env has UNCAGE_TICKET" >> '${log}'\nexit 0`,
  );
  return { bin, log };
}

function runSh(script: string, env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile('/bin/bash', ['-s'], { env, timeout: 20_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    );
    child.stdin!.end(script);
  });
}

describe('install scripts', () => {
  it('install.sh substitutes origin and version and escapes quotes', () => {
    const s = sh('https://app.example.com', '1.2.3');
    expect(s).toContain("SITE_ORIGIN='https://app.example.com'");
    expect(s).toContain("CLI_SPEC='@uncage/cli@1.2.3'");
    expect(s).toContain('npm install -g @uncage/cli@1.2.3');
    expect(s).toContain('curl -fsSL https://app.example.com/uncage/install.sh | bash');
    expect(s).not.toMatch(/@@[A-Z_]+@@/);
    // The default version is the hub's own.
    expect(INSTALL_CLI_VERSION).toBe(pkg.version);
    expect(sh('https://app.example.com')).toContain(`CLI_SPEC='@uncage/cli@${pkg.version}'`);
    // A quote in a (valid) host stays inside the single-quoted word.
    const q = sh("https://a'b.test");
    expect(q).toContain(`SITE_ORIGIN='https://a'\\''b.test'`);
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
    expect(psQuote("it's")).toBe(`'it''s'`);
    expect(renderInstallScript('ps1', { origin: "https://a'b.test", scriptUrl: 'x' })).toContain(`$SiteOrigin = 'https://a''b.test'`);
    // Only an origin is substituted: https, or http on loopback.
    for (const bad of ['http://app.example.com', 'https://app.example.com/x', 'https://u:p@app.example.com', 'javascript:alert(1)', 'nope']) {
      expect(() => installOrigin(bad), bad).toThrow();
    }
    expect(installOrigin('http://localhost:3000')).toBe('http://localhost:3000');
    expect(() => sh('https://app.example.com', '1.2.3; rm -rf /')).toThrow(/not a version/);
  });

  posixOnly('install.sh passes UNCAGE_TICKET via stdin, not argv', async () => {
    const { bin, log } = await fakes();
    const r = await runSh(sh("https://a'b.test", '1.2.3'), { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, UNCAGE_TICKET: 'tkt-secret-123' });
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    const calls = (await readFile(log, 'utf8')).trim().split('\n');
    expect(calls).toEqual(["npm install -g @uncage/cli@1.2.3", "uncage connect https://a'b.test --ticket -", 'stdin tkt-secret-123', 'uncage service install']);
    // Never in an argument list, and not passed on to uncage's environment.
    expect(calls.filter((c) => c.startsWith('npm ') || c.startsWith('uncage ')).join('\n')).not.toContain('tkt-secret-123');
    expect(r.stdout).toContain("Done: this computer is connected to https://a'b.test");
  });

  posixOnly('install.sh without a ticket connects through the browser; with an old Node it only explains', async () => {
    const { bin, log } = await fakes();
    const r = await runSh(sh('https://app.example.com', '1.2.3'), { PATH: `${bin}:/usr/bin:/bin`, HOME: dir });
    expect(r.code).toBe(0);
    expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual(['npm install -g @uncage/cli@1.2.3', 'uncage connect https://app.example.com', 'uncage service install']);

    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    const old = await fakes({ nodeOk: false });
    const r2 = await runSh(sh('https://app.example.com', '1.2.3'), { PATH: `${old.bin}:/usr/bin:/bin`, HOME: dir });
    expect(r2.code).toBe(1);
    expect(r2.stdout).toContain('is too old: Uncage needs Node.js 22.15 or newer');
    expect(r2.stdout).toContain('https://nodejs.org/en/download');
    await expect(readFile(old.log, 'utf8')).rejects.toThrow();
  });

  posixOnly('install.sh is valid bash and does nothing when cut off midway', async () => {
    const full = sh('https://app.example.com', '1.2.3');
    const syntax = await new Promise<number>((resolve) => execFile('/bin/bash', ['-n', '-c', full], (err) => resolve(err ? 1 : 0)));
    expect(syntax).toBe(0);
    const { bin, log } = await fakes();
    const cut = full.slice(0, full.indexOf('uncage_main "$@"'));
    expect((await runSh(cut, { PATH: `${bin}:/usr/bin:/bin`, HOME: dir })).code).toBe(0);
    await expect(readFile(log, 'utf8')).rejects.toThrow();
  });

  it('replacement patterns in a value stay literal', () => {
    for (const origin of ["https://a$'b.test", 'https://a$&b.test', 'https://a$1b.test', 'https://a$`b.test', 'https://a$$b.test']) {
      const s = sh(origin, '1.2.3');
      expect(s, origin).toContain(`SITE_ORIGIN=${shQuote(origin)}\n`);
      expect(s, origin).not.toMatch(/@@[A-Z_]+@@/);
      // The template is unchanged around the value: same line count as for a plain origin.
      expect(s.split('\n').length, origin).toBe(sh('https://ab.test', '1.2.3').split('\n').length);
      const ps = renderInstallScript('ps1', { origin, scriptUrl: 'x' });
      expect(ps, origin).toContain(`$SiteOrigin = ${psQuote(origin)}\n`);
    }
  });

  posixOnly('install.sh fails without "Done" when the service does not start', async () => {
    const { bin, log } = await fakes();
    await writeFile(join(bin, 'uncage'), `#!/bin/sh\necho "uncage $*" >> '${log}'\ncase "$*" in "service install") exit 1 ;; esac\nexit 0\n`, { mode: 0o755 });
    const r = await runSh(sh('https://app.example.com', '1.2.3'), { PATH: `${bin}:/usr/bin:/bin`, HOME: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('uncage service install failed');
    expect(r.stdout).not.toContain('Done');
  });

  it('install.ps1 calls npm.cmd and uncage.cmd, never the .ps1 shims', () => {
    const ps = renderInstallScript('ps1', { origin: 'https://app.example.com', version: '1.2.3', scriptUrl: 'x' });
    expect(ps).toContain('& npm.cmd install -g $CliSpec');
    expect(ps).toContain('Get-Command uncage.cmd -CommandType Application');
    // Every npm / uncage invocation goes through an Application (.cmd), not a bare name PowerShell resolves to npm.ps1 / uncage.ps1.
    expect(ps).not.toMatch(/&\s+npm\s/);
    expect(ps).not.toMatch(/&\s+uncage\s/);
    expect(ps).not.toMatch(/Get-Command\s+(npm|uncage)\s/);
    expect(ps).not.toMatch(/\.ps1['"]?\s*(connect|service|install)/);
    // The service step must succeed before "Done".
    expect(ps.indexOf("Stop-Uncage 'uncage service install failed")).toBeLessThan(ps.indexOf("Write-Host ('Done:"));
  });

  it('install.ps1 substitutes origin and version, pipes the ticket to stdin', () => {
    const ps = renderInstallScript('ps1', { origin: 'https://app.example.com', version: '1.2.3', scriptUrl: 'https://app.example.com/uncage/install.ps1' });
    expect(ps).toContain("$SiteOrigin = 'https://app.example.com'");
    expect(ps).toContain("$CliSpec = '@uncage/cli@1.2.3'");
    expect(ps).toContain('irm https://app.example.com/uncage/install.ps1 | iex');
    expect(ps).toContain('$ticket | & $Uncage.Source connect $SiteOrigin --ticket -');
    expect(ps).toContain('& $Uncage.Source service install');
    expect(ps).not.toMatch(/@@[A-Z_]+@@/);
  });

  it('install routes are Web-only (web-entry check)', async () => {
    const entry = fileURLToPath(new URL('./install-scripts.ts', import.meta.url));
    expect(await checkWebEntry(entry)).toEqual([]);
  });
});
