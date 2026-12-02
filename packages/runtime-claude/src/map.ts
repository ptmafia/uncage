import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { MAX_EXTENSIONS_BYTES, type ErrorCode, type Extensions, type RuntimeEvent, type ToolKind } from '@uncage/protocol';
import { SITE_TOOL_PREFIX } from './site-tools.js';

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);
const NETWORK_TOOLS = new Set(['WebFetch', 'WebSearch']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/** `assistant.error` values that mean Claude Code has no usable login. */
const AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'cloud_credential_error']);

/** How Claude Code reports a `resume` session id it doesn't have (CLI 2.1 / SDK 0.3). */
const RESUME_MISSING = /No conversation found with session ID/i;
export const isResumeFailure = (message: string): boolean => RESUME_MISSING.test(message);

/** What a Claude Code tool touches. */
export function claudeKind(name: string): ToolKind {
  if (SHELL_TOOLS.has(name)) return 'shell';
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (READ_TOOLS.has(name)) return 'read';
  if (NETWORK_TOOLS.has(name)) return 'network';
  if (name.startsWith(SITE_TOOL_PREFIX)) return 'site';
  if (name.startsWith('mcp__')) return 'mcp';
  return 'other';
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** A short title for a tool call: the command (80 chars), the file, or the tool name. */
export function toolTitle(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  if (SHELL_TOOLS.has(name)) return str(i.command)?.slice(0, 80) ?? name;
  if (EDIT_TOOLS.has(name) || READ_TOOLS.has(name)) return str(i.file_path) ?? str(i.notebook_path) ?? str(i.pattern) ?? name;
  if (name.startsWith(SITE_TOOL_PREFIX)) return name.slice(SITE_TOOL_PREFIX.length);
  return name;
}

/** tool_result content is a string or an array of content blocks; keep the text parts. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((b: { type?: unknown; text?: unknown }) => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : [])).join('\n');
}

export const runFailed = (code: ErrorCode, message: string): RuntimeEvent => ({ type: 'run.ended', outcome: 'failed', error: { code, message } });

/**
 * `event` with `extensions`, or, when they are larger than `MAX_EXTENSIONS_BYTES` as JSON, a
 * `warning` and the event without them.
 */
export function withExtensions(event: RuntimeEvent, extensions: Extensions): RuntimeEvent[] {
  const bytes = new TextEncoder().encode(JSON.stringify(extensions)).length;
  if (bytes <= MAX_EXTENSIONS_BYTES) return [{ ...event, extensions }];
  return [{ type: 'warning', code: 'extensions_dropped', message: `native data of ${bytes} bytes was dropped from a ${event.type} event` }, event];
}

export type MapperOptions = {
  /** The tool ids the adapter denied (`canUseTool`): their failed results are `declined`. */
  denied?: ReadonlySet<string>;
  /** The run resumes a native session: a missing conversation is `native_session_lost`. */
  resuming?: boolean;
};

/**
 * Builds the stateful SDKMessage → RuntimeEvent mapper of one run. Text streams as
 * `message.started` (on the first text) + `message.delta`, completed at `message_stop`; an
 * assistant text that was never streamed (a synthetic "Not logged in") becomes started +
 * completed. Thinking, status, hook and other system messages are dropped.
 */
export function createMapper(o: MapperOptions = {}): (m: SDKMessage) => RuntimeEvent[] {
  const denied = o.denied ?? new Set<string>();
  let sessionEmitted = false;
  let current: { id: string; text: string; started: boolean } | undefined;
  const seenMessages = new Set<string>();
  const toolStarts = new Map<string, number>();
  let assistantError: string | undefined;

  const completeCurrent = (): RuntimeEvent[] => {
    const done = current;
    current = undefined;
    return done?.started ? [{ type: 'message.completed', messageId: done.id, text: done.text }] : [];
  };

  return (m) => {
    switch (m.type) {
      case 'system': {
        if (m.subtype !== 'init' || sessionEmitted) return [];
        sessionEmitted = true;
        return [{ type: 'session.ref', ref: m.session_id }];
      }

      case 'stream_event': {
        // Subagent streams would interleave with the main message; their tool calls still arrive as assistant/user messages.
        if (m.parent_tool_use_id !== null) return [];
        const e = m.event;
        if (e.type === 'message_start') {
          // A retried request can start a new message before the previous one stopped: flush it.
          const flushed = completeCurrent();
          current = { id: e.message.id, text: '', started: false };
          seenMessages.add(e.message.id);
          return flushed;
        }
        if (e.type === 'content_block_delta' && e.delta.type === 'text_delta' && current) {
          // message.started waits for the first text so tool-only / thinking-only turns emit nothing.
          const started: RuntimeEvent[] = current.started ? [] : [{ type: 'message.started', messageId: current.id }];
          current.started = true;
          current.text += e.delta.text;
          return [...started, { type: 'message.delta', messageId: current.id, text: e.delta.text }];
        }
        if (e.type === 'message_stop') return completeCurrent();
        return [];
      }

      case 'assistant': {
        if (m.error) assistantError = m.error;
        const out: RuntimeEvent[] = [];
        const id = m.message.id;
        // Synthetic messages (e.g. "Not logged in") are never streamed; surface their text once.
        if (m.parent_tool_use_id === null && !seenMessages.has(id)) {
          seenMessages.add(id);
          const text = m.message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
          if (text !== '') out.push({ type: 'message.started', messageId: id }, { type: 'message.completed', messageId: id, text });
        }
        for (const b of m.message.content) {
          if (b.type !== 'tool_use') continue;
          toolStarts.set(b.id, Date.now());
          const kind = claudeKind(b.name);
          out.push({
            type: 'tool.started',
            toolId: b.id,
            name: kind === 'site' ? b.name.slice(SITE_TOOL_PREFIX.length) : b.name,
            kind,
            title: toolTitle(b.name, b.input),
            input: b.input,
          });
        }
        return out;
      }

      case 'user': {
        const content = m.message.content;
        if (typeof content === 'string') return [];
        const out: RuntimeEvent[] = [];
        for (const b of content) {
          if (b.type !== 'tool_result') continue;
          const toolId = b.tool_use_id;
          const output = resultText(b.content);
          const started = toolStarts.get(toolId);
          toolStarts.delete(toolId);
          if (b.is_error) {
            // Only a tool the adapter denied itself counts as declined.
            out.push({ type: 'tool.failed', toolId, error: output, ...(denied.has(toolId) && { declined: true }) });
          } else {
            out.push({
              type: 'tool.completed',
              toolId,
              ...(output !== '' && { output }),
              ...(started !== undefined && { durationMs: Date.now() - started }),
            });
          }
        }
        return out;
      }

      case 'result': {
        const flushed = completeCurrent();
        const extensions = { usage: m.usage, totalCostUsd: m.total_cost_usd, numTurns: m.num_turns };
        if (m.subtype === 'success' && !m.is_error) return [...flushed, ...withExtensions({ type: 'run.ended', outcome: 'completed' }, extensions)];
        const message = (m.subtype === 'success' ? m.result : m.errors.join('; ')) || 'Claude Code reported an error';
        const code: ErrorCode =
          assistantError !== undefined && AUTH_ERRORS.has(assistantError)
            ? 'auth_required'
            : o.resuming && isResumeFailure(message)
              ? 'native_session_lost'
              : 'runtime_error';
        return [...flushed, ...withExtensions(runFailed(code, message), extensions)];
      }

      default:
        return [];
    }
  };
}
