#!/usr/bin/env node
/**
 * Fails the build when a non-node `@uncage/hub` entry (the root and every Web-standard subpath such as
 * `@uncage/hub/s3`) is not Web-standard only. See web-entry-check.mjs. An explicit path checks just that file.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWebEntry } from './web-entry-check.mjs';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Built files of every entry outside `/node`; add new subpaths here. */
export const WEB_ENTRIES = ['dist/index.js', 'dist/s3.js', 'dist/push-expo.js', 'dist/app-tokens.js'];
const entries = process.argv[2] ? [resolve(process.argv[2])] : WEB_ENTRIES.map((e) => join(pkgDir, e));
let failed = false;
for (const entry of entries) {
  const offenders = await checkWebEntry(entry);
  if (offenders.length > 0) {
    failed = true;
    console.error(`check-web-entry: ${entry.replace(`${pkgDir}/`, '')} must use Web-standard APIs only.`);
    for (const o of offenders) console.error(`  ${o}`);
  } else {
    console.log(`check-web-entry: OK (${entry.replace(`${pkgDir}/`, '')} is Web-standard only)`);
  }
}
if (failed) process.exit(1);
