import { MAX_EXTENSIONS_BYTES, type ErrorCode, type Extensions, type RuntimeEvent } from '@uncage/protocol';
import {
  NOTIFY,
  type AgentMessageDeltaNotification,
  type CodexErrorInfo,
  type CommandExecutionOutputDeltaNotification,
  type ErrorNotification,
  type ItemCompletedNotification,
  type ItemStartedNotification,
  type OtherItem,
  type ThreadItem,
  type ThreadTokenUsage,
  type ThreadTokenUsageUpdatedNotification,
  type TurnCompletedNotification,
} from './protocol.js';

/**
 * The `config.mcp_servers` key of the run's site MCP server. Not `site`: with a shared
 * `CODEX_HOME` the user's own servers are loaded too, and one of them could be named `site`.
 */
export const SITE_SERVER = 'uncage_site';
export const DECLINED_ERROR = 'declined';
/** At most this many distinct unmapped item types / notification methods are counted. */
const MAX_UNMAPPED_KEYS = 32;

export const runFailed = (code: ErrorCode, message: string): RuntimeEvent => ({ type: 'run.ended', outcome: 'failed', error: { code, message } });

/**
 * `event` with `extensions`, or, when they are larger than `MAX_EXTENSIONS_BYTES` as JSON, a
 * `warning` and the event without them.
 */
export function withExtensions(event: RuntimeEvent, extensions: Extensions): RuntimeEvent[] {
  if (Object.keys(extensions).length === 0) return [event];
  const bytes = new TextEncoder().encode(JSON.stringify(extensions)).length;
  if (bytes <= MAX_EXTENSIONS_BYTES) return [{ ...event, extensions }];
  return [{ type: 'warning', code: 'extensions_dropped', message: `native data of ${bytes} bytes was dropped from a ${event.type} event` }, event];
}

/** A turn error that means the login is missing or rejected: `unauthorized`, or an HTTP 401. */
export function isAuthError(info: CodexErrorInfo | null | undefined): boolean {
  if (info === 'unauthorized') return true;
  if (typeof info !== 'object' || info === null) return false;
  return Object.values(info).some((v) => (v as { httpStatusCode?: unknown } | null)?.httpStatusCode === 401);
}

/** Codex's answer to a `thread/resume` of a thread it does not have. */
export const isResumeNotFound = (message: string): boolean => /no rollout found for thread id|^thread not found:/i.test(message);

type Item<T extends ThreadItem['type']> = Extract<ThreadItem, { type: T }>;
type Tool = { name: string; kind: 'shell' | 'edit' | 'site' | 'mcp'; title: string; input?: unknown; startedAt: number };

const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

const MAPPED_ITEMS = new Set(['agentMessage', 'commandExecution', 'fileChange', 'mcpToolCall']);

/** The neutral tool an item is, or undefined for items that are not tools. */
function describeTool(item: ThreadItem | OtherItem, siteServer: string | null): Omit<Tool, 'startedAt'> | undefined {
  switch (item.type) {
    case 'commandExecution': {
      const i = item as Item<'commandExecution'>;
      return { name: 'shell', kind: 'shell', title: i.command || 'Run a command' };
    }
    case 'fileChange': {
      const paths = ((item as Item<'fileChange'>).changes ?? []).map((c) => c.path);
      return { name: 'edit', kind: 'edit', title: paths[0] ?? 'Edit files', input: { paths } };
    }
    case 'mcpToolCall': {
      const i = item as Item<'mcpToolCall'>;
      return i.server === siteServer
        ? { name: i.tool, kind: 'site', title: i.tool, input: i.arguments }
        : { name: `${i.server}.${i.tool}`, kind: 'mcp', title: `${i.server}.${i.tool}`, input: i.arguments };
    }
    default:
      return undefined;
  }
}

function mcpText(i: Item<'mcpToolCall'>): string | undefined {
  const text = (i.result?.content ?? [])
    .flatMap((b) => {
      const block = b as { type?: unknown; text?: unknown } | null;
      return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
    })
    .join('\n');
  return nonEmpty(text);
}

export type MapperOptions = {
  /** The MCP server whose tool calls are site tools; null when the run configured none. Default `SITE_SERVER`. */
  siteServer?: string | null;
  /** Whether the run was cancelled: an `interrupted` turn then ends with no event. */
  cancelled?: () => boolean;
};

