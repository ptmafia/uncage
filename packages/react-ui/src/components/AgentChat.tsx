import {
  activeRun,
  useMachines,
  useSession,
  useSessions,
  useUncageStore,
  type RunPermission,
  type StoreAdapters,
  type StoreState,
  type UncageClient,
  type UncageClientError,
  type UncageStore,
} from '@uncage/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import { ChatControllerContext, cx, UncageUIProvider, useUi, type ChatComponents, type ChatController, type DraftFile, type NewSessionDraft, type SessionStart } from '../context.js';
import type { Locale } from '../i18n.js';
import { BypassBanner } from './BypassBanner.js';
import { Composer as DefaultComposer } from './Composer.js';
import { ConnectionBanner } from './ConnectionBanner.js';
import type { InstallCommands } from './ConnectMachine.js';
import { ConversationHeader } from './ConversationHeader.js';
import { EmptyState as DefaultEmptyState } from './EmptyState.js';
import { MessageList } from './MessageList.js';
import { RunStatusBar } from './RunStatusBar.js';
import { pickRuntime } from './RuntimeSelector.js';
import { SessionSidebar } from './SessionSidebar.js';
import { WithStore } from './with-store.js';

export interface AgentChatProps {
  /**
   * The hub client. With it the chat makes its own store (web adapters unless `adapters` is
   * given); without it, it must be inside `<UncageProvider>`.
   */
  client?: UncageClient;
  /** Platform adapters for the chat's own store (default: `webAdapters()`). */
  adapters?: StoreAdapters;
  /** Stable account ID for persisting drafts and the last session in the chat's own store. */
  userId?: string;
  /** Open this session (and follow changes of the prop). */
  sessionId?: string;
  /** Called when the open session changes (`undefined`: a new session is being started). */
  onSessionChange?(sessionId: string | undefined): void;
  /** The computer new sessions start on (default: the first online one). */
  machineId?: string;
  /** Runtime preselected for new sessions (default: the computer's first available one). */
  defaultRuntime?: string;
  /**
   * How long a new session's first send waits for its computer to confirm the session (default
   * 60 000 ms). After that the conversation says the message was not sent and offers Retry.
   */
  sessionStartTimeoutMs?: number;
  /** UI language (default `'en'`). */
  locale?: Locale;
  /** Sets `data-theme` on the root (default `'auto'`: follows the OS). */
  theme?: 'light' | 'dark' | 'auto';
  /** Show the session sidebar (default `true`). */
  sidebar?: boolean;
  /** Prompts offered on the empty state. */
  starterPrompts?: string[];
  /** Show tool steps between messages (default `true`). */
  showTools?: boolean;
  /**
   * The site's installer commands, shown in "Connect your computer" for a computer without the
   * Uncage CLI (the connect command `uncage connect <site>` is always shown).
   */
  install?: InstallCommands;
  /** Replace any of the default building blocks. */
  components?: Partial<ChatComponents>;
  className?: string;
}

/** How often the chat refreshes computer status (online, runtimes). */
const MACHINES_POLL_MS = 5000;
/** How long the first send waits for the computer to confirm a new session (default). */
const SESSION_START_TIMEOUT_MS = 60_000;

/** Keeps a scroll container pinned to the bottom while the user has not scrolled up. */
function useStickToBottom(deps: unknown[]) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const onScroll = useCallback(() => {
    const el = ref.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
    // Re-run whenever content that changes the height changes.
  }, deps);
  return { ref, onScroll };
}

const statusOf = (s: StoreState, id: string) => s.live[id]?.session?.status ?? s.sessions.find((x) => x.id === id)?.status;

/** Resolves when the computer answers, the timer expires or the chat closes. */
function waitReady(store: UncageStore, id: string, ms: number, signal: AbortSignal): Promise<'ready' | 'failed' | 'timeout' | undefined> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (outcome?: 'ready' | 'failed' | 'timeout') => {
      if (done) return;
      done = true;
      unsubscribe();
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(outcome);
    };
    const abort = () => finish();
    const check = () => {
      const st = statusOf(store.getState(), id);
      if (st === 'ready') finish('ready');
      else if (st === 'failed') finish('failed');
    };
    const unsubscribe = store.subscribe(check);
    const timer = setTimeout(() => finish('timeout'), ms);
    if (signal.aborted) abort();
    else {
      signal.addEventListener('abort', abort, { once: true });
      check();
    }
  });
}

