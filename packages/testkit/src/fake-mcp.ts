import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/** How a scripted backend reaches the site MCP server. */
export type FakeMcpServer =
  | { type: 'http'; url: string; headers: Record<string, string> }
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> };

/** The outcome of one MCP `tools/call`, flattened to text. */
export type FakeMcpCall = { isError: boolean; text: string };

/**
 * Calls one tool on the site MCP server the way a real backend would (an MCP client over Streamable
 * HTTP, or over stdio for a bridge), then disconnects.
 */
export async function callMcpTool(server: FakeMcpServer, name: string, args: Record<string, unknown>): Promise<FakeMcpCall> {
  const mcp = new Client({ name: 'uncage-fake-backend', version: '1.0.0' });
  if (server.type === 'http') {
    await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
  } else {
    await mcp.connect(
      new StdioClientTransport({ command: server.command, args: server.args, env: { ...getDefaultEnvironment(), ...server.env }, stderr: 'ignore' }),
    );
  }
  try {
    const r = (await mcp.callTool({ name, arguments: args })) as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
    return { isError: r.isError === true, text: (r.content ?? []).map((c) => c.text ?? '').join('\n') };
  } finally {
    await mcp.close().catch(() => undefined);
  }
}
