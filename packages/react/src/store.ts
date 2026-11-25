import {
  UncageClientError,
  type CreateSessionRequest,
  type FileView,
  type HubEvent,
  type RunPermission,
  type SessionView,
  type Subscription,
  type UncageClient,
} from '@uncage/client';
import { MAX_RUN_ATTACHMENTS, RUN_PERMISSIONS } from '@uncage/protocol';
import { alwaysVisible, memoryStorage, passthroughFiles, type StoreAdapters, type Uploadable } from './adapters.js';
import { activeRun, applyEvent, emptySessionState, markApproval } from './apply-event.js';
import { EMPTY_COMPOSER, type ComposerAttachment, type ComposerState, type SessionState, type StoreState } from './state.js';

/** `p` capped at the site's `max` tier (unchanged while the site is not loaded yet). */
function capPermission(p: RunPermission | undefined, max: RunPermission | undefined): RunPermission | undefined {
  if (p === undefined || max === undefined) return p;
  return RUN_PERMISSIONS.indexOf(p) > RUN_PERMISSIONS.indexOf(max) ? max : p;
}

/** Storage key of the last selected session id. */
export const LAST_SESSION_KEY = 'uncage:lastSession';
/** Storage key prefix of a session's composer draft (`uncage:draft:<sessionId>`). */
export const DRAFT_KEY_PREFIX = 'uncage:draft:';
/** Drafts are written this long after the last keystroke (or at once by `flushDrafts`). */
const DRAFT_SAVE_MS = 400;
const MACHINES_POLL_MS = 5000;

export interface UncageStore {
  /** The client this store drives (for calls the store does not wrap: `fileUrl`, pairing, tickets). */
  readonly client: UncageClient;
  getState(): StoreState;
  /** Listeners are called once per burst of changes (on a microtask). */
  subscribe(fn: () => void): () => void;
  /** Settles once the last session id has been read from storage. */
  readonly ready: Promise<void>;
  actions: {
    loadMachines(): Promise<void>;
    /** Polls `loadMachines` every `intervalMs` (default 5 s) while visible, until every returned stop is called. */
    watchMachines(intervalMs?: number): () => void;
    /** Disconnects a computer at once. Resolves false (and sets `lastError`) on failure. */
    revokeMachine(id: string): Promise<boolean>;
    loadSessions(): Promise<void>;
    /** Creates a session (status `pending` until its computer confirms), lists and selects it. */
    createSession(r: CreateSessionRequest): Promise<SessionView>;
    /** Sets the session the app shows and remembers it in storage. */
    selectSession(id: string | undefined): void;
    /** `GET /site` into `site` (its manifest caps permission tiers). */
    loadSite(): Promise<void>;
    /**
     * Follows a session's event log (from `after=0` the first time, from the cursor after that).
     * Counted: the subscription closes when every returned stop has been called.
     */
    watchSession(id: string): () => void;
    /** Restarts a session's stream from its cursor (after `failed` / `offline`). */
    reconnect(id: string): void;
    /** Reads a session's stored draft into the composer, unless something was typed meanwhile. */
    loadDraft(sessionId: string): void;
    setDraft(sessionId: string, text: string): void;
    /** Turns picked files into uploads (through the file adapter) and starts uploading them at once. */
    addFiles(sessionId: string, refs: unknown[]): Promise<void>;
    /** Drops an attachment, aborting its upload if it is still running. */
    removeAttachment(sessionId: string, localId: string): void;
    setPermission(sessionId: string, permission: RunPermission | undefined): void;
    /** `model` / `effort`: a value sets, `null` clears. Resolves false (and sets `lastError`) on failure. */
    updateSettings(sessionId: string, patch: { model?: string | null; effort?: string | null }): Promise<boolean>;
    /**
     * Starts a run with the draft: waits for running uploads, then sends their file ids and the
     * chosen permission. Resolves false when nothing was sent (empty draft, a run is active, an
     * upload failed, or the hub refused: `composer.error`).
     */
    send(sessionId: string): Promise<boolean>;
    /** Cancels the session's active run. */
    stop(sessionId: string): Promise<boolean>;
    decide(sessionId: string, approvalId: string, decision: 'allow' | 'deny'): Promise<boolean>;
    dismissError(): void;
  };
  /** True after `dispose()`; a disposed store ignores new watches. */
  readonly disposed: boolean;
  /** Writes pending drafts to storage now. */
  flushDrafts(): Promise<void>;
  /** Closes every stream, stops polling, aborts uploads and stops listening to the adapters. State is kept. */
  dispose(): void;
}