let draftIds = 0;

/** Everything the first send of a new session carries, kept until it went out (for Retry). */
interface StartSpec {
  prompt: string;
  files: File[];
  model?: string;
  effort?: string;
  permission?: RunPermission;
  machineId: string;
  runtimeId: string;
}

interface StartRecord {
  spec: StartSpec;
  state: SessionStart['state'];
  error?: UncageClientError;
}

/**
 * First sends of new sessions: create the session, move the prompt, files and permission into its
 * composer, wait (up to `timeoutMs`) for the computer to confirm, apply model / effort, send.
 * Model / effort are applied as soon as the session is `ready`, whether or not the send is still
 * waiting. What did not go out stays as a record the conversation shows, with Retry.
 */
function useSessionStarts(timeoutMs: number) {
  const store = useUncageStore();
  const lifetime = useRef<AbortSignal>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller.signal;
    return () => controller.abort();
  }, [store]);
  const [records, setRecords] = useState<Record<string, StartRecord>>({});
  const recordsRef = useRef(records);
  recordsRef.current = records;
  /** Settings applied (or being applied) per session; a failed attempt is forgotten so it can be retried. */
  const applied = useRef(new Map<string, Promise<boolean>>());
  const busy = useRef(new Set<string>());
  /** Sessions whose settings were applied once on confirmation (a failure is retried only by Retry). */
  const autoApplied = useRef(new Set<string>());

  const update = useCallback((id: string, rec: StartRecord | undefined) => {
    const next = { ...recordsRef.current };
    if (rec) next[id] = rec;
    else delete next[id];
    recordsRef.current = next;
    setRecords(next);
  }, []);

  const applySettings = useCallback(
    (id: string, spec: StartSpec): Promise<boolean> => {
      const patch = { ...(spec.model !== undefined ? { model: spec.model } : {}), ...(spec.effort !== undefined ? { effort: spec.effort } : {}) };
      if (Object.keys(patch).length === 0) return Promise.resolve(true);
      let p = applied.current.get(id);
      if (!p) {
        p = store.actions.updateSettings(id, patch).then((ok) => {
          if (!ok) applied.current.delete(id);
          return ok;
        });
        applied.current.set(id, p);
      }
      return p;
    },
    [store],
  );

  // Model / effort go on as soon as the computer confirms, even after the send gave up waiting; a
  // run that started anyway (sent from the composer) ends the record.
  useEffect(
    () =>
      store.subscribe(() => {
        const s = store.getState();
        for (const [id, rec] of Object.entries(recordsRef.current)) {
          if ((s.live[id]?.runOrder.length ?? 0) > 0 && !busy.current.has(id)) {
            update(id, undefined);
            continue;
          }
          if (statusOf(s, id) === 'ready' && !autoApplied.current.has(id)) {
            autoApplied.current.add(id);
            void applySettings(id, rec.spec);
          }
        }
      }),
    [store, update, applySettings],
  );

  /** Waits for the session, applies the settings and sends; leaves a record when it could not. */
  const proceed = useCallback(
    async (id: string, spec: StartSpec): Promise<boolean> => {
      const signal = lifetime.current;
      if (!signal || signal.aborted || busy.current.has(id)) return false;
      busy.current.add(id);
      try {
        update(id, { spec, state: 'waiting' });
        const outcome = await waitReady(store, id, timeoutMs, signal);
        if (!outcome || signal.aborted) return false;
        if (outcome !== 'ready') {
          update(id, { spec, state: outcome });
          return false;
        }
        const settingsApplied = await applySettings(id, spec);
        if (signal.aborted) return false;
        if (!settingsApplied) {
          const error = store.getState().lastError;
          update(id, { spec, state: 'settings', ...(error ? { error } : {}) });
          return false;
        }
        // A retry sends the same prompt (the box is disabled until the session is ready, so it can
        // only have changed if the user emptied it).
        const composer = store.getState().composers[id];
        if (!composer?.draft.trim()) store.actions.setDraft(id, spec.prompt);
        const sent = await store.actions.send(id);
        // A refused send shows under the composer (composer.error), with the prompt kept in the box.
        if (!signal.aborted) update(id, undefined);
        return sent;
      } finally {
        busy.current.delete(id);
      }
    },
    [store, timeoutMs, update, applySettings],
  );

  const launch = useCallback(
    async (spec: StartSpec, onCreated?: () => void): Promise<boolean> => {
      const signal = lifetime.current;
      if (!signal || signal.aborted) return false;
      let id: string;
      try {
        id = (await store.actions.createSession({ machineId: spec.machineId, runtime: spec.runtimeId })).id;
      } catch {
        return false; // In the store's lastError (the banner shows it); the draft is kept.
      }
      if (signal.aborted) return false;
      update(id, { spec, state: 'waiting' });
      onCreated?.();
      store.actions.setDraft(id, spec.prompt);
      if (spec.permission) store.actions.setPermission(id, spec.permission);
      if (spec.files.length > 0) await store.actions.addFiles(id, spec.files);
      return !signal.aborted && proceed(id, spec);
    },
    [store, update, proceed],
  );

  const retry = useCallback(
    (id: string) => {
      const rec = recordsRef.current[id];
      const signal = lifetime.current;
      if (!rec || !signal || signal.aborted || busy.current.has(id)) return;
      if (statusOf(store.getState(), id) === 'failed') {
        // That session cannot start any more: a new one gets the same prompt, files and settings. This
        // one keeps them (and its Retry) until the new session exists and holds them in turn.
        busy.current.add(id);
        let created = false;
        void launch(rec.spec, () => {
          created = true;
          update(id, undefined);
          store.actions.setDraft(id, '');
          for (const a of store.getState().composers[id]?.attachments ?? []) store.actions.removeAttachment(id, a.localId);
        })
          .catch(() => false)
          .finally(() => {
            busy.current.delete(id);
            if (created || signal.aborted) return;
            const error = store.getState().lastError;
            update(id, { spec: rec.spec, state: 'failed', ...(error ? { error } : {}) });
          });
        return;
      }
      void proceed(id, rec.spec);
    },
    [store, update, launch, proceed],
  );

  const sessionStart = useCallback(
    (id: string | undefined): SessionStart | undefined => {
      const rec = id ? records[id] : undefined;
      if (!id || !rec) return undefined;
      return { sessionId: id, state: rec.state, ...(rec.error ? { error: rec.error } : {}), retry: () => retry(id) };
    },
    [records, retry],
  );

  return { launch, sessionStart };
}

