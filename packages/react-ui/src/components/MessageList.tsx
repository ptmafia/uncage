import { useApprovals, useSession, type RunItem, type SessionItem, type ToolItem } from '@uncage/react';
import type { JSX } from 'react';
import { useChatController, useNow, useUi } from '../context.js';
import { ApprovalCard as DefaultApprovalCard } from './ApprovalCard.js';
import { AssistantMessage as DefaultAssistantMessage, Byline } from './AssistantMessage.js';
import { ToolSteps as DefaultToolSteps } from './ToolSteps.js';
import { UserMessage as DefaultUserMessage } from './UserMessage.js';

const ACTIVE = new Set(['queued', 'running']);

/** "Thinking…" byline for the active run while nothing else shows that it is working. */
function ThinkingLine({ run }: { run: RunItem }): JSX.Element {
  const { t } = useUi();
  const now = useNow(true);
  const from = Date.parse(run.startedAt ?? run.queuedAt ?? '') || now;
  return <Byline live status={t.thinking} elapsed={t.elapsed(now - from)} />;
}

type Block = { kind: 'item'; item: SessionItem } | { kind: 'tools'; runId?: string; tools: ToolItem[] };

/** Consecutive tool steps of one run become one block. */
function blocks(items: SessionItem[]): Block[] {
  const out: Block[] = [];
  for (const item of items) {
    const last = out.at(-1);
    if (item.kind === 'tool') {
      if (last?.kind === 'tools' && last.runId === item.runId) last.tools.push(item);
      else out.push({ kind: 'tools', ...(item.runId !== undefined ? { runId: item.runId } : {}), tools: [item] });
    } else out.push({ kind: 'item', item });
  }
  return out;
}

/**
 * The conversation: user bubbles, assistant answers, tool steps between them and approval cards,
 * in event (`seq`) order. Uses `components` overrides from `<AgentChat>`.
 */
export function MessageList(): JSX.Element {
  const { t, showTools, components } = useUi();
  const { sessionId } = useChatController();
  const { items, runs, activeRun } = useSession(sessionId);
  const { pending } = useApprovals(sessionId);
  const UserMessage = components.UserMessage ?? DefaultUserMessage;
  const AssistantMessage = components.AssistantMessage ?? DefaultAssistantMessage;
  const ToolSteps = components.ToolSteps ?? DefaultToolSteps;
  const ApprovalCard = components.ApprovalCard ?? DefaultApprovalCard;
  const runState = (id: string | undefined) => (id ? runs.find((r) => r.id === id)?.state : undefined);

  const last = items.at(-1);
  const thinking =
    activeRun !== undefined &&
    !pending.some((a) => a.runId === activeRun.id) &&
    !(last?.kind === 'assistant' && last.streaming) &&
    !items.some((i) => i.kind === 'tool' && i.runId === activeRun.id && i.status === 'running');

  return (
    <div className="uc-messages" role="log" aria-live="polite" aria-label={t.messagesLabel}>
      {blocks(items).map((b) => {
        if (b.kind === 'tools') {
          if (!showTools) return null;
          const state = runState(b.runId);
          return <ToolSteps key={`tools:${b.tools[0]!.id}`} tools={b.tools} running={state !== undefined && ACTIVE.has(state)} />;
        }
        const item = b.item;
        if (item.kind === 'user') return <UserMessage key={`user:${item.id}`} message={item} />;
        if (item.kind === 'assistant') return <AssistantMessage key={`assistant:${item.id}`} message={item} />;
        if (item.kind === 'approval') return <ApprovalCard key={`approval:${item.id}`} approval={item} />;
        return null;
      })}
      {thinking && <ThinkingLine key={`thinking:${activeRun.id}`} run={activeRun} />}
    </div>
  );
}
