import { activeRun, useStoreSelector, type StoreState } from '@uncage/react';
import { useMemo, type JSX } from 'react';
import { useChatController, useUi } from '../context.js';
import { Popover } from './composer/Popover.js';

/** The background sessions that still have an active run, and whether one waits for an approval. */
function runningOf(s: StoreState, ids: string[]): Array<{ id: string; title?: string; waiting: boolean }> {
  return ids.flatMap((id) => {
    const live = s.live[id];
    const run = live ? activeRun(live) : undefined;
    if (!live || !run) return [];
    const title = s.sessions.find((x) => x.id === id)?.title ?? live.session?.title;
    const waiting = live.items.some((i) => i.kind === 'approval' && i.state === 'pending' && i.runId === run.id);
    return [{ id, ...(title ? { title } : {}), waiting }];
  });
}

/**
 * "N running" pill above the composer: sessions left while their run was going on (`<AgentChat>`
 * keeps following them until the run ends). Hidden at 0. Opens a list of them; choosing one opens it.
 */
export function RunningChip({ onSelect }: { onSelect(sessionId: string): void }): JSX.Element | null {
  const { t } = useUi();
  const { background } = useChatController();
  const live = useStoreSelector((s) => s.live);
  const sessions = useStoreSelector((s) => s.sessions);
  const running = useMemo(() => runningOf({ live, sessions } as StoreState, background), [live, sessions, background]);
  if (running.length === 0) return null;
  const label = t.runningCount(running.length);
  return (
    <Popover
      label={t.runningSessions}
      triggerLabel={label}
      triggerClassName="uc-running-chip"
      trigger={
        <>
          <span className="uc-running-dot" aria-hidden />
          <span>{label}</span>
        </>
      }
      itemRole="menuitem"
      items={running.map((r) => ({ id: r.id, label: r.title ?? t.untitled, description: r.waiting ? t.waitingState : t.running }))}
      onSelect={onSelect}
    />
  );
}
