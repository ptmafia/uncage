import { afterEach, describe, expect, it, vi } from 'vitest';

describe('@uncage/hub/node without the optional PGlite peer', () => {
  afterEach(() => {
    vi.doUnmock('@electric-sql/pglite');
    vi.resetModules();
  });

  it('loads; only pgliteHubStore() fails, naming the missing package', async () => {
    vi.resetModules();
    vi.doMock('@electric-sql/pglite', () => {
      throw new Error("Cannot find package '@electric-sql/pglite'");
    });
    const node = await import('./index.js');
    expect(typeof node.pgliteHubStore).toBe('function');
    expect(typeof node.pglitePool).toBe('function');
    await expect(node.pgliteHubStore()).rejects.toThrow(/@electric-sql\/pglite/);
  });
});