const toError = (err: unknown): UncageClientError =>
  err instanceof UncageClientError
    ? err
    : new UncageClientError({ code: 'internal_error', message: err instanceof Error ? err.message : String(err), terminal: false });

interface Watch {
  count: number;
  sub: Subscription;
}

interface Upload {
  controller: AbortController;
  promise: Promise<FileView | undefined>;
  revoke?: () => void;
}

export function createUncageStore(client: UncageClient, adapters: StoreAdapters = {}): UncageStore {
  const visibility = adapters.visibility ?? alwaysVisible;
  const storage = adapters.storage ?? memoryStorage();
  const files = adapters.files ?? passthroughFiles;
  const now = adapters.now ?? (() => Date.now());

  let state: StoreState = {
    machines: [],
    machinesLoaded: false,
    machinesLoading: false,
    sessions: [],
    sessionsLoaded: false,
    sessionsLoading: false,
    visible: visibility.visible(),
    live: {},
    composers: {},
    deciding: {},
  };
  const listeners = new Set<() => void>();
  let notifyQueued = false;
  const set = (next: StoreState) => {
    if (next === state) return;
    state = next;
    if (notifyQueued) return;
    notifyQueued = true;
    queueMicrotask(() => {
      notifyQueued = false;
      for (const l of [...listeners]) l();
    });
  };
  const patch = (p: Partial<StoreState>) => set({ ...state, ...p });
  const fail = (err: unknown) => {
    const e = toError(err);
    patch({ lastError: e });
    return e;
  };

  const watches = new Map<string, Watch>();
  const uploads = new Map<string, Upload>();
  const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const typedBeforeLoad = new Set<string>();
  let disposed = false;
  let localSeq = 0;

  // --- sessions state helpers

  const liveOf = (id: string): SessionState => state.live[id] ?? emptySessionState(id);
  const setLive = (id: string, s: SessionState) => {
    if (state.live[id] === s) return;
    patch({ live: { ...state.live, [id]: s } });
  };
  const composerOf = (id: string): ComposerState => state.composers[id] ?? EMPTY_COMPOSER;
  const setComposer = (id: string, c: Partial<ComposerState>) => patch({ composers: { ...state.composers, [id]: { ...composerOf(id), ...c } } });
  const setAttachment = (sessionId: string, localId: string, p: Partial<ComposerAttachment>) => {
    const c = composerOf(sessionId);
    if (!c.attachments.some((a) => a.localId === localId)) return;
    setComposer(sessionId, { attachments: c.attachments.map((a) => (a.localId === localId ? { ...a, ...p } : a)) });
  };

  const mergeSession = (view: SessionView) => {
    const has = state.sessions.some((s) => s.id === view.id);
    patch({ sessions: has ? state.sessions.map((s) => (s.id === view.id ? view : s)) : [view, ...state.sessions] });
  };

  /** Session fields an event carried, merged into the listed view. */
  const syncListed = (id: string, live: SessionState) => {
    if (!live.session) return;
    const listed = state.sessions.find((s) => s.id === id);
    if (!listed) return;
    const merged = { ...listed, ...live.session, lastSeq: Math.max(listed.lastSeq, live.cursor) } as SessionView;
    patch({ sessions: state.sessions.map((s) => (s.id === id ? merged : s)) });
  };

  const onEvent = (id: string, e: HubEvent) => {
    const before = liveOf(id);
    const next = applyEvent(before, e);
    setLive(id, next);
    if (next.session !== before.session) syncListed(id, next);
  };

  // --- visibility

  const machinePolls = new Set<{ intervalMs: number; kick(): void }>();
  const unlistenVisibility = visibility.subscribe((visible) => {
    if (disposed || visible === state.visible) return;
    patch({ visible });
    for (const w of watches.values()) {
      if (visible) w.sub.resume();
      else w.sub.pause();
    }
    if (visible) for (const poll of machinePolls) poll.kick();
  });

  // --- machines polling

  let machinesTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleMachines = () => {
    if (machinesTimer !== undefined) clearTimeout(machinesTimer);
    machinesTimer = undefined;
    if (disposed || machinePolls.size === 0) return;
    const interval = Math.min(...[...machinePolls].map((p) => p.intervalMs));
    machinesTimer = setTimeout(() => {
      machinesTimer = undefined;
      if (state.visible) void actions.loadMachines().finally(scheduleMachines);
    }, interval);
  };

  // --- persistence

  const save = (key: string, value: string) => {
    void storage.set(key, value).catch(() => {});
  };
  const ready = storage
    .get(LAST_SESSION_KEY)
    .then((id) => {
      if (id && state.currentSessionId === undefined && !disposed) patch({ currentSessionId: id });
    })
    .catch(() => {});

  const writeDraft = (sessionId: string) => {
    draftTimers.delete(sessionId);
    return storage.set(`${DRAFT_KEY_PREFIX}${sessionId}`, composerOf(sessionId).draft).catch(() => {});
  };

  // --- uploads

  const startUpload = (sessionId: string, localId: string, file: Uploadable, revoke?: () => void) => {
    const controller = new AbortController();
    const promise = client
      .uploadFile(sessionId, file, { signal: controller.signal })
      .then((view) => {
        if (uploads.get(localId)?.controller === controller) setAttachment(sessionId, localId, { status: 'ready', file: view });
        return view;
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setAttachment(sessionId, localId, { status: 'error', error: toError(err) });
        return undefined;
      });
    uploads.set(localId, { controller, promise, ...(revoke ? { revoke } : {}) });
  };

  const dropUpload = (localId: string) => {
    const u = uploads.get(localId);
    if (!u) return;
    uploads.delete(localId);
    u.controller.abort();
    u.revoke?.();
  };

  const actions: UncageStore['actions'] = {
    async loadMachines() {
      if (state.machinesLoading) return;
      patch({ machinesLoading: true });
      try {
        patch({ machines: await client.machines(), machinesLoaded: true, machinesLoading: false });
      } catch (err) {
        patch({ machinesLoading: false });
        fail(err);
      }
    },

    watchMachines(intervalMs = MACHINES_POLL_MS) {
      if (disposed) return () => {};
      const poll = {
        intervalMs,
        kick: () => {
          void actions.loadMachines().finally(scheduleMachines);
        },
      };
      machinePolls.add(poll);
      if (state.visible) poll.kick();
      else scheduleMachines();
      return () => {
        if (!machinePolls.delete(poll)) return;
        scheduleMachines();
      };
    },

    async revokeMachine(id) {
      try {
        await client.revokeMachine(id);
        patch({ machines: state.machines.filter((m) => m.id !== id) });
        return true;
      } catch (err) {
        fail(err);
        return false;
      }
    },

    async loadSessions() {
      if (state.sessionsLoading) return;
      patch({ sessionsLoading: true });
      try {
        const sessions = await client.listSessions();
        // Fields a followed session's events already carried are newer than the list may be.
        const merged = sessions.map((s) => {
          const live = state.live[s.id]?.session;
          return live ? ({ ...s, ...live } as SessionView) : s;
        });
        patch({ sessions: merged, sessionsLoaded: true, sessionsLoading: false });
      } catch (err) {
        patch({ sessionsLoading: false });
        fail(err);
      }
    },

    async createSession(r) {
      try {
        const view = await client.createSession(r);
        mergeSession(view);
        actions.selectSession(view.id);
        return view;
      } catch (err) {
        throw fail(err);
      }
    },

    selectSession(id) {
      if (state.currentSessionId === id) return;
      patch({ currentSessionId: id });
      save(LAST_SESSION_KEY, id ?? '');
    },

    async loadSite() {
      try {
        patch({ site: await client.siteInfo() });
      } catch (err) {
        fail(err);
      }
    },

    watchSession(id) {
      if (disposed) return () => {};
      let w = watches.get(id);
      if (w) w.count++;
      else {
        if (!state.live[id]) setLive(id, emptySessionState(id));
        // Registered before subscribing: the client may report a state synchronously.
        const watch: Watch = { count: 1, sub: undefined as unknown as Subscription };
        watches.set(id, watch);
        const mine = () => watches.get(id) === watch;
        watch.sub = client.subscribe(
          id,
          {
            onEvent: (e) => {
              if (mine()) onEvent(id, e);
            },
            onState: (connection) => {
              if (!mine()) return;
              const live = liveOf(id);
              const ok = connection === 'live' || connection === 'polling';
              const { error: _e, ...rest } = live;
              void _e;
              setLive(id, ok ? { ...rest, connection } : { ...live, connection });
            },
            onError: (error) => {
              if (mine()) setLive(id, { ...liveOf(id), error });
            },
          },
          { after: liveOf(id).cursor },
        );
        w = watch;
        if (!state.visible) w.sub.pause();
      }
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        const current = watches.get(id);
        if (!current || --current.count > 0) return;
        watches.delete(id);
        current.sub.close();
      };
    },

    reconnect(id) {
      watches.get(id)?.sub.reconnect();
    },

    loadDraft(sessionId) {
      if (state.composers[sessionId] !== undefined) return;
      setComposer(sessionId, {});
      void storage
        .get(`${DRAFT_KEY_PREFIX}${sessionId}`)
        .then((draft) => {
          if (!draft || disposed || typedBeforeLoad.has(sessionId) || composerOf(sessionId).draft !== '') return;
          setComposer(sessionId, { draft });
        })
        .catch(() => {});
    },

    setDraft(sessionId, text) {
      typedBeforeLoad.add(sessionId);
      setComposer(sessionId, { draft: text });
      const t = draftTimers.get(sessionId);
      if (t !== undefined) clearTimeout(t);
      draftTimers.set(
        sessionId,
        setTimeout(() => void writeDraft(sessionId), DRAFT_SAVE_MS),
      );
    },

    async addFiles(sessionId, refs) {
      const room = MAX_RUN_ATTACHMENTS - composerOf(sessionId).attachments.length;
      const prepared = await Promise.all(
        refs.map(async (ref, i) => {
          const localId = `att_${now()}_${++localSeq}`;
          if (i >= room) {
            const name = (ref as { name?: unknown })?.name;
            const error = new UncageClientError({
              code: 'too_many_attachments',
              message: `A run takes at most ${MAX_RUN_ATTACHMENTS} attachments.`,
              terminal: true,
            });
            return { att: { localId, name: typeof name === 'string' ? name : 'file', status: 'error', error } as ComposerAttachment };
          }
          try {
            const file = await files.toUploadable(ref);
            const preview = files.preview?.(file);
            const att: ComposerAttachment = { localId, name: file.name, status: 'uploading', ...(preview ? { previewUri: preview.uri } : {}) };
            return { att, file, ...(preview?.revoke ? { revoke: preview.revoke } : {}) };
          } catch (err) {
            const name = (ref as { name?: unknown } | null)?.name;
            return { att: { localId, name: typeof name === 'string' ? name : 'file', status: 'error', error: toError(err) } as ComposerAttachment };
          }
        }),
      );
      if (disposed) return;
      setComposer(sessionId, { attachments: [...composerOf(sessionId).attachments, ...prepared.map((p) => p.att)] });
      for (const p of prepared) if ('file' in p && p.file) startUpload(sessionId, p.att.localId, p.file, p.revoke);
    },

    removeAttachment(sessionId, localId) {
      dropUpload(localId);
      const c = composerOf(sessionId);
      setComposer(sessionId, { attachments: c.attachments.filter((a) => a.localId !== localId) });
    },

    setPermission(sessionId, permission) {
      const { permission: _p, ...rest } = composerOf(sessionId);
      void _p;
      patch({ composers: { ...state.composers, [sessionId]: permission === undefined ? rest : { ...rest, permission } } });
    },

    async updateSettings(sessionId, p) {
      try {
        const view = await client.updateSettings(sessionId, p);
        mergeSession(view);
        return true;
      } catch (err) {
        fail(err);
        return false;
      }
    },

    async send(sessionId) {
      const c = composerOf(sessionId);
      const prompt = c.draft.trim();
      if (!prompt || c.sending || (state.live[sessionId] && activeRun(state.live[sessionId]))) return false;
      {
        const { error: _old, ...rest } = c;
        void _old;
        patch({ composers: { ...state.composers, [sessionId]: { ...rest, sending: true } } });
      }
      const finish = (ok: boolean, error?: UncageClientError) => {
        const { error: _e, ...rest } = composerOf(sessionId);
        void _e;
        patch({ composers: { ...state.composers, [sessionId]: { ...rest, sending: false, ...(error ? { error } : {}) } } });
        return ok;
      };
      // Wait for the uploads of the attachments listed now; a failed one blocks the send.
      const listed = c.attachments.map((a) => a.localId);
      await Promise.all(listed.map((id) => uploads.get(id)?.promise));
      if (disposed) return false;
      const atts = composerOf(sessionId).attachments.filter((a) => listed.includes(a.localId));
      const failed = atts.find((a) => a.status !== 'ready');
      if (failed) {
        return finish(
          false,
          failed.error ?? new UncageClientError({ code: 'upload_failed', message: `${failed.name} did not upload.`, terminal: true }),
        );
      }
      const ids = atts.map((a) => a.file!.id);
      // Capped at the site's maximum, the tier the composer shows (one picked before `/site` loaded may be above it).
      const permission = capPermission(composerOf(sessionId).permission, state.site?.manifest.maxPermission);
      try {
        await client.startRun(sessionId, {
          prompt,
          ...(permission !== undefined ? { permission } : {}),
          ...(ids.length > 0 ? { attachments: ids } : {}),
        });
      } catch (err) {
        return finish(false, toError(err));
      }
      for (const id of listed) dropUpload(id);
      const cur = composerOf(sessionId);
      setComposer(sessionId, {
        draft: cur.draft === c.draft ? '' : cur.draft,
        attachments: cur.attachments.filter((a) => !listed.includes(a.localId)),
      });
      const t = draftTimers.get(sessionId);
      if (t !== undefined) clearTimeout(t);
      void writeDraft(sessionId);
      return finish(true);
    },

    async stop(sessionId) {
      const live = state.live[sessionId];
      const run = live && activeRun(live);
      if (!run) return false;
      try {
        await client.cancelRun(run.id);
        return true;
      } catch (err) {
        fail(err);
        return false;
      }
    },

    async decide(sessionId, approvalId, decision) {
      if (state.deciding[approvalId]) return false;
      patch({ deciding: { ...state.deciding, [approvalId]: decision } });
      const machineId = state.sessions.find((s) => s.id === sessionId)?.machineId ?? state.live[sessionId]?.session?.machineId;
      const done = () => {
        const { [approvalId]: _d, ...deciding } = state.deciding;
        void _d;
        patch({ deciding });
      };
      try {
        const view = await client.decide(approvalId, decision, machineId);
        done();
        const live = state.live[sessionId];
        if (live) setLive(sessionId, markApproval(live, approvalId, view.decision ?? decision));
        return true;
      } catch (err) {
        done();
        fail(err);
        return false;
      }
    },

    dismissError() {
      if (state.lastError === undefined) return;
      const { lastError: _l, ...rest } = state;
      void _l;
      set(rest);
    },
  };

  return {
    client,
    getState: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    ready,
    actions,
    get disposed() {
      return disposed;
    },
    async flushDrafts() {
      const pending = [...draftTimers.entries()];
      for (const [, t] of pending) clearTimeout(t);
      await Promise.all(pending.map(([id]) => writeDraft(id)));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unlistenVisibility();
      for (const w of watches.values()) w.sub.close();
      watches.clear();
      for (const id of [...uploads.keys()]) dropUpload(id);
      machinePolls.clear();
      if (machinesTimer !== undefined) clearTimeout(machinesTimer);
      for (const [id, t] of draftTimers) {
        clearTimeout(t);
        void writeDraft(id);
      }
    },
  };
}
