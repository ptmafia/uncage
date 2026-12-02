import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { SiteToolOutcome, ToolDescriptor } from '@uncage/protocol';
import pkg from '../../package.json' with { type: 'json' };
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_SITE_MCP_BODY_BYTES, startSiteMcpServer } from './site-mcp.js';

const tools: ToolDescriptor[] = [
  { name: 'lookup', description: 'Look up', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
  { name: 'loose', description: 'No schema', inputSchema: 'not a schema' },
];

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

async function serve(call: (name: string, input: unknown) => Promise<SiteToolOutcome>) {
  const ac = new AbortController();
  const server = await startSiteMcpServer({ tools, call, signal: ac.signal });
  closers.push(() => server.close());
  return { server, ac };
}

async function connect(url: string, token: string) {
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  closers.push(() => client.close());
  return client;
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('startSiteMcpServer', () => {
  it('site MCP: an MCP SDK client lists and calls tools', async () => {
    const calls: Array<[string, unknown]> = [];
    const { server } = await serve(async (name, input) => {
      calls.push([name, input]);
      if (name === 'lookup') return { ok: true, result: { found: (input as { q: string }).q } };
      if (name === 'loose') return { ok: true, result: 'plain text' };
      return { ok: false, error: { code: 'tool_not_offered', message: `tool "${name}" was not offered` } };
    });
    expect(server).toMatchObject({ name: 'site', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/) });
    expect(server.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const client = await connect(server.url, server.token);
    expect(client.getServerVersion()).toEqual({ name: 'uncage-site', version: pkg.version });
    await client.ping();
    const listed = await client.listTools();
    expect(listed.tools).toEqual([
      { name: 'lookup', description: 'Look up', inputSchema: tools[0]!.inputSchema },
      { name: 'loose', description: 'No schema', inputSchema: { type: 'object' } },
    ]);
    expect(await client.callTool({ name: 'lookup', arguments: { q: 'x' } })).toEqual({ content: [{ type: 'text', text: '{"found":"x"}' }] });
    expect(await client.callTool({ name: 'loose', arguments: {} })).toEqual({ content: [{ type: 'text', text: 'plain text' }] });
    expect(await client.callTool({ name: 'nope', arguments: {} })).toEqual({
      content: [{ type: 'text', text: 'tool_not_offered: tool "nope" was not offered' }],
      isError: true,
    });
    expect(calls).toEqual([
      ['lookup', { q: 'x' }],
      ['loose', {}],
      ['nope', {}],
    ]);
  });

  it('site MCP: initialize echoes a supported client version, else 2025-06-18; unknown methods are -32601', async () => {
    const { server } = await serve(async () => ({ ok: true, result: null }));
    const auth = { authorization: `Bearer ${server.token}` };
    const init = (protocolVersion: string) =>
      post(server.url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'c', version: '1' } } }, auth).then(
        (r) => r.json() as Promise<{ result: Record<string, unknown> }>,
      );
    expect((await init('2025-03-26')).result).toEqual({
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: expect.objectContaining({ name: 'uncage-site' }),
    });
    expect((await init('2099-01-01')).result.protocolVersion).toBe('2025-06-18');
    const note = await post(server.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, auth);
    expect(note.status).toBe(202);
    const unknown = await post(server.url, { jsonrpc: '2.0', id: 2, method: 'resources/list' }, auth);
    expect(await unknown.json()).toMatchObject({ id: 2, error: { code: -32601 } });
    const big = await post(server.url, 'x'.repeat(MAX_SITE_MCP_BODY_BYTES + 1), auth);
    expect(big.status).toBe(413);
  });

  it('site MCP: a wrong or missing token is 401', async () => {
    const call = vi.fn(async () => ({ ok: true as const, result: null }));
    const { server } = await serve(call);
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'lookup', arguments: {} } };
    expect((await post(server.url, body)).status).toBe(401);
    expect((await post(server.url, body, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await post(server.url, body, { authorization: server.token })).status).toBe(401);
    await expect(connect(server.url, 'wrong')).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
    expect((await post(server.url, body, { authorization: `Bearer ${server.token}x` })).status).toBe(401);
    expect(call).not.toHaveBeenCalled();
    expect((await post(server.url, body, { authorization: `Bearer ${server.token}` })).status).toBe(200);
    // The scheme is case-insensitive.
    expect((await post(server.url, body, { authorization: `bearer ${server.token}` })).status).toBe(200);
  });

  it('site MCP: an abort answers in-flight calls run_ended and closes the server', async () => {
    let started!: () => void;
    const inCall = new Promise<void>((r) => (started = r));
    const { server, ac } = await serve(() => {
      started();
      return new Promise<SiteToolOutcome>(() => {});
    });
    const client = await connect(server.url, server.token);
    const pending = client.callTool({ name: 'lookup', arguments: { q: 'x' } });
    await inCall;
    ac.abort();
    expect(await pending).toEqual({ content: [{ type: 'text', text: 'run_ended: the run has ended' }], isError: true });
    await vi.waitFor(() => expect(fetch(server.url, { method: 'POST' })).rejects.toThrow());
  });
});
