import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Runtime, RuntimeProbe } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { importRuntime, type RuntimeSource } from './load.js';
import { MAX_REASON_CHARS, RuntimeRegistry } from './registry.js';
import { TEST_CAPABILITIES, scriptedRuntime } from './test-support.js';

const fake = (id: string, probe?: () => Promise<RuntimeProbe>, capabilities?: () => Promise<unknown>): Runtime => {
  const rt = scriptedRuntime(id, async function* () {}, capabilities ? { capabilities } : {});
  return probe ? { ...rt, probe } : rt;
};
const ok = (id: string) => ({
  id,
  displayName: id,
  available: true,
  version: '1',
  login: 'ok',
  capabilities: TEST_CAPABILITIES,
});
const inline = (rt: Runtime): RuntimeSource => ({ id: rt.meta.id, load: async () => rt });
const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url).href;

async function moduleFile(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'uncage-rt-'));
  const file = join(dir, 'rt.mjs');
  await writeFile(file, source);
  return pathToFileURL(file).href;
}

/** Module source for a runtime object literal with this id (capabilities from TEST_CAPABILITIES). */
const runtimeLiteral = (id: string, extra = '') =>
  `{ meta: { id: ${id}, displayName: 'M', stateEnv: null, credentialEnv: [], requiredEnv: [], modelHosts: [] }, ` +
  `probe: async () => ({ available: true, version: '9', login: 'unknown' }), ` +
  `capabilities: async () => (${JSON.stringify(TEST_CAPABILITIES)}), run: async function* () {}${extra} }`;

describe('RuntimeRegistry', () => {
  it('registry: a runtime whose import fails is unavailable, others load', async () => {
    const reg = new RuntimeRegistry([importRuntime('broken', fixture('broken-runtime.mjs')), inline(fake('good'))]);
    await reg.load();
    expect(reg.describe()).toEqual([
      { id: 'broken', available: false, reason: expect.stringContaining('broken runtime fixture') },
      ok('good'),
    ]);
    expect(reg.get('broken')).toBeUndefined();
    expect(reg.get('good')?.runtime.meta.id).toBe('good');
    expect(reg.get('good')?.caps).toEqual(TEST_CAPABILITIES);
  });

  it('a probe that throws or says unavailable marks only that runtime', async () => {
    const reg = new RuntimeRegistry([
      inline(fake('a', async () => { throw new Error('no binary'); })),
      inline(fake('b', async () => ({ available: false, login: 'missing', reason: 'not logged in', hint: 'run login' }))),
      { id: 'c', load: async () => { throw new Error('load exploded'); } },
      inline(fake('d')),
    ]);
    await expect(reg.load()).resolves.toBeUndefined();
    expect(reg.describe()).toEqual([
      { id: 'a', available: false, reason: 'no binary' },
      { id: 'b', displayName: 'b', available: false, login: 'missing', reason: 'not logged in', hint: 'run login' },
      { id: 'c', available: false, reason: 'load exploded' },
      ok('d'),
    ]);
    expect(reg.get('a')).toBeUndefined();
    expect(reg.get('b')).toBeUndefined();
    expect(reg.get('d')).toBeDefined();
    expect(reg.get('nope')).toBeUndefined();
  });

  it('registry: invalid capabilities make only that runtime unavailable', async () => {
    const noResume: Record<string, unknown> = { ...TEST_CAPABILITIES };
    delete noResume.resume;
    const reg = new RuntimeRegistry([
      inline(fake('missing-field', undefined, async () => noResume)),
      inline(fake('silent-must', undefined, async () => ({ ...TEST_CAPABILITIES, cancel: false }))),
      inline(fake('throws', undefined, async () => { throw new Error('caps exploded'); })),
      inline(fake('fine')),
    ]);
    await reg.load();
    expect(reg.describe()).toEqual([
      { id: 'missing-field', available: false, reason: expect.stringMatching(/^invalid capabilities: resume: /) },
      { id: 'silent-must', available: false, reason: 'invalid capabilities: unsupported.cancel: cancel is not supported but no reason is declared' },
      { id: 'throws', available: false, reason: 'caps exploded' },
      ok('fine'),
    ]);
    expect(reg.get('missing-field')).toBeUndefined();
    expect(reg.get('silent-must')).toBeUndefined();
    expect(reg.get('fine')).toBeDefined();
  });

  it(`truncates a runtime reason to ${MAX_REASON_CHARS} characters`, async () => {
    const long = 'r'.repeat(100_000);
    const reg = new RuntimeRegistry([
      inline(fake('a', async () => { throw new Error(long); })),
      inline(fake('b', async () => ({ available: false, login: 'unknown', reason: long }))),
      inline(fake('c', async () => ({ available: true, login: 'ok', reason: long }))),
    ]);
    await reg.load();
    for (const info of reg.describe()) {
      expect(info.reason?.length).toBe(MAX_REASON_CHARS);
      expect(info.reason?.endsWith('...')).toBe(true);
    }
  });

  it('a duplicate id is unavailable and never loaded', async () => {
    let loads = 0;
    const second: RuntimeSource = { id: 'x', load: async () => { loads++; return fake('x'); } };
    const reg = new RuntimeRegistry([inline(fake('x')), second]);
    await reg.load();
    expect(reg.describe()).toEqual([ok('x'), { id: 'x', available: false, reason: 'duplicate runtime id' }]);
    expect(loads).toBe(0);
  });

  it('a hanging load, probe or capabilities times out', async () => {
    const reg = new RuntimeRegistry(
      [
        inline(fake('slow', () => new Promise(() => {}))),
        inline(fake('slow-caps', undefined, () => new Promise(() => {}))),
        inline(fake('ok')),
      ],
      undefined,
      { timeoutMs: 50 },
    );
    await reg.load();
    expect(reg.describe()).toEqual([
      { id: 'slow', available: false, reason: expect.stringContaining('timed out') },
      { id: 'slow-caps', available: false, reason: expect.stringContaining('timed out') },
      ok('ok'),
    ]);
  });

  it('registry: a factory export with options is loaded and its meta.id must match', async () => {
    const url = await moduleFile(
      [
        `export default ${runtimeLiteral("'m'")};`,
        `export const make = async (options) => (${runtimeLiteral("options.id", ', options')});`,
        `export const junk = { meta: { id: 'm' }, run() {} };`,
      ].join('\n'),
    );
    expect((await importRuntime('m', url).load()).meta.id).toBe('m');
    const made = (await importRuntime('m', url, { exportName: 'make', options: { id: 'm', extra: 1 } }).load()) as Runtime & {
      options?: unknown;
    };
    expect(made.meta.id).toBe('m');
    expect(made.options).toEqual({ id: 'm', extra: 1 });
    await expect(importRuntime('m', url, { exportName: 'junk' }).load()).rejects.toThrow(/not a runtime/);
    await expect(importRuntime('m', url, { exportName: 'missing' }).load()).rejects.toThrow(/no export "missing"/);

    const reg = new RuntimeRegistry([
      importRuntime('m', url, { exportName: 'make', options: { id: 'm' } }),
      importRuntime('other', url, { exportName: 'make', options: { id: 'not-other' } }),
    ]);
    await reg.load();
    expect(reg.describe()).toEqual([
      { id: 'm', displayName: 'M', available: true, version: '9', login: 'unknown', capabilities: TEST_CAPABILITIES },
      { id: 'other', available: false, reason: expect.stringMatching(/^id mismatch/) },
    ]);
    expect(reg.get('other')).toBeUndefined();
  });
});
