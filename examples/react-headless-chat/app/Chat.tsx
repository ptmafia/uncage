'use client';

import {
  UncageProvider,
  useApprovals,
  useMachines,
  useSession,
  useSessions,
  useStoreSelector,
  useUncageError,
  useUncageStore,
  type ApprovalItem,
  type RunPermission,
  type SessionItem,
  type StoreState,
  type UncageStore,
} from '@uncage/react';
import { webAdapters } from '@uncage/react/web';
import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';

const RUN_LABEL: Record<string, string> = {
  queued: 'Starting…',
  running: 'Working…',
  completed: 'Done',
  failed: 'That did not work; you can send it again.',
  cancelled: 'Stopped.',
  incomplete: 'Interrupted (the computer stopped the run); you can send it again.',
};
const PERMISSION_LABEL: Record<RunPermission, string> = { read: 'Read only', write: 'Edit files', grant: 'Full access' };

/** Where the command, path or host an approval is about is, when the runtime named it. */
function approvalTarget(detail: unknown): string | undefined {
  if (!detail || typeof detail !== 'object') return undefined;
  const d = detail as Record<string, unknown>;
  for (const k of ['command', 'path', 'host', 'url']) if (typeof d[k] === 'string') return d[k] as string;
  return undefined;
}

function Approval({ approval, sessionId }: { approval: ApprovalItem; sessionId: string }) {
  const { decide, deciding } = useApprovals(sessionId);
  if (approval.state !== 'pending') {
    const text = approval.state === 'allow' ? 'Allowed' : approval.state === 'deny' ? 'Denied' : approval.state === 'expired' ? 'Expired' : approval.state;
    return (
      <p className="approval-line" data-state={approval.state}>
        {text}: {approval.title}
      </p>
    );
  }
  const busy = deciding[approval.id] !== undefined;
  const target = approvalTarget(approval.detail);
  return (
    <section className="approval-card" aria-label={`Approve: ${approval.title}`}>
      <strong>{approval.title}</strong>
      {target && <pre>{target}</pre>}
      <div className="approval-actions">
        <button type="button" disabled={busy} onClick={() => void decide(approval.id, 'deny')}>
          Deny
        </button>
        <button type="button" className="primary" disabled={busy} onClick={() => void decide(approval.id, 'allow')}>
          Allow once
        </button>
      </div>
    </section>
  );
}

function Item({ item, sessionId }: { item: SessionItem; sessionId: string }) {
  switch (item.kind) {
    case 'user':
      return <div className="msg-user">{item.text}</div>;
    case 'assistant':
      return (
        <div className="msg-assistant" data-streaming={item.streaming || undefined}>
          {item.text}
        </div>
      );
    case 'tool':
      return (
        <p className="tool" data-status={item.status}>
          {item.title ?? item.name} · {item.status}
        </p>
      );
    case 'approval':
      return <Approval approval={item} sessionId={sessionId} />;
    default:
      return null;
  }
}

const statusOf = (s: StoreState, id: string) => s.live[id]?.session?.status ?? s.sessions.find((x) => x.id === id)?.status;

/** Resolves once the new session's computer confirmed it (`ready`), or with what stopped it. */
function waitReady(store: UncageStore, id: string, ms = 60_000): Promise<'ready' | 'failed' | 'timeout'> {
  return new Promise((resolve) => {
    let unsubscribe: () => void = () => undefined;
    // eslint-disable-next-line prefer-const -- assigned after `finish`, which clears it
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: 'ready' | 'failed' | 'timeout') => {
      clearTimeout(timer);
      unsubscribe();
      resolve(outcome);
    };
    const check = () => {
      const st = statusOf(store.getState(), id);
      if (st === 'ready') finish('ready');
      else if (st === 'failed') finish('failed');
    };
    unsubscribe = store.subscribe(check);
    timer = setTimeout(() => finish('timeout'), ms);
    check();
  });
}

