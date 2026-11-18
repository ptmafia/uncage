import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_REASON_CHARS, RuntimeRegistry } from './registry.js';
import { importRuntime, type HostedRuntime, type RuntimeSource } from './types.js';

const fake = (id: string, probe: HostedRuntime['probe'] = async () => ({ available: true, version: '1.2.3' })): HostedRuntime => ({
  id,
  probe,
  // eslint-disable-next-line require-yield
  async *run() {
    return;
  },
});
const inline = (rt: HostedRuntime): RuntimeSource => ({ id: rt.id, load: async () => rt });
const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url).href;

async function moduleFile(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'uncage-rt-'));
  const file = join(dir, 'rt.mjs');
  await writeFile(file, source);
  return pathToFileURL(file).href;
}

describe('RuntimeRegistry', () => {
  it('registry: a runtime whose import fails is unavailable, others load', async () => {
    const reg = new RuntimeRegistry([importRuntime('broken', fixture('broken-runtime.mjs')), inline(fake('good'))]);
    await reg.load();
    const info = reg.describe();
    expect(info).toEqual([
      { id: 'broken', available: false, reason: expect.stringContaining('broken runtime fixture') },
      { id: 'good', available: true, version: '1.2.3' },
    ]);
    expect(reg.get('broken')).toBeUndefined();
    expect(reg.get('good')?.id).toBe('good');
  });

  it('a probe that throws or says unavailable marks only that runtime', async () => {
    const reg = new RuntimeRegistry([
      inline(fake('a', async () => { throw new Error('no binary'); })),
      inline(fake('b', async () => ({ available: false, reason: 'not logged in' }))),
      { id: 'c', load: async () => { throw new Error('load exploded'); } },
      inline(fake('d')),
    ]);
    await expect(reg.load()).resolves.toBeUndefined();
    expect(reg.describe()).toEqual([
      { id: 'a', available: false, reason: 'no binary' },
      { id: 'b', available: false, reason: 'not logged in' },
      { id: 'c', available: false, reason: 'load exploded' },
      { id: 'd', available: true, version: '1.2.3' },
    ]);
    expect(reg.get('a')).toBeUndefined();
    expect(reg.get('b')).toBeUndefined();
    expect(reg.get('d')).toBeDefined();
    expect(reg.get('nope')).toBeUndefined();
  });

  it(`truncates a runtime reason to ${MAX_REASON_CHARS} characters`, async () => {
    const long = 'r'.repeat(100_000);
    const reg = new RuntimeRegistry([
      inline(fake('a', async () => { throw new Error(long); })),
      inline(fake('b', async () => ({ available: false, reason: long }))),
      inline(fake('c', async () => ({ available: true, reason: long }))),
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
    expect(reg.describe()).toEqual([
      { id: 'x', available: true, version: '1.2.3' },
      { id: 'x', available: false, reason: 'duplicate runtime id' },
    ]);
    expect(loads).toBe(0);
  });

  it('a hanging load or probe times out', async () => {
    const reg = new RuntimeRegistry(
      [inline(fake('slow', () => new Promise(() => {}))), inline(fake('ok'))],
      undefined,
      { timeoutMs: 50 },
    );
    await reg.load();
    expect(reg.describe()).toEqual([
      { id: 'slow', available: false, reason: expect.stringContaining('timed out') },
      { id: 'ok', available: true, version: '1.2.3' },
    ]);
  });

  it('importRuntime accepts a runtime object or a (async) factory and rejects other exports', async () => {
    const body = `{ id: 'm', probe: async () => ({ available: true, version: '9' }), run: async function* () {} }`;
    const url = await moduleFile(
      `export default ${body};\nexport const make = async () => (${body});\nexport const junk = { id: 'j' };\n`,
    );
    expect((await importRuntime('m', url).load()).id).toBe('m');
    expect((await importRuntime('m', url, 'make').load()).id).toBe('m');
    await expect(importRuntime('m', url, 'junk').load()).rejects.toThrow(/not a runtime/);
    await expect(importRuntime('m', url, 'missing').load()).rejects.toThrow(/no export "missing"/);
  });
});
