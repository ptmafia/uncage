import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const statuses = new Map([
  ['verified live', 'live'],
  ['live e2e passed', 'live'],
  ['verified against a fake', 'mock'],
  ['preview', 'preview'],
  ['not verified', 'unverified'],
]);

/**
 * @param {string} matrix
 * @returns {Map<string, 'live' | 'mock' | 'preview' | 'unverified'>}
 */
export function compatibilityRows(matrix) {
  /** @type {Map<string, 'live' | 'mock' | 'preview' | 'unverified'>} */
  const rows = new Map();
  for (const [, id, status] of matrix.matchAll(/<!--\s*id:([\w-]+)\s+status:(live|mock|preview|unverified)\s*-->/g)) {
    if (rows.has(id)) throw new Error(`Duplicate compatibility row: ${id}`);
    rows.set(id, /** @type {'live' | 'mock' | 'preview' | 'unverified'} */ (status));
  }
  return rows;
}

export function checkClaims(matrix, readmes) {
  const rows = compatibilityRows(matrix);
  for (const [file, source] of readmes) {
    for (const [, id, claim] of source.matchAll(/<!--\s*claim:([\w-]+)\s*-->([\s\S]*?)<!--\s*\/claim\s*-->/g)) {
      const status = rows.get(id);
      if (!status) throw new Error(`${file} refers to unknown compatibility row: ${id}`);
      const normalized = claim.toLowerCase();
      const declared = [...statuses].filter(([phrase]) => normalized.includes(phrase)).map(([, value]) => value);
      if (declared.length === 0 || declared.some((value) => value !== status)) {
        throw new Error(`${file} claim ${id} needs to match its compatibility status (${status})`);
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = ['README.md', ...readdirSync('packages').map((name) => `packages/${name}/README.md`)];
  const sources = files.flatMap((file) => {
    try { return [[file, readFileSync(file, 'utf8')]]; } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  });
  checkClaims(readFileSync('docs/compatibility.md', 'utf8'), sources);
  console.log('README claims match docs/compatibility.md');
}