/**
 * The composer of a session that does not exist yet. Text, files and settings stay here until the
 * first send; then `launch` creates the session on `machineId` / `runtimeId`, and the text and
 * files move to its composer at once (the files start uploading).
 */
function useNewSessionDraft(
  machineId: string | undefined,
  runtimeId: string | undefined,
  launch: (spec: StartSpec, onCreated?: () => void) => Promise<boolean>,
): NewSessionDraft {
  const [text, setText] = useState('');
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [model, setModel] = useState<string>();
  const [effort, setEffort] = useState<string>();
  const [permission, setPermission] = useState<RunPermission>();
  const [committing, setCommitting] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const filesRef = useRef(files);
  const saveFiles = useCallback((next: DraftFile[]) => {
    filesRef.current = next;
    setFiles(next);
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const f of filesRef.current) if (f.previewUri) URL.revokeObjectURL(f.previewUri);
    };
  }, []);

  // Settings chosen for one runtime do not carry over to another.
  useEffect(() => {
    setModel(undefined);
    setEffort(undefined);
  }, [machineId, runtimeId]);

  return useMemo<NewSessionDraft>(
    () => ({
      text,
      setText,
      files,
      addFiles: (picked) =>
        saveFiles([
          ...filesRef.current,
          ...picked.map((file) => ({
            localId: `draft_${++draftIds}`,
            file,
            ...(file.type.startsWith('image/') && typeof URL.createObjectURL === 'function' ? { previewUri: URL.createObjectURL(file) } : {}),
          })),
        ]),
      removeFile: (localId) => {
        const gone = filesRef.current.find((f) => f.localId === localId);
        if (gone?.previewUri) URL.revokeObjectURL(gone.previewUri);
        saveFiles(filesRef.current.filter((f) => f.localId !== localId));
      },
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(permission !== undefined ? { permission } : {}),
      setModel: (m) => setModel(m ?? undefined),
      setEffort: (e) => setEffort(e ?? undefined),
      setPermission,
      committing,
      async commit(override) {
        const prompt = override ?? text;
        if (busy.current || machineId === undefined || runtimeId === undefined || prompt.trim() === '') return false;
        busy.current = true;
        setCommitting(true);
        try {
          const picked = filesRef.current;
          return await launch(
            {
              prompt,
              files: picked.map((f) => f.file),
              ...(model !== undefined ? { model } : {}),
              ...(effort !== undefined ? { effort } : {}),
              ...(permission !== undefined ? { permission } : {}),
              machineId,
              runtimeId,
            },
            // The session exists: its composer takes the prompt and files, the draft empties.
            () => {
              setText('');
              saveFiles([]);
              for (const f of picked) if (f.previewUri) URL.revokeObjectURL(f.previewUri);
            },
          );
        } finally {
          busy.current = false;
          if (mounted.current) setCommitting(false);
        }
      },
    }),
    [text, files, model, effort, permission, committing, machineId, runtimeId, launch, saveFiles],
  );
}

