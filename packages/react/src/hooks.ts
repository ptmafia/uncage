import type { ConnectionState, CreateSessionRequest, MachineView, RunPermission, RuntimeView, SessionView, UncageClientError } from '@uncage/client';
import { RUN_PERMISSIONS } from '@uncage/protocol';
import { useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import { activeRun as findActiveRun } from './apply-event.js';
import { UncageStoreContext } from './context.js';
import { EMPTY_COMPOSER, type ApprovalItem, type ComposerAttachment, type RunItem, type SessionItem, type SessionState, type StoreState } from './state.js';
import type { UncageStore } from './store.js';

const EMPTY_ITEMS: SessionItem[] = [];
const EMPTY_RUNS: RunItem[] = [];

export function useUncageStore(): UncageStore {
  const store = useContext(UncageStoreContext);
  if (!store) throw new Error('Uncage hooks must be used inside <UncageProvider>.');
  return store;
}

/**
 * Subscribes to one slice of the store. The selector must return a value that is referentially
 * stable while the slice is unchanged (a stored field, not a freshly built object).
 */
export function useStoreSelector<T>(selector: (s: StoreState) => T): T {
  const store = useUncageStore();
  const get = () => selector(store.getState());
  return useSyncExternalStore(store.subscribe, get, get);
}

/** The user's computers. `poll` (ms) refreshes them while the app is visible; by default they load once. */
export function useMachines(o: { poll?: number } = {}): {
  machines: MachineView[];
  loading: boolean;
  loaded: boolean;
  refresh(): Promise<void>;
  revoke(id: string): Promise<boolean>;
} {
  const store = useUncageStore();
  const machines = useStoreSelector((s) => s.machines);
  const loading = useStoreSelector((s) => s.machinesLoading);
  const loaded = useStoreSelector((s) => s.machinesLoaded);
  const { poll } = o;
  useEffect(() => {
    if (poll !== undefined) return store.actions.watchMachines(poll);
    const s = store.getState();
    if (!s.machinesLoaded && !s.machinesLoading) void store.actions.loadMachines();
    return undefined;
  }, [store, poll]);
  return useMemo(
    () => ({ machines, loading, loaded, refresh: store.actions.loadMachines, revoke: store.actions.revokeMachine }),
    [machines, loading, loaded, store],
  );
}

export function useSessions(): {
  sessions: SessionView[];
  loading: boolean;
  loaded: boolean;
  /** The selected session id (restored from storage). */
  current?: string;
  select(id: string | undefined): void;
  create(r: CreateSessionRequest): Promise<SessionView>;
  refresh(): Promise<void>;
} {
  const store = useUncageStore();
  const sessions = useStoreSelector((s) => s.sessions);
  const loading = useStoreSelector((s) => s.sessionsLoading);
  const loaded = useStoreSelector((s) => s.sessionsLoaded);
  const current = useStoreSelector((s) => s.currentSessionId);
  useEffect(() => {
    const s = store.getState();
    if (!s.sessionsLoaded && !s.sessionsLoading) void store.actions.loadSessions();
  }, [store]);
  return useMemo(
    () => ({
      sessions,
      loading,
      loaded,
      ...(current ? { current } : {}),
      select: store.actions.selectSession,
      create: store.actions.createSession,
      refresh: store.actions.loadSessions,
    }),
    [sessions, loading, loaded, current, store],
  );
}

/** The listed view merged with what the session's events said since. */
function useSessionView(id: string | undefined): SessionView | undefined {
  const listed = useStoreSelector((s) => (id ? s.sessions.find((x) => x.id === id) : undefined));
  const fromEvents = useStoreSelector((s) => (id ? s.live[id]?.session : undefined));
  return useMemo(() => {
    if (!listed) return fromEvents && isFullSession(fromEvents) ? fromEvents : undefined;
    return fromEvents ? ({ ...listed, ...fromEvents } as SessionView) : listed;
  }, [listed, fromEvents]);
}

const isFullSession = (s: Partial<SessionView>): s is SessionView =>
  typeof s.machineId === 'string' && typeof s.runtime === 'string' && typeof s.status === 'string';

/**
 * Follows a session's event log while mounted (from `after=0`, then from the cursor): its runs and
 * its items (user messages, assistant messages, tool steps and approvals in `seq` order).
 */
export function useSession(id: string | undefined): {
  session?: SessionView;
  runs: RunItem[];
  items: SessionItem[];
  activeRun?: RunItem;
  connection: ConnectionState;
  error?: UncageClientError;
  lastWarning?: SessionState['lastWarning'];
  reconnect(): void;
} {
  const store = useUncageStore();
  useEffect(() => {
    if (!id) return undefined;
    const s = store.getState();
    if (!s.sessionsLoaded && !s.sessionsLoading) void store.actions.loadSessions();
    return store.actions.watchSession(id);
  }, [store, id]);
  const live = useStoreSelector((s) => (id ? s.live[id] : undefined));
  const session = useSessionView(id);
  const { runs, active } = useRuns(id);
  const reconnect = useCallback(() => {
    if (id) store.actions.reconnect(id);
  }, [store, id]);
  const items = live?.items ?? EMPTY_ITEMS;
  const connection = live?.connection ?? 'connecting';
  const error = live?.error;
  const lastWarning = live?.lastWarning;
  return useMemo(
    () => ({
      ...(session ? { session } : {}),
      runs,
      items,
      ...(active ? { activeRun: active } : {}),
      connection,
      ...(error ? { error } : {}),
      ...(lastWarning ? { lastWarning } : {}),
      reconnect,
    }),
    [session, runs, items, active, connection, error, lastWarning, reconnect],
  );
}

/** A session's runs in queue order and its active run; stable while no run changes. */
function useRuns(id: string | undefined): { runs: RunItem[]; active?: RunItem } {
  const byId = useStoreSelector((s) => (id ? s.live[id]?.runs : undefined));
  const order = useStoreSelector((s) => (id ? s.live[id]?.runOrder : undefined));
  return useMemo(() => {
    if (!byId || !order) return { runs: EMPTY_RUNS };
    const active = findActiveRun({ runs: byId, runOrder: order } as SessionState);
    return { runs: order.map((r) => byId[r]!), ...(active ? { active } : {}) };
  }, [byId, order]);
}

/** The runtime a session runs on, as its computer reports it (absent until machines load, or from an old agent). */
function useRuntime(session: SessionView | undefined): RuntimeView | undefined {
  const machines = useStoreSelector((s) => s.machines);
  return useMemo(
    () => (session ? machines.find((m) => m.id === session.machineId)?.runtimes?.find((r) => r.id === session.runtime) : undefined),
    [machines, session],
  );
}

export interface UseComposer {
  draft: string;
  setDraft(text: string): void;
  attachments: ComposerAttachment[];
  /** Files from the app's picker (`File`s on the web, `{ uri, name, type }` in React Native); uploaded at once. */
  addFiles(refs: unknown[]): Promise<void>;
  removeAttachment(localId: string): void;
  model?: string;
  effort?: string;
  /** The tier the next run asks for (the hub's default `write`, capped by the site, until set). */
  permission: RunPermission;
  /** Models / efforts the runtime offers (empty when its computer has not reported them). */
  models: Array<{ id: string; label: string }>;
  efforts: string[];
  /** Tiers up to the site's `maxPermission`. */
  permissions: RunPermission[];
  setModel(model: string | null): Promise<boolean>;
  setEffort(effort: string | null): Promise<boolean>;
  setPermission(p: RunPermission): void;
  send(): Promise<boolean>;
  stop(): Promise<boolean>;
  /** A non-empty draft, no run active, no upload running or failed, not already sending. */
  canSend: boolean;
  /** A run is active and can be stopped. */
  canStop: boolean;
  uploading: boolean;
  sending: boolean;
  error?: UncageClientError;
}

export function useComposer(sessionId: string | undefined): UseComposer {
  const store = useUncageStore();
  useEffect(() => {
    if (!sessionId) return;
    store.actions.loadDraft(sessionId);
    const s = store.getState();
    if (s.site === undefined) void store.actions.loadSite();
    if (!s.machinesLoaded && !s.machinesLoading) void store.actions.loadMachines();
  }, [store, sessionId]);
  const composer = useStoreSelector((s) => (sessionId ? s.composers[sessionId] : undefined)) ?? EMPTY_COMPOSER;
  const { active } = useRuns(sessionId);
  const maxPermission = useStoreSelector((s) => s.site?.manifest.maxPermission);
  const session = useSessionView(sessionId);
  const runtime = useRuntime(session);

  return useMemo(() => {
    const id = sessionId ?? '';
    const permissions = maxPermission ? RUN_PERMISSIONS.slice(0, RUN_PERMISSIONS.indexOf(maxPermission) + 1) : [...RUN_PERMISSIONS];
    const fallback: RunPermission = permissions.includes('write') ? 'write' : permissions[permissions.length - 1]!;
    const uploading = composer.attachments.some((a) => a.status === 'uploading');
    const blocked = composer.attachments.some((a) => a.status === 'error');
    const settings = session?.settings ?? {};
    const caps = runtime?.capabilities;
    return {
      draft: composer.draft,
      setDraft: (t: string) => sessionId && store.actions.setDraft(id, t),
      attachments: composer.attachments,
      addFiles: async (refs: unknown[]) => {
        if (sessionId) await store.actions.addFiles(id, refs);
      },
      removeAttachment: (localId: string) => sessionId && store.actions.removeAttachment(id, localId),
      ...(typeof settings.model === 'string' ? { model: settings.model } : {}),
      ...(typeof settings.effort === 'string' ? { effort: settings.effort } : {}),
      permission: composer.permission && permissions.includes(composer.permission) ? composer.permission : fallback,
      models: caps?.models ?? [],
      efforts: caps?.efforts ?? [],
      permissions,
      setModel: async (model: string | null) => (sessionId ? store.actions.updateSettings(id, { model }) : false),
      setEffort: async (effort: string | null) => (sessionId ? store.actions.updateSettings(id, { effort }) : false),
      setPermission: (p: RunPermission) => sessionId && store.actions.setPermission(id, p),
      send: async () => (sessionId ? store.actions.send(id) : false),
      stop: async () => (sessionId ? store.actions.stop(id) : false),
      canSend: Boolean(sessionId) && composer.draft.trim() !== '' && !active && !uploading && !blocked && !composer.sending,
      canStop: active !== undefined,
      uploading,
      sending: composer.sending,
      ...(composer.error ? { error: composer.error } : {}),
    } as UseComposer;
  }, [store, sessionId, composer, maxPermission, session, runtime, active]);
}

/** Pending approvals of a session (its stream must be followed, e.g. by `useSession`) and how to answer them. */
export function useApprovals(sessionId: string | undefined): {
  pending: ApprovalItem[];
  deciding: Record<string, 'allow' | 'deny'>;
  decide(approvalId: string, decision: 'allow' | 'deny'): Promise<boolean>;
} {
  const store = useUncageStore();
  const items = useStoreSelector((s) => (sessionId ? s.live[sessionId]?.items : undefined)) ?? EMPTY_ITEMS;
  const deciding = useStoreSelector((s) => s.deciding);
  const pending = useMemo(() => items.filter((i): i is ApprovalItem => i.kind === 'approval' && i.state === 'pending'), [items]);
  const decide = useCallback(
    async (approvalId: string, decision: 'allow' | 'deny') => (sessionId ? store.actions.decide(sessionId, approvalId, decision) : false),
    [store, sessionId],
  );
  return useMemo(() => ({ pending, deciding, decide }), [pending, deciding, decide]);
}

/** A session's stream state (default: the selected session) and whether the app is visible. */
export function useConnection(sessionId?: string): {
  state: ConnectionState;
  error?: UncageClientError;
  visible: boolean;
  reconnect(): void;
} {
  const store = useUncageStore();
  const current = useStoreSelector((s) => s.currentSessionId);
  const id = sessionId ?? current;
  const state = useStoreSelector((s) => (id ? s.live[id]?.connection : undefined)) ?? 'connecting';
  const error = useStoreSelector((s) => (id ? s.live[id]?.error : undefined));
  const visible = useStoreSelector((s) => s.visible);
  const reconnect = useCallback(() => {
    if (id) store.actions.reconnect(id);
  }, [store, id]);
  return useMemo(() => ({ state, ...(error ? { error } : {}), visible, reconnect }), [state, error, visible, reconnect]);
}

/** The last failed action, and a way to dismiss it. */
export function useUncageError(): { error?: UncageClientError; dismiss(): void } {
  const store = useUncageStore();
  const error = useStoreSelector((s) => s.lastError);
  return useMemo(() => ({ ...(error ? { error } : {}), dismiss: store.actions.dismissError }), [error, store]);
}
