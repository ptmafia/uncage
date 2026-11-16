#!/usr/bin/env node
/**
 * Fails the build when the root `@uncage/hub` entry is not Web-standard only: it bundles
 * dist/index.js (or the entry given as argv[2]) the way a workerd/browser bundler would and rejects
 * `node:` imports (and bare built-ins), `Buffer` / `process` globals, and any import of
 * `pg`, `@electric-sql/pglite` or `ws`. Those belong to the `@uncage/hub/node` entry.
 */
import { builtinModules } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const isBuiltin = (p) => p.startsWith('node:') || builtins.has(p) || builtins.has(p.split('/')[0]);
const FORBIDDEN = ['pg', '@electric-sql/pglite', 'ws'];
const isForbidden = (p) => FORBIDDEN.some((f) => p === f || p.startsWith(`${f}/`));

const NODE_GLOBALS = ['Buffer', 'process'];
const marker = (g) => `__uncage_node_global_${g}__`;
const entry = process.argv[2] ? resolve(process.argv[2]) : join(pkgDir, 'dist/index.js');

const offenders = new Set();
const result = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  conditions: ['workerd', 'worker', 'browser', 'import'],
  mainFields: ['module', 'main'],
  logLevel: 'silent',
  // Free references to Node globals become markers; the same words in strings or comments do not.
  define: Object.fromEntries(NODE_GLOBALS.map((g) => [g, marker(g)])),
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
}).catch((err) => {
  console.error(`check-web-entry: bundling ${entry} failed:\n${err.message}`);
  process.exit(1);
});

const code = result.outputFiles.map((f) => f.text).join('\n');
for (const m of code.matchAll(/(typeof\s+)?__uncage_node_global_(\w+?)__/g)) {
  if (!m[1]) offenders.add(`Node global ${m[2]}`);
}

if (offenders.size > 0) {
  console.error('check-web-entry: the root @uncage/hub entry must use Web-standard APIs only.');
  for (const o of offenders) console.error(`  ${o}`);
  process.exit(1);
}
console.log(`check-web-entry: OK (${entry.replace(`${pkgDir}/`, '')} is Web-standard only)`);