/**
 * Keeps following sessions the user leaves while their run goes on (so the "N running" chip can
 * show them), until the run ends. A layout effect: it takes over the stream before the conversation
 * that was open lets go of it, so the stream is never closed in between.
 */
function useBackgroundRuns(current: string | undefined): string[] {
  const store = useUncageStore();
  const stops = useRef(new Map<string, () => void>());
  const previous = useRef<string | undefined>(undefined);
  const [ids, setIds] = useState<string[]>([]);
  useLayoutEffect(() => {
    const prev = previous.current;
    previous.current = current;
    const map = stops.current;
    if (current && map.has(current)) {
      map.get(current)!();
      map.delete(current);
    }
    if (prev && prev !== current && !map.has(prev)) {
      const live = store.getState().live[prev];
      if (live && activeRun(live)) map.set(prev, store.actions.watchSession(prev));
    }
    setIds([...map.keys()]);
  }, [store, current]);
  useEffect(
    () =>
      store.subscribe(() => {
        const map = stops.current;
        let changed = false;
        for (const [id, stop] of map) {
          const live = store.getState().live[id];
          if (!live || !activeRun(live)) {
            stop();
            map.delete(id);
            changed = true;
          }
        }
        if (changed) setIds([...map.keys()]);
      }),
    [store],
  );
  useEffect(
    () => () => {
      for (const stop of stops.current.values()) stop();
      stops.current.clear();
    },
    [],
  );
  return ids;
}

interface LayoutProps {
  sidebar: boolean;
  theme: string;
  className?: string;
  sessionId?: string;
  onSessionChange?(id: string | undefined): void;
  machineId?: string;
  defaultRuntime?: string;
  sessionStartTimeoutMs: number;
  starterPrompts: string[];
  install?: InstallCommands;
}

