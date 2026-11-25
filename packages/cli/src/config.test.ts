import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configFile, loadConfig } from './config.js';
import { runtimeSources } from './runtimes.js';

let home: string;
beforeEach(async () => {
  home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-cli-cfg-')));
  await mkdir(join(home, '.uncage'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const write = (c: unknown) => writeFile(configFile(home), JSON.stringify(c));

describe('loadConfig', () => {
  it('defaults without a file', async () => {
    const c = await loadConfig(home);
    expect(c.runtimes).toEqual({ claude: { enabled: true }, codex: { enabled: true }, acp: [{ preset: 'gemini' }, { preset: 'opencode' }], extra: [] });
    expect(runtimeSources(c).map((s) => s.id)).toEqual(['claude', 'codex', 'acp-gemini', 'acp-opencode']);
  });

  it('reads runtimes and rejects unknown keys and bad entries', async () => {
    await write({
      runtimes: {
        claude: { enabled: false },
        acp: [{ preset: 'claude' }, { id: 'acp-mine', displayName: 'Mine', command: ['mine', '--acp'] }],
        extra: [{ id: 'fake', module: '@uncage/testkit/fake-runtime' }],
      },
    });
    const c = await loadConfig(home);
    expect(runtimeSources(c, { home }).map((s) => s.id)).toEqual(['codex', 'acp-claude', 'acp-mine', 'fake']);

    await write({ runtimes: { claude: { enabled: true, extra: 1 } } });
    await expect(loadConfig(home)).rejects.toMatchObject({ code: 'config_invalid', message: expect.stringContaining('unknown key "runtimes.claude.extra"') });
    await write({ runtimes: { acp: [{ id: 'mine', displayName: 'x', command: ['x'] }] } });
    await expect(loadConfig(home)).rejects.toMatchObject({ code: 'config_invalid', message: expect.stringContaining('acp-<name>') });
    await writeFile(configFile(home), '{ not json');
    await expect(loadConfig(home)).rejects.toMatchObject({ code: 'config_invalid' });
  });

  it('an extra runtime module loads (package name, absolute path); a missing one fails only its own load', async () => {
    await write({
      runtimes: {
        claude: { enabled: false },
        codex: { enabled: false },
        acp: [],
        extra: [
          { id: 'fake', module: '@uncage/testkit/fake-runtime' },
          { id: 'other', module: '@uncage/testkit/fake-runtime', options: { id: 'other' } },
          { id: 'gone', module: join(home, 'missing.js') },
        ],
      },
    });
    const [fake, other, gone] = runtimeSources(await loadConfig(home), { home });
    expect((await fake!.load()).meta.id).toBe('fake');
    expect((await other!.load()).meta.id).toBe('other');
    await expect(gone!.load()).rejects.toThrow();
  });
});