export interface CodexMapper {
  /** The run's thread: notifications of other threads (subagents) are ignored. */
  threadId: string | undefined;
  /** The run's turn: `turn/completed` of another turn is ignored. */
  turnId: string | undefined;
  /** Maps one server notification; a `run.ended` is always last. */
  notification(method: string, params: unknown): RuntimeEvent[];
  /** The tool an item started as, if it did. */
  tool(itemId: string): { kind: Tool['kind']; title: string; input?: unknown } | undefined;
  /** Completes any message still open. */
  flush(): RuntimeEvent[];
}

/**
 * The stateful notification → RuntimeEvent mapper of one run. Agent messages stream as
 * `message.started` (on the first text) + `message.delta` and complete with `item/completed`
 * (text the deltas missed is streamed first). Command executions, file changes and MCP tool calls
 * become tools; every other item and notification is counted (by type / method) into the
 * `run.ended` extensions, next to the last token usage.
 */
export function createMapper(o: MapperOptions = {}): CodexMapper {
  const siteServer = o.siteServer === undefined ? SITE_SERVER : o.siteServer;
  const describe = (item: ThreadItem | OtherItem) => describeTool(item, siteServer);
  const messages = new Map<string, { text: string; started: boolean }>();
  const tools = new Map<string, Tool>();
  let usage: ThreadTokenUsage | undefined;
  const unmapped = { items: {} as Record<string, number>, notifications: {} as Record<string, number> };

  const count = (bucket: Record<string, number>, key: string): void => {
    if (key in bucket || Object.keys(bucket).length < MAX_UNMAPPED_KEYS) bucket[key] = (bucket[key] ?? 0) + 1;
  };

  const completeMessage = (id: string, finalText?: string): RuntimeEvent[] => {
    const m = messages.get(id) ?? { text: '', started: false };
    messages.delete(id);
    const out: RuntimeEvent[] = [];
    // The completed item is authoritative: stream whatever the deltas missed.
    if (finalText !== undefined && finalText.length > m.text.length && finalText.startsWith(m.text)) {
      if (!m.started) out.push({ type: 'message.started', messageId: id });
      m.started = true;
      out.push({ type: 'message.delta', messageId: id, text: finalText.slice(m.text.length) });
      m.text = finalText;
    }
    if (m.started) out.push({ type: 'message.completed', messageId: id, text: m.text });
    return out;
  };

  const flush = (): RuntimeEvent[] => [...messages.keys()].flatMap((id) => completeMessage(id));

  const startTool = (item: ThreadItem | OtherItem): RuntimeEvent[] => {
    const tool = describe(item);
    if (!tool || tools.has(item.id)) return [];
    tools.set(item.id, { ...tool, startedAt: Date.now() });
    return [
      { type: 'tool.started', toolId: item.id, name: tool.name, kind: tool.kind, title: tool.title, ...(tool.input !== undefined && { input: tool.input }) },
    ];
  };

  const finishTool = (item: ThreadItem | OtherItem): RuntimeEvent[] => {
    if (!describe(item)) return [];
    const started = startTool(item);
    const toolId = item.id;
    const elapsed = Date.now() - (tools.get(toolId)?.startedAt ?? Date.now());
    const status = (item as { status?: unknown }).status;
    if (status === 'declined') return [...started, { type: 'tool.failed', toolId, error: DECLINED_ERROR, declined: true }];
    let done: RuntimeEvent;
    if (item.type === 'commandExecution') {
      const i = item as Item<'commandExecution'>;
      const output = nonEmpty(i.aggregatedOutput);
      done =
        status === 'failed'
          ? { type: 'tool.failed', toolId, error: `exit ${i.exitCode ?? 'unknown'}` }
          : { type: 'tool.completed', toolId, ...(output !== undefined && { output }), durationMs: i.durationMs ?? elapsed };
    } else if (item.type === 'mcpToolCall') {
      const i = item as Item<'mcpToolCall'>;
      const output = mcpText(i);
      done =
        status === 'failed'
          ? { type: 'tool.failed', toolId, error: i.error?.message || output || 'The MCP tool call failed' }
          : { type: 'tool.completed', toolId, ...(output !== undefined && { output }), durationMs: i.durationMs ?? elapsed };
    } else {
      done = status === 'failed' ? { type: 'tool.failed', toolId, error: 'Applying the file change failed' } : { type: 'tool.completed', toolId, durationMs: elapsed };
    }
    return [...started, done];
  };

  const ended = (turn: TurnCompletedNotification['turn']): RuntimeEvent[] => {
    const out = flush();
    const extensions: Extensions = {
      ...(usage && { usage }),
      ...((Object.keys(unmapped.items).length > 0 || Object.keys(unmapped.notifications).length > 0) && { unmapped }),
    };
    if (turn.status === 'completed') return [...out, ...withExtensions({ type: 'run.ended', outcome: 'completed' }, extensions)];
    if (turn.status === 'interrupted') {
      // Our own cancel: the run ends without an event. Otherwise Codex stopped by itself.
      if (o.cancelled?.()) return out;
      return [...out, ...withExtensions(runFailed('runtime_error', turn.error?.message || 'Codex interrupted the turn'), extensions)];
    }
    const info = turn.error?.codexErrorInfo ?? null;
    const code: ErrorCode = isAuthError(info) ? 'auth_required' : 'runtime_error';
    const message = turn.error?.message || (code === 'auth_required' ? 'Codex is not logged in' : 'The Codex turn failed');
    return [...out, ...withExtensions(runFailed(code, message), { ...extensions, ...(info !== null && { codexErrorInfo: info }) })];
  };

  const mapper: CodexMapper = {
    threadId: undefined,
    turnId: undefined,
    flush,
    tool(itemId) {
      const t = tools.get(itemId);
      return t && { kind: t.kind, title: t.title, ...(t.input !== undefined && { input: t.input }) };
    },
    notification(method, params) {
      const p = (params ?? {}) as { threadId?: unknown };
      if (mapper.threadId !== undefined && typeof p.threadId === 'string' && p.threadId !== mapper.threadId) return [];
      switch (method) {
        case NOTIFY.itemStarted: {
          const { item } = params as ItemStartedNotification;
          if (!MAPPED_ITEMS.has(item.type)) {
            count(unmapped.items, String(item.type));
            return [];
          }
          if (item.type === 'agentMessage') {
            // Codex streams one message at a time; a new one means the previous never completed.
            const flushed = flush();
            messages.set(item.id, { text: '', started: false });
            return flushed;
          }
          return startTool(item);
        }
        case NOTIFY.agentMessageDelta: {
          const { itemId, delta } = params as AgentMessageDeltaNotification;
          if (typeof delta !== 'string' || delta === '') return [];
          const out: RuntimeEvent[] = [];
          let m = messages.get(itemId);
          if (!m) {
            out.push(...flush());
            m = { text: '', started: false };
            messages.set(itemId, m);
          }
          // message.started waits for the first text so empty messages emit nothing.
          if (!m.started) out.push({ type: 'message.started', messageId: itemId });
          m.started = true;
          m.text += delta;
          out.push({ type: 'message.delta', messageId: itemId, text: delta });
          return out;
        }
        case NOTIFY.commandOutputDelta: {
          const { itemId, delta } = params as CommandExecutionOutputDeltaNotification;
          return typeof delta === 'string' && delta !== '' ? [{ type: 'tool.updated', toolId: itemId, output: delta }] : [];
        }
        case NOTIFY.itemCompleted: {
          const { item } = params as ItemCompletedNotification;
          if (item.type === 'agentMessage') return completeMessage(item.id, (item as Item<'agentMessage'>).text);
          if (!MAPPED_ITEMS.has(item.type)) return [];
          return finishTool(item);
        }
        case NOTIFY.tokenUsageUpdated: {
          usage = (params as ThreadTokenUsageUpdatedNotification).tokenUsage;
          return [];
        }
        case NOTIFY.error: {
          // A missing or rejected login never heals by retrying, but Codex retries it (live, 0.170.0:
          // ten 401s over ~20 s before the turn fails): end the run at the first one.
          const { error, turnId } = params as ErrorNotification;
          if (!isAuthError(error?.codexErrorInfo) || (mapper.turnId !== undefined && turnId !== mapper.turnId)) {
            count(unmapped.notifications, method);
            return [];
          }
          // Its `message` is a retry notice ("Reconnecting... 2/5"); `additionalDetails` says why.
          return ended({ id: turnId, status: 'failed', error: { ...error, message: error.additionalDetails || error.message } });
        }
        case NOTIFY.turnCompleted: {
          const { turn } = params as TurnCompletedNotification;
          if (mapper.turnId !== undefined && turn.id !== mapper.turnId) return [];
          return ended(turn);
        }
        default:
          count(unmapped.notifications, method);
          return [];
      }
    },
  };
  return mapper;
}
