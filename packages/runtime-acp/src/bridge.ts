import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { McpCapabilities, McpServer } from '@agentclientprotocol/sdk';
import type { SiteMcpEndpoint } from '@uncage/protocol';
import { SITE_SERVER } from './map.js';

/** The env var that carries the site MCP server's bearer token to the stdio bridge (never in argv). */
export const SITE_TOKEN_ENV = 'UNCAGE_SITE_MCP_TOKEN';

/**
 * The stdio → HTTP bridge script (`mcp-stdio-bridge.js`), next to the bundle in `dist/`; from
 * `src/` (tests) the built copy in `../dist/`.
 */
export const bridgePath: string = (() => {
  const local = fileURLToPath(new URL('./mcp-stdio-bridge.js', import.meta.url));
  return existsSync(local) ? local : fileURLToPath(new URL('../dist/mcp-stdio-bridge.js', import.meta.url));
})();

/**
 * How the agent reaches the run's site MCP server, declared in `mcpServers` as `uncage_site`:
 * `http` with the bearer token in a header when the agent supports HTTP MCP (`auto` +
 * `mcpCapabilities.http`, or forced `http`); otherwise the bundled stdio bridge (which every ACP
 * agent must accept), started by the agent as `node <bridge> <url>` with the token in its env.
 */
export function siteMcpServer(endpoint: SiteMcpEndpoint, caps: McpCapabilities | null | undefined, mode: 'auto' | 'http' | 'stdio', node = process.execPath): McpServer {
  if (mode === 'http' || (mode === 'auto' && caps?.http === true)) {
    return { type: 'http', name: SITE_SERVER, url: endpoint.url, headers: [{ name: 'Authorization', value: `Bearer ${endpoint.token}` }] };
  }
  return { name: SITE_SERVER, command: node, args: [bridgePath, endpoint.url], env: [{ name: SITE_TOKEN_ENV, value: endpoint.token }] };
}
