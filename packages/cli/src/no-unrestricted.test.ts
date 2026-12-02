import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcDir = fileURLToPath(new URL('.', import.meta.url));
const THIS = fileURLToPath(import.meta.url);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
}

describe('the CLI never lifts the grant guard', () => {
  it('no source under packages/cli/src uses unrestrictedGrantGuard', () => {
    const hits = files(srcDir)
      .filter((f) => f !== THIS && /\.(ts|tsx|js|mjs)$/.test(f))
      .filter((f) => readFileSync(f, 'utf8').includes('unrestrictedGrantGuard'))
      .map((f) => relative(srcDir, f));
    expect(hits).toEqual([]);
    // The scan sees the sources (not an empty dir).
    expect(files(srcDir).some((f) => f.endsWith('agent-daemon.ts'))).toBe(true);
  });
});
