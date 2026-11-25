import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const packagesDir = join(dirname(fileURLToPath(import.meta.url)), '..');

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

/**
 * testkit's tests import its workspace dependencies through their built `dist/` (review L5-T5:
 * `pnpm --filter @uncage/testkit test` on a fresh checkout or after an agent change ran against a
 * missing or stale build). `turbo run test` builds them first; run directly, a dependency whose
 * sources are newer than its build is built here, in dependency order.
 */
function buildStaleDependencies(): void {
  for (const name of ['protocol', 'hub', 'agent']) {
    const dir = join(packagesDir, name);
    const built = existsSync(join(dir, 'dist', 'index.js')) ? statSync(join(dir, 'dist', 'index.js')).mtimeMs : 0;
    if (built >= Math.max(newest(join(dir, 'src')), statSync(join(dir, 'package.json')).mtimeMs)) continue;
    console.info(`testkit: building @uncage/${name} (its dist is missing or older than its sources)`);
    execFileSync('pnpm', ['--filter', `@uncage/${name}`, 'build'], { cwd: dir, stdio: 'inherit' });
  }
}

/**
 * Bundles the scripted backends for testkit's own tests, which import the sources: `fakeCodexCommand()`
 * and `fakeAcpCommand()` resolve to `node_modules/.cache/uncage-testkit-fakes/` from `src/` (and to
 * `dist/` from the built package). Kept out of `dist/` so a concurrent `tsup --clean` cannot race it.
 */
export default async function setup(): Promise<void> {
  buildStaleDependencies();
  await build({
    entryPoints: { 'fake-codex/server': 'src/fake-codex/server.ts', 'fake-acp/server': 'src/fake-acp/server.ts' },
    outdir: 'node_modules/.cache/uncage-testkit-fakes',
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'warning',
  });
}
