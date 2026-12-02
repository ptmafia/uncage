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

describe('@uncage/hub/node without the optional ws peer', () => {
  afterEach(() => {
    vi.doUnmock('ws');
    vi.resetModules();
  });

  it('loads; only attachWebSocket() fails, naming the missing package', async () => {
    vi.resetModules();
    vi.doMock('ws', () => {
      throw new Error("Cannot find package 'ws'");
    });
    const node = await import('./index.js');
    expect(typeof node.toNodeHandler).toBe('function');
    const { createServer } = await import('node:http');
    const hub = { basePath: '/uncage', agentChannel: async () => new Response(null, { status: 401 }) };
    await expect(node.attachWebSocket(hub, createServer())).rejects.toThrow(/"ws"/);
  });
});

describe('@uncage/hub/node without the optional ioredis peer', () => {
  afterEach(() => {
    vi.doUnmock('ioredis');
    vi.resetModules();
  });

  it('loads; only redisBus({ url }) fails, with the install hint', async () => {
    vi.resetModules();
    vi.doMock('ioredis', () => {
      throw new Error("Cannot find package 'ioredis'");
    });
    const node = await import('./index.js');
    expect(typeof node.redisBus).toBe('function');
    await expect(node.redisBus({ url: 'redis://127.0.0.1:1' })).rejects.toThrow(/optional peer dependency "ioredis" \(>=5\): install it/);
  });
});
