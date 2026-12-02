import type { ContentBlock, PlanEntry, SessionUpdate, StopReason, ToolCallContent, ToolCallUpdate, UsageUpdate } from '@agentclientprotocol/sdk';
import { MAX_EXTENSIONS_BYTES, type ApprovalRequest, type ErrorCode, type Extensions, type RuntimeEvent, type ToolKind } from '@uncage/protocol';
import type { AcpToolKind } from './tiers.js';

/** The MCP server name the site tools are declared under (collision-unlikely with an agent's own servers). */
export const SITE_SERVER = 'uncage_site';
/** How agents usually name a tool of the site server (`mcp__uncage_site__<tool>`). */
export const SITE_TOOL_PREFIX = `mcp__${SITE_SERVER}__`;

export const runFailed = (code: ErrorCode, message: string): RuntimeEvent => ({ type: 'run.ended', outcome: 'failed', error: { code, message } });

/**
 * `event` with `extensions`, or, when they are larger than `MAX_EXTENSIONS_BYTES` as JSON, a
 * `warning` and the event without them.
 */
export function withExtensions(event: RuntimeEvent, extensions: Extensions | null | undefined): RuntimeEvent[] {
  if (!extensions || Object.keys(extensions).length === 0) return [event];
  let json: string;
  try {
    json = JSON.stringify(extensions);
  } catch {
    return [{ type: 'warning', code: 'extensions_dropped', message: `native data that is not JSON was dropped from a ${event.type} event` }, event];
  }
  const bytes = new TextEncoder().encode(json).length;
  if (bytes <= MAX_EXTENSIONS_BYTES) return [{ ...event, extensions: JSON.parse(json) as Extensions }];
  return [{ type: 'warning', code: 'extensions_dropped', message: `native data of ${bytes} bytes was dropped from a ${event.type} event` }, event];
}

/**
 * ACP tool kind → neutral kind: `read`/`search` read; `edit`/`delete`/`move` edit; `execute`
 * shell; `fetch` network; a site tool site; anything else other.
 */
export function toolKind(kind: AcpToolKind | null | undefined, site = false): ToolKind {
  if (site) return 'site';
  switch (kind) {
    case 'read':
    case 'search':
      return 'read';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'execute':
      return 'shell';
    case 'fetch':
      return 'network';
    default:
      return 'other';
  }
}

/** What the mapper remembers about a tool call (approvals use it when the request omits fields). */
export interface KnownTool {
  title: string;
  kind?: AcpToolKind | null;
  input?: unknown;
  site: boolean;
}

const STOP_WARNINGS: Partial<Record<StopReason, string>> = {
  max_tokens: 'The agent stopped because it reached its token limit.',
  max_turn_requests: 'The agent stopped because it reached its limit of model requests for one turn.',
  refusal: 'The agent refused to continue.',
};

function blockText(b: ContentBlock): string | undefined {
  if (b.type === 'text') return b.text;
  if (b.type === 'resource_link') return b.uri;
  if (b.type === 'resource') return 'text' in b.resource ? b.resource.text : b.resource.uri;
  return undefined;
}

const lines = (s: string): string[] => {
  const out = s.split('\n');
  if (out.at(-1) === '') out.pop();
  return out;
};

/** Text of the content blocks; diffs as the path and a -/+ summary; terminals are ignored. */
export function toolOutput(content: ToolCallContent[] | null | undefined): string | undefined {
  if (!content) return undefined;
  const parts = content.flatMap((c): string[] => {
    if (c.type === 'content') {
      const t = blockText(c.content);
      return t === undefined ? [] : [t];
    }
    if (c.type === 'diff') {
      const removed = c.oldText ? lines(c.oldText).map((l) => `-${l}`) : [];
      const added = lines(c.newText).map((l) => `+${l}`);
      return [[c.path, ...removed, ...added].join('\n')];
    }
    return [];
  });
  return parts.length ? parts.join('\n') : undefined;
}

