import { build } from 'esbuild';

/**
 * Bundles the scripted backends for testkit's own tests, which import the sources: `fakeCodexCommand()`
 * and `fakeAcpCommand()` resolve to `node_modules/.cache/uncage-testkit-fakes/` from `src/` (and to
 * `dist/` from the built package). Kept out of `dist/` so a concurrent `tsup --clean` cannot race it.
 */
export default async function setup(): Promise<void> {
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
