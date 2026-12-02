import { useApprovals, useSession, type RunItem, type SessionItem, type ToolItem } from '@uncage/react';
import type { JSX } from 'react';
import { useChatController, useNow, useRuntimeInfo, useTarget, useUi, type SessionStart } from '../context.js';
import { errorText } from '../i18n.js';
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

/**
 * A new session's first send that has not gone out: "Waiting for <computer>…" while the computer
 * has not confirmed the session; why it was not sent, with Retry, once it gave up.
 */
function SessionStartNotice({ start }: { start: SessionStart }): JSX.Element {
  const { t } = useUi();
  const target = useTarget();
  const { machine } = useRuntimeInfo(target.machineId, target.runtimeId);
  const computer = machine?.name ?? t.machineLabel;
  if (start.state === 'waiting') {
    return (
      <div className="uc-start" data-state="waiting" role="status">
        <span className="uc-spinner" aria-hidden />
        <span>{t.startWaiting(computer)}</span>
      </div>
    );
  }
  const text =
    start.state === 'failed'
      ? start.error
        ? `${t.startFailed(computer)} ${errorText(t, start.error).message}`
        : t.startFailed(computer)
      : start.state === 'settings'
        ? t.startSettings(start.error ? errorText(t, start.error).message : '')
        : target.session?.status === 'ready'
          ? t.startLate(computer)
          : t.startTimeout(computer);
  return (
    <div className="uc-start" data-state={start.state} role="alert">
      <span className="uc-start-text">{text}</span>
      <button type="button" className="uc-btn uc-btn-secondary uc-btn-sm uc-start-retry" onClick={start.retry}>
        {t.retry}
      </button>
    </div>
  );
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
  const { sessionId, sessionStart } = useChatController();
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
      {sessionStart && sessionStart.sessionId === sessionId && <SessionStartNotice start={sessionStart} />}
    </div>
  );
}
