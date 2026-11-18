import type { SiteToolOutcome, ToolDescriptor } from '@uncage/protocol';
import { describe, expect, it, vi } from 'vitest';
import { schemaWithinBudget, siteMcpServer, siteToolHandler, siteToolSchema, toMcpResult } from './site-tools.js';

const echo = (over: Partial<ToolDescriptor> = {}): ToolDescriptor => ({
  name: 'echo_text',
  description: 'Echo the given text back.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  requiresConfirmation: false,
  ...over,
});
const ok = async (_name: string, args: unknown): Promise<SiteToolOutcome> => ({ ok: true, result: args });

describe('siteToolSchema', () => {
  it('converts an object JSON Schema with zod 4 fromJSONSchema (validates args)', () => {
    const { schema, mode } = siteToolSchema(echo().inputSchema);
    expect(mode).toBe('converted');
    expect(schema.safeParse({ text: 'hi' }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
  });

  it.each([[{}], [{ type: 'string' }], [{ type: 'object', properties: { a: { $ref: '#/nope' } } }]])(
    'falls back to a permissive object for %j',
    (s) => {
      const { schema, mode } = siteToolSchema(s);
      expect(mode).toBe('permissive');
      expect(schema.parse({ any: 1 })).toEqual({ any: 1 });
    },
  );
});

describe('schema complexity guard', () => {
  /** n chained $defs, each referencing the next twice: exponential if expanded. */
  const fanOut = (n: number): Record<string, unknown> => {
    const defs: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) {
      defs[`d${i}`] = i === n - 1 ? { type: 'string' } : { type: 'object', properties: { a: { $ref: `#/$defs/d${i + 1}` }, b: { $ref: `#/$defs/d${i + 1}` } } };
    }
    return { type: 'object', properties: { x: { $ref: '#/$defs/d0' } }, $defs: defs };
  };

  it('a fan-out $defs chain (n=30) goes permissive quickly, without zod', () => {
    // The guard runs first in siteToolSchema; failing it means zod is never called.
    expect(schemaWithinBudget(fanOut(30))).toBe(false);
    const t0 = performance.now();
    const { mode } = siteToolSchema(fanOut(30));
    expect(performance.now() - t0).toBeLessThan(100);
    expect(mode).toBe('permissive');
  });

  it('refuses references and oversized schemas, accepts ordinary ones', () => {
    expect(schemaWithinBudget({ type: 'object', properties: { a: { $ref: '#/x' } } })).toBe(false);
    expect(schemaWithinBudget({ definitions: {} })).toBe(false);
    const big = { type: 'object', properties: Object.fromEntries(Array.from({ length: 2100 }, (_, i) => [`p${i}`, { type: 'string' }])) };
    expect(schemaWithinBudget(big)).toBe(false);
    expect(siteToolSchema(big).mode).toBe('permissive');
    expect(schemaWithinBudget(echo().inputSchema)).toBe(true);
  });
});

describe('toMcpResult', () => {
  it('a result becomes text (strings as-is, else JSON); an error outcome an MCP error result', () => {
    expect(toMcpResult({ ok: true, result: 'a' })).toEqual({ content: [{ type: 'text', text: 'a' }] });
    expect(toMcpResult({ ok: true, result: { b: 1 } })).toEqual({ content: [{ type: 'text', text: '{"b":1}' }] });
    expect(toMcpResult({ ok: false, error: { code: 'tool_declined', message: 'no' } })).toEqual({
      content: [{ type: 'text', text: 'tool_declined: no' }],
      isError: true,
    });
  });
});

describe('siteToolHandler', () => {
  it('calls callSiteTool with the tool name and maps its outcome', async () => {
    const call = vi.fn(ok);
    await expect(siteToolHandler('echo_text', call)({ text: 'hi' })).resolves.toEqual({ content: [{ type: 'text', text: '{"text":"hi"}' }] });
    expect(call).toHaveBeenCalledWith('echo_text', { text: 'hi' });
  });

  it('a rejected call (the run was aborted) becomes an MCP error result', async () => {
    await expect(siteToolHandler('echo_text', () => Promise.reject(new Error('the run was aborted')))({})).resolves.toEqual({
      content: [{ type: 'text', text: 'Tool echo_text failed: the run was aborted' }],
      isError: true,
    });
  });
});

describe('siteMcpServer', () => {
  it('builds the in-process site server and lists the full names', () => {
    const s = siteMcpServer([echo(), echo({ name: 'delete_page', requiresConfirmation: true })], ok);
    expect(s.config).toMatchObject({ type: 'sdk', name: 'site' });
    expect([...s.names]).toEqual(['mcp__site__echo_text', 'mcp__site__delete_page']);
  });

  it('the listed input schema keeps required (guards the ZodObject cast)', async () => {
    const s = siteMcpServer([echo()], ok);
    // Internal MCP server API: the handler Claude Code's tools/list request reaches.
    const server = (s.config.instance as unknown as { server: { _requestHandlers: Map<string, (r: unknown, x: unknown) => Promise<{ tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }>> } }).server;
    const list = await server._requestHandlers.get('tools/list')!({ method: 'tools/list', params: {} }, {});
    const listed = list.tools.find((t) => t.name === 'echo_text')!.inputSchema;
    expect(listed).toMatchObject({ type: 'object', properties: { text: { type: 'string' } }, required: ['text'] });
  });

  it.each(['Bash', 'Read', 'mcp__x__y', 'a__b', 'bad-name', '', 'x'.repeat(49)])('rejects tool name %j', (name) => {
    expect(() => siteMcpServer([echo({ name })], ok)).toThrow(/invalid site tool name/);
  });

  it('rejects duplicate names', () => {
    expect(() => siteMcpServer([echo(), echo()], ok)).toThrow(/duplicate site tool/);
  });
});