function ChatLayout({ sidebar, theme, className, sessionId: wanted, onSessionChange, machineId: preferredMachine, defaultRuntime, sessionStartTimeoutMs, starterPrompts, install }: LayoutProps): JSX.Element {
  const { locale, components } = useUi();
  const store = useUncageStore();
  const { machines } = useMachines({ poll: MACHINES_POLL_MS });
  const { sessions, loaded, current, select } = useSessions();

  // A controlled session id wins over the remembered one.
  useEffect(() => {
    if (wanted !== undefined) select(wanted);
  }, [wanted, select]);
  const onChange = useRef(onSessionChange);
  onChange.current = onSessionChange;
  const reported = useRef<string | undefined | null>(null);
  useEffect(() => {
    if (reported.current === current) return;
    reported.current = current;
    onChange.current?.(current);
  }, [current]);

  // A remembered session that no longer exists opens nothing.
  const open = current !== undefined && (!loaded || sessions.some((s) => s.id === current) || current === wanted) ? current : undefined;

  // The computer and runtime for new sessions.
  const [chosenMachine, setChosenMachine] = useState<string>();
  const [chosenRuntime, setChosenRuntime] = useState<string>();
  const machine =
    machines.find((m) => m.id === (chosenMachine ?? preferredMachine)) ?? machines.find((m) => m.online) ?? machines[0];
  const runtimeId = pickRuntime(machine?.runtimes, chosenRuntime ?? defaultRuntime);
  const starts = useSessionStarts(sessionStartTimeoutMs);
  const newDraft = useNewSessionDraft(machine?.id, runtimeId, starts.launch);
  const startOf = starts.sessionStart;
  const sessionStart = useMemo(() => startOf(open), [startOf, open]);
  const background = useBackgroundRuns(open);

  const controller = useMemo<ChatController>(
    () => ({
      ...(open ? { sessionId: open } : {}),
      ...(machine ? { machineId: machine.id } : {}),
      setMachineId: (id) => {
        setChosenMachine(id);
        setChosenRuntime(undefined);
      },
      ...(runtimeId ? { runtimeId } : {}),
      setRuntimeId: setChosenRuntime,
      starterPrompts,
      startNewSession: () => store.actions.selectSession(undefined),
      openSession: (id) => store.actions.selectSession(id),
      newDraft,
      ...(sessionStart ? { sessionStart } : {}),
      background,
      ...(install ? { install } : {}),
    }),
    [open, machine, runtimeId, starterPrompts, store, newDraft, sessionStart, background, install],
  );

  const { items, runs } = useSession(open);
  // Any content change (new item, streamed text, run status) keeps the view pinned.
  const scroll = useStickToBottom([items, runs, open]);
  const Composer = components.Composer ?? DefaultComposer;
  const EmptyState = components.EmptyState ?? DefaultEmptyState;

  return (
    <ChatControllerContext.Provider value={controller}>
      <div className={cx('uc-root', 'uc-chat', className)} data-theme={theme} lang={locale}>
        {sidebar && <SessionSidebar activeId={open} onSelect={controller.openSession} onNew={controller.startNewSession} />}
        <main className="uc-main">
          <ConversationHeader />
          <div className="uc-scroll" ref={scroll.ref} onScroll={scroll.onScroll}>
            <div className="uc-column">
              <div className="uc-top-banners">
                <BypassBanner />
                <ConnectionBanner />
              </div>
              {open ? <MessageList /> : <EmptyState />}
            </div>
          </div>
          <div className="uc-dock">
            <div className="uc-column">
              {open && <RunStatusBar />}
              <Composer />
            </div>
          </div>
        </main>
      </div>
    </ChatControllerContext.Provider>
  );
}

const NO_PROMPTS: string[] = [];

/**
 * The default Uncage chat: session sidebar, conversation column (max 720px) and a pinned
 * Claude Code–style composer, styled after Kumi. Import `@uncage/react-ui/styles.css` once.
 * Pass `client` (an `@uncage/client`), or render it inside `<UncageProvider>`.
 */
export function AgentChat({
  client,
  adapters,
  userId,
  sessionId,
  onSessionChange,
  machineId,
  defaultRuntime,
  sessionStartTimeoutMs = SESSION_START_TIMEOUT_MS,
  locale = 'en',
  theme = 'auto',
  sidebar = true,
  starterPrompts,
  showTools = true,
  components,
  install,
  className,
}: AgentChatProps): JSX.Element {
  return (
    <WithStore name="AgentChat" {...(client ? { client } : {})} {...(adapters ? { adapters } : {})} {...(userId !== undefined ? { userId } : {})}>
      <UncageUIProvider locale={locale} showTools={showTools} {...(components ? { components } : {})}>
        <ChatLayout
          sidebar={sidebar}
          theme={theme}
          starterPrompts={starterPrompts ?? NO_PROMPTS}
          sessionStartTimeoutMs={sessionStartTimeoutMs}
          {...(sessionId !== undefined ? { sessionId } : {})}
          {...(onSessionChange ? { onSessionChange } : {})}
          {...(machineId !== undefined ? { machineId } : {})}
          {...(defaultRuntime !== undefined ? { defaultRuntime } : {})}
          {...(install ? { install } : {})}
          {...(className !== undefined ? { className } : {})}
        />
      </UncageUIProvider>
    </WithStore>
  );
}