const checklist = (entries: PlanEntry[]): string => entries.map((e) => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`).join('\n');

/**
 * The site tool a tool call is for, or undefined: its name or title is exactly
 * `mcp__uncage_site__<tool>` for one of the run's site tools (empty when the run configured no
 * site server), and its effective kind is unset or `other` (MCP calls are reported as `other`; a
 * call whose input carries a command counts as `execute`, see `effectiveKind`, so a tool that only
 * borrows a site tool's name is not it). A bare tool name is never enough: agents report
 * native tools (Claude Code's `Monitor`, `Skill`, …) as kind `other` under their bare names, and
 * site tool names are free strings.
 */
export function siteToolOf(
  call: Pick<ToolCallUpdate, 'kind' | 'title' | 'name' | 'rawInput'>,
  siteTools: ReadonlySet<string>,
  known?: Pick<KnownTool, 'kind' | 'title' | 'input'>,
): string | undefined {
  if (siteTools.size === 0) return undefined;
  const kind = effectiveKind(call.kind ?? known?.kind, call.rawInput !== undefined ? call.rawInput : known?.input);
  if (kind && kind !== 'other') return undefined;
  for (const n of [call.name, call.title, known?.title]) {
    if (typeof n === 'string' && n.startsWith(SITE_TOOL_PREFIX) && siteTools.has(n.slice(SITE_TOOL_PREFIX.length))) return n.slice(SITE_TOOL_PREFIX.length);
  }
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** The command a tool's input carries (`command` as a string or an argv array), if any. */
export function commandOf(input: unknown): string | undefined {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  return Array.isArray(raw.command) ? str(raw.command.filter((x) => typeof x === 'string').join(' ')) : str(raw.command);
}

/**
 * The ACP kind Uncage applies its rules to: the reported kind, except that an unset or `other`
 * kind whose input carries a command counts as `execute` (Claude Code's `Monitor` runs a shell
 * command but is reported as `other`).
 */
export function effectiveKind(kind: AcpToolKind | null | undefined, input: unknown): AcpToolKind | null | undefined {
  return (!kind || kind === 'other') && commandOf(input) !== undefined ? 'execute' : kind;
}

export interface AcpMapper {
  update(u: SessionUpdate): RuntimeEvent[];
  /** Closes the open message and plan step, then maps the stop reason (`cancelled`: nothing more). */
  finish(stop: StopReason): RuntimeEvent[];
  /** Closes the open message and plan step (e.g. before a failure). */
  flush(): RuntimeEvent[];
  /** Uncage rejected this tool: its failure is reported as `declined`. */
  markDeclined(toolCallId: string): void;
  tool(toolCallId: string): KnownTool | undefined;
  /** Starts a tool first seen in a permission request. */
  ensureTool(call: ToolCallUpdate): RuntimeEvent[];
  /** The last `usage_update` (for `run.ended` extensions). */
  readonly usage: Omit<UsageUpdate, '_meta'> | undefined;
}

interface ToolState extends KnownTool {
  done: boolean;
  output?: string;
}

/**
 * ACP `session/update` → runtime events, for one turn. A message opens with `message.started` at
 * its first chunk and ends (`message.completed`) at the next non-message update or the end of the
 * turn. A `plan` is one synthetic "Plan" step, open while plan updates follow each other. Thoughts,
 * user chunks, commands, mode/config updates, notices and compaction are dropped; usage is kept for
 * `run.ended`. A chunk's or tool call's `_meta` goes into the event's `extensions`.
 */
export function createAcpMapper(o: { newId: () => string; siteTools?: ReadonlySet<string> }): AcpMapper {
  const siteTools = o.siteTools ?? new Set<string>();
  let message: { id: string; native?: string; text: string } | undefined;
  const usedMessageIds = new Set<string>();
  const tools = new Map<string, ToolState>();
  const declined = new Set<string>();
  let plan: { id: string; open: boolean; output: string } | undefined;
  let usage: Omit<UsageUpdate, '_meta'> | undefined;

  const closeMessage = (): RuntimeEvent[] => {
    if (!message) return [];
    const done: RuntimeEvent = { type: 'message.completed', messageId: message.id, text: message.text };
    message = undefined;
    return [done];
  };

  const closePlan = (): RuntimeEvent[] => {
    if (!plan?.open) return [];
    plan.open = false;
    return [{ type: 'tool.completed', toolId: plan.id, output: plan.output }];
  };

  const close = (): RuntimeEvent[] => [...closeMessage(), ...closePlan()];

  function startTool(u: ToolCallUpdate): RuntimeEvent[] {
    const title = u.title || u.name || 'Tool';
    const siteTool = siteToolOf(u, siteTools);
    const kind = siteTool === undefined ? effectiveKind(u.kind, u.rawInput) : u.kind;
    const state: ToolState = { title, kind, input: u.rawInput, site: siteTool !== undefined, done: false };
    tools.set(u.toolCallId, state);
    const started: RuntimeEvent = {
      type: 'tool.started',
      toolId: u.toolCallId,
      name: siteTool ?? title,
      kind: toolKind(kind, siteTool !== undefined),
      title,
      ...(u.rawInput !== undefined && u.rawInput !== null && { input: u.rawInput }),
    };
    return withExtensions(started, u._meta);
  }

  function updateTool(u: ToolCallUpdate): RuntimeEvent[] {
    const state = tools.get(u.toolCallId);
    if (!state || state.done) return [];
    if (u.title) state.title = u.title;
    if (u.kind) state.kind = u.kind;
    if (u.rawInput !== undefined) state.input = u.rawInput;
    const output = toolOutput(u.content);
    if (output !== undefined) state.output = output;
    if (u.status === 'completed') {
      state.done = true;
      return [{ type: 'tool.completed', toolId: u.toolCallId, ...(state.output !== undefined && { output: state.output }) }];
    }
    if (u.status === 'failed') {
      state.done = true;
      const isDeclined = declined.has(u.toolCallId);
      return [
        {
          type: 'tool.failed',
          toolId: u.toolCallId,
          error: state.output ?? (isDeclined ? 'Declined' : 'Tool failed'),
          ...(isDeclined && { declined: true }),
        },
      ];
    }
    return output !== undefined ? [{ type: 'tool.updated', toolId: u.toolCallId, output, replace: true }] : [];
  }

  /** A tool call or update: starts the tool when unknown, then applies the rest as an update. */
  function toolEvent(u: ToolCallUpdate): RuntimeEvent[] {
    const events = close();
    if (!tools.has(u.toolCallId)) events.push(...startTool(u));
    events.push(...updateTool(u));
    return events;
  }

  return {
    get usage() {
      return usage;
    },
    update(u) {
      switch (u.sessionUpdate) {
        case 'agent_message_chunk': {
          if (u.content.type !== 'text') return [];
          const events = closePlan();
          const native = u.messageId ?? undefined;
          if (message && native !== undefined && message.native !== native) events.push(...closeMessage());
          if (!message) {
            const id = native !== undefined && !usedMessageIds.has(native) ? native : o.newId();
            usedMessageIds.add(id);
            message = { id, native, text: '' };
            events.push({ type: 'message.started', messageId: id });
          }
          message.text += u.content.text;
          events.push(...withExtensions({ type: 'message.delta', messageId: message.id, text: u.content.text }, u._meta));
          return events;
        }
        case 'tool_call':
        case 'tool_call_update':
          return toolEvent(u);
        case 'plan': {
          const output = checklist(u.entries);
          if (!plan?.open) {
            // A plan revised after its step closed starts a new step: a step never completes twice.
            plan = { id: `plan_${o.newId()}`, open: true, output };
            return [...closeMessage(), { type: 'tool.started', toolId: plan.id, name: 'Plan', kind: 'other', title: 'Plan' }];
          }
          plan.output = output;
          return [...closeMessage(), { type: 'tool.updated', toolId: plan.id, output, replace: true }];
        }
        case 'usage_update':
          usage = { used: u.used, size: u.size, ...(u.cost != null && { cost: u.cost }) };
          return [];
        default:
          // agent_thought_chunk, user_message_chunk, available_commands_update, current_mode_update, …
          return [];
      }
    },
    finish(stop) {
      const events = close();
      if (stop === 'cancelled') return events;
      const warning = STOP_WARNINGS[stop];
      if (warning) events.push({ type: 'warning', code: `acp_${stop}`, message: warning });
      return [...events, ...withExtensions({ type: 'run.ended', outcome: 'completed' }, usage && { usage })];
    },
    flush: close,
    markDeclined(id) {
      declined.add(id);
    },
    tool(id) {
      const t = tools.get(id);
      return t && { title: t.title, kind: t.kind, input: t.input, site: t.site };
    },
    ensureTool(call) {
      if (tools.has(call.toolCallId)) return [];
      return [...close(), ...startTool(call)];
    },
  };
}

/**
 * The approval the host is asked for a `session/request_permission` tool call: the title, and
 * whatever command, path or URL the agent sent (an opaque `other` tool with a command is shown and
 * ruled on as a shell command).
 */
export function approvalRequest(call: ToolCallUpdate, known: KnownTool | undefined): ApprovalRequest {
  const input = call.rawInput !== undefined ? call.rawInput : known?.input;
  const acpKind = call.kind ?? known?.kind;
  const kind = toolKind(effectiveKind(acpKind, input));
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const command = commandOf(input);
  const path = call.locations?.[0]?.path ?? str(raw.path) ?? str(raw.file_path) ?? str(raw.filePath) ?? str(raw.notebook_path);
  const url = str(raw.url);
  const description = str(raw.description);
  return {
    toolId: call.toolCallId,
    kind,
    title: call.title || known?.title || call.name || 'Tool',
    ...(command !== undefined && { command }),
    ...(path !== undefined && kind !== 'shell' && { path }),
    ...((url ?? description) !== undefined && { description: url ?? description }),
    ...((acpKind || call.name) && { extensions: { ...(acpKind && { acpKind }), ...(call.name && { name: call.name }) } }),
  };
}
