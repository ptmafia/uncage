/**
 * Web-entry analysis, importable for tests. `checkWebEntry(entry)` bundles `entry` the way a
 * workerd/browser bundler would and returns the list of offences (empty = Web-standard only):
 * `node:` imports and bare built-ins, `Buffer` / `process` / `require` globals (bare or via
 * `globalThis.`), and any import of `pg`, `@electric-sql/pglite`, `ws` or `ioredis`.
 */
import { builtinModules } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const isBuiltin = (p) => p.startsWith('node:') || builtins.has(p) || builtins.has(p.split('/')[0]);
const FORBIDDEN = ['pg', '@electric-sql/pglite', 'ws', 'ioredis'];
const isForbidden = (p) => FORBIDDEN.some((f) => p === f || p.startsWith(`${f}/`));

/** Built files of every entry outside `/node` (a test checks this against package.json `exports`); add new subpaths here. */
export const WEB_ENTRIES = ['dist/index.js', 'dist/s3.js', 'dist/push-expo.js', 'dist/app-tokens.js'];

const NODE_GLOBALS = ['Buffer', 'process', 'require'];
const marker = (g) => `__uncage_node_global_${g}__`;
const gtMarker = (g) => `__uncage_node_globalthis_${g}__`;

export async function checkWebEntry(entry) {
  const offenders = new Set();
  let result;
  try {
    result = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      conditions: ['workerd', 'worker', 'browser', 'import'],
      mainFields: ['module', 'main'],
      logLevel: 'silent',
      define: Object.fromEntries(
        NODE_GLOBALS.flatMap((g) => [
          [g, marker(g)],
          [`globalThis.${g}`, gtMarker(g)],
        ]),
      ),
      plugins: [
        {
          name: 'forbidden-imports',
          setup(b) {
            b.onResolve({ filter: /.*/ }, (args) => {
              const who = args.importer.replace(`${pkgDir}/`, '');
              if (isBuiltin(args.path)) offenders.add(`Node built-in ${args.path} (imported by ${who})`);
              else if (isForbidden(args.path)) offenders.add(`forbidden package ${args.path} (imported by ${who})`);
              else return undefined;
              return { path: args.path, external: true };
            });
          },
        },
      ],
    });
  } catch (err) {
    return [`bundling ${entry} failed: ${err.message}`];
  }
  const code = result.outputFiles.map((f) => f.text).join('\n');
  // `typeof X` feature checks are fine; any other reference is a real use.
  for (const m of code.matchAll(/(typeof\s+)?__uncage_node_global_(\w+?)__/g)) {
    if (!m[1]) offenders.add(`Node global ${m[2]}`);
  }
  // `globalThis.X?.…` never throws where X is absent, so it is allowed as a feature check.
  for (const m of code.matchAll(/(typeof\s+)?__uncage_node_globalthis_(\w+?)__(.{0,2})/g)) {
    if (m[1] || m[3].startsWith('?.')) continue;
    offenders.add(`Node global globalThis.${m[2]}`);
  }
  return [...offenders];
}
