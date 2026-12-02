import { autoTransport, defaultWsUrl, httpTransport, wsTransport } from '@uncage/agent';
import { PROTOCOL } from '@uncage/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { startNodeHub, type NodeHub } from './node-hub.js';
import { transportContract } from './transport-contract.js';

transportContract('http', ({ urls, token }) => httpTransport({ hubUrl: urls[0]!, token }));
transportContract('ws', ({ urls, token }) => wsTransport({ url: defaultWsUrl(urls[0]!), token }));
transportContract('auto', ({ urls, token }) => autoTransport({ hubUrl: urls[0]!, token }));

describe('autoTransport transport choice', () => {
  let nh: NodeHub | undefined;
  afterEach(async () => {
    await nh?.close();
    nh = undefined;
  });

  it('uses ws when the server offers it', async () => {
    nh = await startNodeHub({ longPollMs: 300, pollIntervalMs: 50 });
    const t = autoTransport({ hubUrl: nh.urls[0]!, token: nh.harness.machineToken });
    await t.hello({ protocol: PROTOCOL, agentVersion: '1', name: 'n', os: 'o', runtimes: [] });
    expect(t.kind).toBe('ws');
    await t.close();
  });

  it('falls back to http after a refused upgrade and works', async () => {
    nh = await startNodeHub({ longPollMs: 300, pollIntervalMs: 50 }, { webSocket: false });
    const t = autoTransport({ hubUrl: nh.urls[0]!, token: nh.harness.machineToken });
    expect(t.kind).toBe('ws');
    const welcome = await t.hello({ protocol: PROTOCOL, agentVersion: '1', name: 'n', os: 'o', runtimes: [] });
    expect(welcome.protocol).toEqual([1, 0]);
    expect(t.kind).toBe('http');
    expect(await t.pull(0, new AbortController().signal)).toEqual([]);
    await t.close();
  });
});
