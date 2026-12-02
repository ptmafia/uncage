#!/usr/bin/env node
/** Fails the build when the root `@uncage/protocol` entry is not Web-standard only. See web-entry-check.mjs. */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWebEntry } from './web-entry-check.mjs';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = process.argv[2] ? resolve(process.argv[2]) : join(pkgDir, 'dist/index.js');
const offenders = await checkWebEntry(entry);
if (offenders.length > 0) {
  console.error('check-web-entry: the root @uncage/protocol entry must use Web-standard APIs only.');
  for (const o of offenders) console.error(`  ${o}`);
  process.exit(1);
}
console.log(`check-web-entry: OK (${entry.replace(`${pkgDir}/`, '')} is Web-standard only)`);