/** A complete chat built only from `@uncage/react` hooks, with its own markup and plain CSS. */
function Chat() {
  const store = useUncageStore();
  const { machines } = useMachines({ poll: 5000 });
  const { sessions, current, select, create } = useSessions();
  const { items, activeRun, runs } = useSession(current);
  const { error, dismiss } = useUncageError();
  const composerError = useStoreSelector((s) => (current ? s.composers[current]?.error : undefined));
  const maxPermission = useStoreSelector((s) => s.site?.manifest.maxPermission);
  const [text, setText] = useState('');
  const [permission, setPermission] = useState<RunPermission>('write');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();

  useEffect(() => {
    void store.actions.loadSite();
  }, [store]);

  const machine = machines.find((m) => m.online);
  const runtime = machine?.runtimes?.find((r) => r.available);
  const permissions = (['read', 'write', 'grant'] as const).filter((p, i, all) => !maxPermission || i <= all.indexOf(maxPermission));
  const lastRun = runs[runs.length - 1];
  const canSend = !busy && !activeRun && text.trim() !== '' && (current !== undefined || runtime !== undefined);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!canSend) return;
    setBusy(true);
    setNote(undefined);
    try {
      let id = current;
      if (!id) {
        // A new conversation: its computer confirms the session before the first message runs.
        const s = await create({ machineId: machine!.id, runtime: runtime!.id });
        id = s.id;
        select(id);
        const ready = await waitReady(store, id);
        if (ready !== 'ready') {
          setNote(ready === 'failed' ? 'Your computer could not start this conversation.' : 'Your computer did not answer in time.');
          return;
        }
      }
      store.actions.setDraft(id, text.trim());
      store.actions.setPermission(id, permission);
      if (await store.actions.send(id)) setText('');
    } catch {
      // Shown below from the store's lastError.
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void submit();
  };

  const shown = composerError ?? error;
  return (
    <div className="layout">
      <nav className="sessions" aria-label="Conversations">
        <button type="button" onClick={() => select(undefined)}>
          New chat
        </button>
        {[...sessions].reverse().map((s) => (
          <button key={s.id} type="button" aria-current={s.id === current ? 'true' : undefined} onClick={() => select(s.id)}>
            {s.title ?? `${s.runtime} · ${new Date(s.createdAt).toLocaleTimeString()}`}
          </button>
        ))}
      </nav>
      <main className="chat">
        <header>
          <h1>Uncage headless chat</h1>
          <span className="muted">
            {machine ? `${machine.name} · ${runtime?.displayName ?? runtime?.id ?? 'no runtime available'}` : 'No computer online. Run: uncage serve'}
          </span>
        </header>

        <div className="timeline" role="log" aria-label="Conversation">
          {current && items.map((item) => <Item key={`${item.kind}:${item.id}`} item={item} sessionId={current} />)}
        </div>

        {lastRun && RUN_LABEL[lastRun.state] && (
          <p className="run-status" data-state={lastRun.state} role="status">
            {RUN_LABEL[lastRun.state]}
          </p>
        )}
        {note && <p className="error">{note}</p>}
        {shown && (
          <div className="error" role="alert">
            {shown.message}
            <button type="button" onClick={dismiss}>
              Dismiss
            </button>
          </div>
        )}

        <form className="composer" onSubmit={(e) => void submit(e)}>
          <textarea aria-label="Message" rows={2} placeholder="Ask your computer… (Enter sends)" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} />
          <select aria-label="Permission" value={permission} onChange={(e) => setPermission(e.target.value as RunPermission)}>
            {permissions.map((p) => (
              <option key={p} value={p}>
                {PERMISSION_LABEL[p]}
              </option>
            ))}
          </select>
          {activeRun ? (
            <button type="button" onClick={() => current && void store.actions.stop(current)}>
              Stop
            </button>
          ) : (
            <button type="submit" className="primary" disabled={!canSend}>
              Send
            </button>
          )}
        </form>
      </main>
    </div>
  );
}

/** The hub, through this app's proxy route (`app/uncage/[...path]/route.ts`), which adds the token. */
export function App() {
  return (
    <UncageProvider baseUrl="/uncage" adapters={webAdapters()}>
      <Chat />
    </UncageProvider>
  );
}
