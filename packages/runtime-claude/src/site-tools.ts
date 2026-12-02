import {
  createSdkMcpServer,
  tool,
  type AnyZodRawShape,
  type McpSdkServerConfigWithInstance,
  type SdkMcpToolDefinition,
} from '@anthropic-ai/claude-agent-sdk';
import type { SiteToolOutcome, ToolDescriptor } from '@uncage/protocol';
import { z } from 'zod';

/** In-process MCP server carrying the site's tools; Claude Code names them `mcp__site__<name>`. */
export const SITE_MCP_SERVER = 'site';
export const SITE_TOOL_PREFIX = `mcp__${SITE_MCP_SERVER}__`;
export const siteToolFullName = (name: string): string => `${SITE_TOOL_PREFIX}${name}`;

/** A site tool name: lowercase, no `__` (reserved for `mcp__server__tool`), so it can never shadow another tool. */
const SITE_TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
export const isSiteToolName = (name: string): boolean => SITE_TOOL_NAME.test(name) && !name.includes('__');

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;
type ObjectSchema = z.ZodObject;

/** Most JSON Schema nodes (objects + arrays) a site tool schema may have before it goes permissive. */
export const SCHEMA_NODE_BUDGET = 2000;
const REF_KEYS = new Set(['$ref', '$defs', 'definitions', '$dynamicRef', '$recursiveRef']);

/**
 * Cheap pre-check, run before zod ever sees the schema: references can fan out exponentially in
 * zod's (synchronous) conversion, so any `$ref`/`$defs` is refused, and so is a schema with more
 * than SCHEMA_NODE_BUDGET nodes.
 */
export function schemaWithinBudget(schema: unknown): boolean {
  const stack: unknown[] = [schema];
  let nodes = 0;
  while (stack.length > 0) {
    const v = stack.pop();
    if (v === null || typeof v !== 'object') continue;
    if (++nodes > SCHEMA_NODE_BUDGET) return false;
    if (Array.isArray(v)) {
      for (const x of v) stack.push(x);
      continue;
    }
    for (const [k, x] of Object.entries(v)) {
      if (REF_KEYS.has(k)) return false;
      stack.push(x);
    }
  }
  return true;
}

/**
 * JSON Schema → zod for the SDK's `tool()` (zod 4 `z.fromJSONSchema`; the MCP server validates
 * arguments against it). Anything that is not an object schema, uses references, is too large, or
 * that zod cannot convert both ways, becomes a permissive object; the hub validates those itself.
 */
export function siteToolSchema(jsonSchema: unknown): { schema: ObjectSchema; mode: 'converted' | 'permissive' } {
  if (jsonSchema === null || typeof jsonSchema !== 'object' || Array.isArray(jsonSchema) || !schemaWithinBudget(jsonSchema)) {
    return { schema: z.looseObject({}), mode: 'permissive' };
  }
  try {
    const s = z.fromJSONSchema(jsonSchema as Parameters<typeof z.fromJSONSchema>[0]);
    if (s instanceof z.ZodObject) {
      // The SDK leaves out (with only a warning) a tool whose schema can't go back to JSON Schema.
      z.toJSONSchema(s, { io: 'input' });
      return { schema: s, mode: 'converted' };
    }
  } catch {
    // fall through
  }
  return { schema: z.looseObject({}), mode: 'permissive' };
}

/** A site tool outcome as an MCP tool result: the result as text (strings as-is, else JSON), or an error result. */
export function toMcpResult(r: SiteToolOutcome): CallToolResult {
  if (!r.ok) return { content: [{ type: 'text', text: `${r.error.code}: ${r.error.message}` }], isError: true };
  const text = typeof r.result === 'string' ? r.result : (JSON.stringify(r.result) ?? 'null');
  return { content: [{ type: 'text', text }] };
}

export type CallSiteTool = (name: string, input: unknown) => Promise<SiteToolOutcome>;

/** A failing call (the run was cancelled, the host rejected) becomes an MCP error result, never a crash. */
export function siteToolHandler(name: string, call: CallSiteTool): (args: unknown) => Promise<CallToolResult> {
  return async (args) => {
    try {
      return toMcpResult(await call(name, args));
    } catch (err) {
      return { content: [{ type: 'text', text: `Tool ${name} failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
  };
}

/**
 * The in-process `site` MCP server: every offered tool calls `call` (the run context's
 * `callSiteTool`: guard, audit and the hub's confirmation happen there). Throws on an invalid or
 * duplicate name. Returns the server config and the full tool names it serves.
 */
export function siteMcpServer(tools: ToolDescriptor[], call: CallSiteTool): { config: McpSdkServerConfigWithInstance; names: Set<string> } {
  const names = new Set<string>();
  for (const t of tools) {
    if (!isSiteToolName(t.name)) throw new Error(`invalid site tool name: ${JSON.stringify(t.name)}`);
    const full = siteToolFullName(t.name);
    if (names.has(full)) throw new Error(`duplicate site tool: ${t.name}`);
    names.add(full);
  }
  // The full ZodObject is passed where the type says raw shape: the MCP server's registerTool
  // accepts zod 4 object schemas (and keeps required/additionalProperties).
  const definitions: SdkMcpToolDefinition[] = tools.map((t) =>
    tool(
      t.name,
      t.description,
      siteToolSchema(t.inputSchema).schema as unknown as AnyZodRawShape,
      siteToolHandler(t.name, call),
      t.requiresConfirmation ? { annotations: { destructiveHint: true } } : undefined,
    ),
  );
  return { config: createSdkMcpServer({ name: SITE_MCP_SERVER, tools: definitions, alwaysLoad: true }), names };
}
