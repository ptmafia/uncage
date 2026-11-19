import {
  activeRun,
  UncageProvider,
  UncageStoreContext,
  useMachines,
  useSession,
  useSessions,
  useUncageStore,
  type RunPermission,
  type StoreAdapters,
  type StoreState,
  type UncageClient,
  type UncageStore,
} from '@uncage/react';
import { webAdapters } from '@uncage/react/web';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import { ChatControllerContext, cx, UncageUIProvider, useUi, type ChatComponents, type ChatController, type DraftFile, type NewSessionDraft } from '../context.js';
import type { Locale } from '../i18n.js';
import { BypassBanner } from './BypassBanner.js';
import { Composer as DefaultComposer } from './Composer.js';
import { ConnectionBanner } from './ConnectionBanner.js';
import { ConversationHeader } from './ConversationHeader.js';
import { EmptyState as DefaultEmptyState } from './EmptyState.js';
import { MessageList } from './MessageList.js';
import { RunStatusBar } from './RunStatusBar.js';
import { pickRuntime } from './RuntimeSelector.js';
import { SessionSidebar } from './SessionSidebar.js';

export interface AgentChatProps {
  /**
   * The hub client. With it the chat makes its own store (web adapters unless `adapters` is
   * given); without it, it must be inside `<UncageProvider>`.
   */
  client?: UncageClient;
  /** Platform adapters for the chat's own store (default: `webAdapters()`). */
  adapters?: StoreAdapters;
  /** Open this session (and follow changes of the prop). */
  sessionId?: string;
  /** Called when the open session changes (`undefined`: a new session is being started). */
  onSessionChange?(sessionId: string | undefined): void;
  /** The computer new sessions start on (default: the first online one). */
  machineId?: string;
  /** Runtime preselected for new sessions (default: the computer's first available one). */
  defaultRuntime?: string;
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
  /** Replace any of the default building blocks. */
  components?: Partial<ChatComponents>;
  className?: string;
}

/** How often the chat refreshes computer status (online, runtimes). */
const MACHINES_POLL_MS = 5000;
/** How long the first send waits for the computer to confirm a new session. */
const SESSION_READY_MS = 60_000;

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

/** Resolves true once the session is `ready` (its computer confirmed it), false if it failed or took too long. */
function waitReady(store: UncageStore, id: string): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      unsubscribe();
      clearTimeout(timer);
      resolve(ok);
    };
    const check = () => {
      const st = statusOf(store.getState(), id);
      if (st === 'ready') finish(true);
      else if (st === 'failed') finish(false);
    };
    const unsubscribe = store.subscribe(check);
    const timer = setTimeout(() => finish(false), SESSION_READY_MS);
    check();
  });
}

let draftIds = 0;

/**
 * The composer of a session that does not exist yet. Text, files and settings stay here until the
 * first send; then the session is created on `machineId` / `runtimeId`, the text and files move to
 * its composer at once (the files start uploading), and once the computer confirms the session the
 * model / effort / permission are applied and the prompt is sent.
 */
function useNewSessionDraft(machineId: string | undefined, runtimeId: string | undefined): NewSessionDraft {
  const store = useUncageStore();
  const [text, setText] = useState('');
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [model, setModel] = useState<string>();
  const [effort, setEffort] = useState<string>();
  const [permission, setPermission] = useState<RunPermission>();
  const [committing, setCommitting] = useState(false);
  const busy = useRef(false);
  const filesRef = useRef(files);
  filesRef.current = files;
  useEffect(() => () => filesRef.current.forEach((f) => f.previewUri && URL.revokeObjectURL(f.previewUri)), []);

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
        setFiles((fs) => [
          ...fs,
          ...picked.map((file) => ({
            localId: `draft_${++draftIds}`,
            file,
            ...(file.type.startsWith('image/') && typeof URL.createObjectURL === 'function' ? { previewUri: URL.createObjectURL(file) } : {}),
          })),
        ]),
      removeFile: (localId) =>
        setFiles((fs) => {
          const gone = fs.find((f) => f.localId === localId);
          if (gone?.previewUri) URL.revokeObjectURL(gone.previewUri);
          return fs.filter((f) => f.localId !== localId);
        }),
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
          let id: string;
          try {
            id = (await store.actions.createSession({ machineId, runtime: runtimeId })).id;
          } catch {
            return false; // In the store's lastError (the banner shows it); the draft is kept.
          }
          // The prompt and files move to the new session's composer at once.
          const picked = files;
          store.actions.setDraft(id, prompt);
          if (permission) store.actions.setPermission(id, permission);
          setText('');
          setFiles([]);
          if (picked.length > 0) {
            void store.actions.addFiles(
              id,
              picked.map((f) => f.file),
            );
            picked.forEach((f) => f.previewUri && URL.revokeObjectURL(f.previewUri));
          }
          if (!(await waitReady(store, id))) return false;
          if (model !== undefined) await store.actions.updateSettings(id, { model });
          if (effort !== undefined) await store.actions.updateSettings(id, { effort });
          return await store.actions.send(id);
        } finally {
          busy.current = false;
          setCommitting(false);
        }
      },
    }),
    [store, text, files, model, effort, permission, committing, machineId, runtimeId],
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
  starterPrompts: string[];
}

function ChatLayout({ sidebar, theme, className, sessionId: wanted, onSessionChange, machineId: preferredMachine, defaultRuntime, starterPrompts }: LayoutProps): JSX.Element {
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
  const newDraft = useNewSessionDraft(machine?.id, runtimeId);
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
      background,
    }),
    [open, machine, runtimeId, starterPrompts, store, newDraft, background],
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

/** `client` given: the chat's own store; else the surrounding `<UncageProvider>`'s. */
function WithStore({ client, adapters, children }: { client?: UncageClient; adapters?: StoreAdapters; children: JSX.Element }): JSX.Element {
  const outer = useContext(UncageStoreContext);
  const [own] = useState(() => (client ? { client, adapters: adapters ?? webAdapters() } : undefined));
  if (own) {
    return (
      <UncageProvider client={own.client} adapters={own.adapters}>
        {children}
      </UncageProvider>
    );
  }
  if (!outer) throw new Error('<AgentChat> needs a `client` prop or an enclosing <UncageProvider>.');
  return children;
}

/**
 * The default Uncage chat: session sidebar, conversation column (max 720px) and a pinned
 * Claude Code–style composer, styled after Kumi. Import `@uncage/react-ui/styles.css` once.
 * Pass `client` (an `@uncage/client`), or render it inside `<UncageProvider>`.
 */
export function AgentChat({
  client,
  adapters,
  sessionId,
  onSessionChange,
  machineId,
  defaultRuntime,
  locale = 'en',
  theme = 'auto',
  sidebar = true,
  starterPrompts,
  showTools = true,
  components,
  className,
}: AgentChatProps): JSX.Element {
  return (
    <WithStore {...(client ? { client } : {})} {...(adapters ? { adapters } : {})}>
      <UncageUIProvider locale={locale} showTools={showTools} {...(components ? { components } : {})}>
        <ChatLayout
          sidebar={sidebar}
          theme={theme}
          starterPrompts={starterPrompts ?? NO_PROMPTS}
          {...(sessionId !== undefined ? { sessionId } : {})}
          {...(onSessionChange ? { onSessionChange } : {})}
          {...(machineId !== undefined ? { machineId } : {})}
          {...(defaultRuntime !== undefined ? { defaultRuntime } : {})}
          {...(className !== undefined ? { className } : {})}
        />
      </UncageUIProvider>
    </WithStore>
  );
}
