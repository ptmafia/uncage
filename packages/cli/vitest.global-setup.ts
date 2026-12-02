import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliDir = dirname(fileURLToPath(import.meta.url));
const packagesDir = join(cliDir, '..');

/** Newest modification time of the non-test files under `dir` (ms), 0 when it does not exist. */
function newest(dir: string): number {
  if (!existsSync(dir)) return 0;
  let t = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) t = Math.max(t, newest(p));
    else if (!/\.test\.tsx?$/.test(e.name)) t = Math.max(t, statSync(p).mtimeMs);
  }
  return t;
}

const stale = (dir: string, entry: string): boolean => {
  const built = existsSync(join(dir, entry)) ? statSync(join(dir, entry)).mtimeMs : 0;
  // The CLI's built-in page (`ui/`) is part of its build too.
  return built < Math.max(newest(join(dir, 'src')), newest(join(dir, 'ui')), statSync(join(dir, 'package.json')).mtimeMs);
};

/**
 * The CLI's tests spawn `dist/bin.js` (daemons) and import the workspace packages through their
 * built `dist/`: whatever is missing or older than its sources is built here, in dependency order
 * (under `turbo run test` the dependencies are already built and this only builds the CLI).
 */
export default function setup(): void {
  for (const [name, entry] of [
    ['protocol', 'dist/index.js'],
    ['hub', 'dist/index.js'],
    ['agent', 'dist/index.js'],
    ['testkit', 'dist/fake-runtime-module.js'],
    // The built-in page of `uncage serve` (bundled into dist/ui by the CLI build).
    ['client', 'dist/index.js'],
    ['react', 'dist/index.js'],
    ['react-ui', 'dist/index.js'],
    ['cli', 'dist/bin.js'],
  ] as const) {
    const dir = join(packagesDir, name);
    if (!stale(dir, entry)) continue;
    console.info(`cli tests: building @uncage/${name} (its dist is missing or older than its sources)`);
    const args = ['--filter', `@uncage/${name}`, 'build'];
    const pnpm = process.env.npm_execpath;
    if (pnpm && /[/\\]pnpm\.[cm]?js$/i.test(pnpm)) {
      execFileSync(process.execPath, [pnpm, ...args], { cwd: dir, stdio: 'inherit' });
    } else {
      execFileSync('pnpm', args, { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
    }
  }
}
