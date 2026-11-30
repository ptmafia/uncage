import { UncageClientError } from '@uncage/client';
import { describe, expect, it, vi } from 'vitest';
import { memoryStorage } from './adapters.js';
import { createUncageStore, DRAFT_KEY_PREFIX, LAST_SESSION_KEY } from './store.js';
import { deferred, ev, fakeClient, fakeVisibility, fileView, flush, sessionView } from './test-fixtures.js';

const file = (name: string, text = 'x') => new File([text], name, { type: 'text/plain' });

describe('session subscriptions', () => {
  it('replays from after=0 and reduces events into the session state', () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    store.actions.watchSession('ses_1');
    expect(f.client.subscribe).toHaveBeenCalledWith('ses_1', expect.anything(), { after: 0 });
    f.subs[0]!.state('live');
    f.subs[0]!.push(ev(1, 'run.queued', { run: { id: 'run_1', state: 'queued' }, prompt: 'hi', permission: 'write' }, 'run_1'));
    const live = store.getState().live.ses_1!;
    expect(live.connection).toBe('live');
    expect(live.items.map((i) => i.kind)).toEqual(['user']);
    expect(live.cursor).toBe(1);
  });

  it('watchers are counted: one subscription; the last unwatch closes it; a new watch resumes from the cursor', () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    const a = store.actions.watchSession('ses_1');
    const b = store.actions.watchSession('ses_1');
    expect(f.client.subscribe).toHaveBeenCalledTimes(1);
    f.subs[0]!.state('live');
    f.subs[0]!.push(ev(1, 'message.delta', { messageId: 'm', chunkIndex: 0, text: 'a' }), ev(2, 'message.delta', { messageId: 'm', chunkIndex: 1, text: 'b' }));
    a();
    expect(f.subs[0]!.closed).toBe(false);
    b();
    b(); // idempotent
    expect(f.subs[0]!.closed).toBe(true);
    expect(store.getState().live.ses_1!.connection).toBe('paused');
    store.actions.watchSession('ses_1');
    expect(f.client.subscribe).toHaveBeenLastCalledWith('ses_1', expect.anything(), { after: 2 });
  });

  it('hidden → subscription paused; visible → resumed from cursor', () => {
    const f = fakeClient();
    const vis = fakeVisibility(true);
    const store = createUncageStore(f.client, { visibility: vis.adapter });
    store.actions.watchSession('ses_1');
    const s = f.subs[0]!;
    s.push(ev(1, 'message.delta', { messageId: 'm', chunkIndex: 0, text: 'a' }));
    vis.set(false);
    expect(s.sub.pause).toHaveBeenCalledTimes(1);
    expect(store.getState().visible).toBe(false);
    expect(store.getState().live.ses_1!.connection).toBe('paused');
    vis.set(true);
    expect(s.sub.resume).toHaveBeenCalledTimes(1);
    expect(s.sub.cursor).toBe(1);
    s.push(ev(2, 'message.delta', { messageId: 'm', chunkIndex: 1, text: 'b' }));
    expect(store.getState().live.ses_1!.items[0]).toMatchObject({ text: 'ab' });
  });

  it('a watch started while hidden is paused at once; dispose closes everything and stops listening', () => {
    const f = fakeClient();
    const vis = fakeVisibility(false);
    const store = createUncageStore(f.client, { visibility: vis.adapter });
    store.actions.watchSession('ses_1');
    expect(f.subs[0]!.sub.pause).toHaveBeenCalled();
    store.dispose();
    expect(f.subs[0]!.closed).toBe(true);
    expect(vis.listeners.size).toBe(0);
  });

  it('a subscription error is kept on the session and cleared when live again', () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    store.actions.watchSession('ses_1');
    const err = new UncageClientError({ code: 'not_found', message: 'gone', status: 404, terminal: true });
    f.subs[0]!.handlers.onError?.(err);
    f.subs[0]!.state('failed');
    expect(store.getState().live.ses_1).toMatchObject({ connection: 'failed', error: err });
    store.actions.reconnect('ses_1');
    expect(f.subs[0]!.sub.reconnect).toHaveBeenCalled();
    f.subs[0]!.state('live');
    expect(store.getState().live.ses_1!.error).toBeUndefined();
  });

  it('session events update the listed session', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    await store.actions.loadSessions();
    store.actions.watchSession('ses_1');
    f.subs[0]!.push(ev(1, 'session.updated', { session: { id: 'ses_1', settings: { model: 'opus' } } }));
    expect(store.getState().sessions[0]!.settings).toEqual({ model: 'opus' });
  });
});

describe('composer', () => {
  it('caps the total attachments when file pickers resolve concurrently', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    const first = Array.from({ length: 15 }, (_, i) => file(`first${i}.txt`));
    const second = Array.from({ length: 15 }, (_, i) => file(`second${i}.txt`));
    await Promise.all([store.actions.addFiles('ses_1', first), store.actions.addFiles('ses_1', second)]);
    const attachments = store.getState().composers.ses_1!.attachments;
    expect(attachments.filter((a) => a.status === 'ready')).toHaveLength(20);
    expect(attachments.filter((a) => a.error?.code === 'too_many_attachments')).toHaveLength(10);
    expect(f.client.uploadFile).toHaveBeenCalledTimes(20);
  });

  it('frees previews when disposed during file preparation', async () => {
    const f = fakeClient();
    const slow = deferred<File>();
    const urls = new Set<string>();
    const store = createUncageStore(f.client, { files: {
      toUploadable: async (ref) => ref instanceof File ? ref : slow.promise,
      preview: (prepared) => {
        urls.add(prepared.name);
        return { uri: prepared.name, revoke: () => void urls.delete(prepared.name) };
      },
    } });
    const pending = store.actions.addFiles('ses_1', [file('first'), 'slow']);
    await flush();
    store.dispose();
    slow.resolve(file('second'));
    await pending;
    expect([...urls]).toEqual([]);
    expect(f.client.uploadFile).not.toHaveBeenCalled();
  });

  it('composer send uploads files then starts a run with their ids and the chosen permission', async () => {
    const f = fakeClient();
    const uploads = [deferred<ReturnType<typeof fileView>>(), deferred<ReturnType<typeof fileView>>()];
    let n = 0;
    f.client.uploadFile.mockImplementation(() => uploads[n++]!.promise);
    const store = createUncageStore(f.client);
    store.actions.setDraft('ses_1', '  Summarise these  ');
    store.actions.setPermission('ses_1', 'read');
    await store.actions.addFiles('ses_1', [file('a.txt'), file('b.txt')]);
    expect(f.client.uploadFile).toHaveBeenCalledTimes(2);
    expect(store.getState().composers.ses_1!.attachments.map((a) => a.status)).toEqual(['uploading', 'uploading']);

    const sent = store.actions.send('ses_1');
    await flush();
    expect(f.client.startRun).not.toHaveBeenCalled(); // waits for the uploads
    uploads[1]!.resolve(fileView('fil_b', 'b.txt'));
    uploads[0]!.resolve(fileView('fil_a', 'a.txt'));
    expect(await sent).toBe(true);
    expect(f.client.startRun).toHaveBeenCalledWith('ses_1', { prompt: 'Summarise these', permission: 'read', attachments: ['fil_a', 'fil_b'] });
    const c = store.getState().composers.ses_1!;
    expect(c).toMatchObject({ draft: '', attachments: [], sending: false, permission: 'read' });
  });

  it('send caps the permission at the site maximum, as the composer shows it', async () => {
    const f = fakeClient(); // the site allows at most `write`
    const store = createUncageStore(f.client);
    // Picked before the site's limits were known.
    store.actions.setPermission('ses_1', 'grant');
    store.actions.setDraft('ses_1', 'go');
    await store.actions.loadSite();
    expect(await store.actions.send('ses_1')).toBe(true);
    expect(f.client.startRun).toHaveBeenCalledWith('ses_1', { prompt: 'go', permission: 'write' });
    // Within the cap the choice goes as picked.
    store.actions.setPermission('ses_1', 'read');
    store.actions.setDraft('ses_1', 'again');
    expect(await store.actions.send('ses_1')).toBe(true);
    expect(f.client.startRun).toHaveBeenLastCalledWith('ses_1', { prompt: 'again', permission: 'read' });
  });

  it('a failed upload blocks send until it is removed', async () => {
    const f = fakeClient();
    f.client.uploadFile.mockRejectedValueOnce(new UncageClientError({ code: 'file_too_large', message: 'too big', status: 413, terminal: true }));
    const store = createUncageStore(f.client);
    store.actions.setDraft('ses_1', 'go');
    await store.actions.addFiles('ses_1', [file('big.bin')]);
    await flush();
    const [att] = store.getState().composers.ses_1!.attachments;
    expect(att).toMatchObject({ status: 'error', name: 'big.bin' });
    expect(att!.error!.code).toBe('file_too_large');
    expect(await store.actions.send('ses_1')).toBe(false);
    expect(f.client.startRun).not.toHaveBeenCalled();
    store.actions.removeAttachment('ses_1', att!.localId);
    expect(await store.actions.send('ses_1')).toBe(true);
    expect(f.client.startRun).toHaveBeenCalledWith('ses_1', { prompt: 'go' });
  });

  it('a removed in-flight upload is aborted and not sent', async () => {
    const f = fakeClient();
    let signal: AbortSignal | undefined;
    f.client.uploadFile.mockImplementationOnce((_s, _f, o?: { signal?: AbortSignal }) => {
      signal = o?.signal;
      return new Promise(() => {});
    });
    const store = createUncageStore(f.client);
    await store.actions.addFiles('ses_1', [file('a.txt')]);
    store.actions.removeAttachment('ses_1', store.getState().composers.ses_1!.attachments[0]!.localId);
    expect(signal?.aborted).toBe(true);
    store.actions.setDraft('ses_1', 'go');
    expect(await store.actions.send('ses_1')).toBe(true);
    expect(f.client.startRun).toHaveBeenCalledWith('ses_1', { prompt: 'go' });
  });

  it('more than 20 attachments are refused locally', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    await store.actions.addFiles('ses_1', Array.from({ length: 21 }, (_, i) => file(`f${i}.txt`)));
    const atts = store.getState().composers.ses_1!.attachments;
    expect(atts).toHaveLength(21);
    expect(atts[20]).toMatchObject({ status: 'error' });
    expect(atts[20]!.error!.code).toBe('too_many_attachments');
    expect(f.client.uploadFile).toHaveBeenCalledTimes(20);
  });

  it('a file the adapter refuses becomes an error attachment', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    await store.actions.addFiles('ses_1', [{ nope: true }]);
    expect(store.getState().composers.ses_1!.attachments[0]).toMatchObject({ status: 'error', name: 'file' });
  });

  it('send is refused while a run is active or the draft is empty; a failed start keeps the draft', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    expect(await store.actions.send('ses_1')).toBe(false);
    store.actions.watchSession('ses_1');
    f.subs[0]!.push(ev(1, 'run.queued', { run: { id: 'run_9', state: 'queued' }, prompt: 'x', permission: 'write' }, 'run_9'));
    store.actions.setDraft('ses_1', 'next');
    expect(await store.actions.send('ses_1')).toBe(false);
    f.subs[0]!.push(ev(2, 'run.completed', { runId: 'run_9', durationMs: 1 }, 'run_9'));
    f.client.startRun.mockRejectedValueOnce(new UncageClientError({ code: 'session_busy', message: 'busy', status: 409, terminal: true }));
    expect(await store.actions.send('ses_1')).toBe(false);
    expect(store.getState().composers.ses_1).toMatchObject({ draft: 'next', sending: false });
    expect(store.getState().composers.ses_1!.error!.code).toBe('session_busy');
  });

  it('setModel calls updateSettings', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    await store.actions.loadSessions();
    expect(await store.actions.updateSettings('ses_1', { model: 'opus' })).toBe(true);
    expect(f.client.updateSettings).toHaveBeenCalledWith('ses_1', { model: 'opus' });
    expect(store.getState().sessions[0]!.settings).toEqual({ model: 'opus' });
    f.client.updateSettings.mockRejectedValueOnce(new UncageClientError({ code: 'invalid_request', message: 'no such model', status: 400, terminal: true }));
    expect(await store.actions.updateSettings('ses_1', { effort: 'max' })).toBe(false);
    expect(store.getState().lastError!.code).toBe('invalid_request');
  });

  it('stop cancels the active run', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    store.actions.watchSession('ses_1');
    expect(await store.actions.stop('ses_1')).toBe(false);
    f.subs[0]!.push(ev(1, 'run.queued', { run: { id: 'run_4', state: 'queued' }, prompt: 'x', permission: 'write' }, 'run_4'));
    expect(await store.actions.stop('ses_1')).toBe(true);
    expect(f.client.cancelRun).toHaveBeenCalledWith('run_4');
  });
});

describe('approvals', () => {
  it('decide sends the session machine id and records the decision', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    await store.actions.loadSessions();
    store.actions.watchSession('ses_1');
    f.subs[0]!.push(ev(1, 'approval.requested', { approval: { id: 'apr_1', title: 'ok?' } }));
    const p = store.actions.decide('ses_1', 'apr_1', 'allow');
    expect(store.getState().deciding).toEqual({ apr_1: 'allow' });
    expect(await p).toBe(true);
    expect(f.client.decide).toHaveBeenCalledWith('apr_1', 'allow', 'mac_1');
    expect(store.getState().deciding).toEqual({});
    expect(store.getState().live.ses_1!.items[0]).toMatchObject({ state: 'allow' });
  });
});

describe('persistence', () => {
  it('restores the last session id and drafts from storage; saves them back', async () => {
    const storage = memoryStorage();
    const f = fakeClient();
    const saved = createUncageStore(f.client, { storage }, { userId: 'account' });
    await saved.ready;
    saved.actions.selectSession('ses_7');
    saved.actions.setDraft('ses_7', 'half a thought');
    await saved.flushDrafts();
    saved.dispose();
    const store = createUncageStore(f.client, { storage, now: () => 0 }, { userId: 'account' });
    await store.ready;
    expect(store.getState().currentSessionId).toBe('ses_7');
    store.actions.loadDraft('ses_7');
    await flush();
    expect(store.getState().composers.ses_7!.draft).toBe('half a thought');

    store.actions.selectSession('ses_8');
    store.actions.setDraft('ses_8', 'new draft');
    await store.flushDrafts();
    expect(await storage.get('uncage:user:account:lastSession')).toBe('ses_8');
    expect(await storage.get('uncage:user:account:draft:ses_8')).toBe('new draft');
  });

  it('scopes persistence to each user and clears stored plus pending drafts on sign-out', async () => {
    const keys = new Map<string, string>([[LAST_SESSION_KEY, 'legacy'], [`${DRAFT_KEY_PREFIX}old`, 'secret']]);
    const shipping = deferred<void>();
    const storage = {
      get: async (key: string) => keys.get(key) ?? null,
      set: async (key: string, value: string) => {
        if (key.endsWith('draft:in-flight')) await shipping.promise;
        keys.set(key, value);
      },
      clear: async (prefix: string) => {
        for (const key of keys.keys()) if (key.startsWith(prefix)) keys.delete(key);
      },
    };
    const f = fakeClient();
    const a = createUncageStore(f.client, { storage }, { userId: 'a' });
    const b = createUncageStore(f.client, { storage }, { userId: 'b' });
    await Promise.all([a.ready, b.ready]);
    expect(a.getState().currentSessionId).toBeUndefined();
    a.actions.selectSession('in-flight');
    a.actions.setDraft('in-flight', 'private');
    const write = a.flushDrafts();
    a.actions.setDraft('scheduled', 'also private');
    b.actions.loadDraft('in-flight');
    await flush();
    expect(b.getState().composers['in-flight']!.draft).toBe('');
    const clear = a.actions.clearLocal();
    a.dispose();
    shipping.resolve();
    await Promise.all([write, clear]);
    expect(a.getState().composers).toEqual({});
    expect(a.getState().currentSessionId).toBeUndefined();
    expect([...keys]).toEqual([]);
  });

  it('a draft typed before storage answers is not overwritten', async () => {
    const slow = deferred<string | null>();
    const storage = { get: vi.fn(() => slow.promise), set: vi.fn(async () => undefined) };
    const store = createUncageStore(fakeClient().client, { storage }, { userId: 'test' });
    store.actions.loadDraft('ses_1');
    store.actions.setDraft('ses_1', 'typed');
    slow.resolve('stored');
    await flush();
    expect(store.getState().composers.ses_1!.draft).toBe('typed');
  });

  it('a failing storage never breaks the store', async () => {
    const storage = { get: vi.fn(async () => Promise.reject(new Error('denied'))), set: vi.fn(async () => Promise.reject(new Error('full'))) };
    const store = createUncageStore(fakeClient().client, { storage }, { userId: 'test' });
    await store.ready;
    store.actions.selectSession('ses_1');
    store.actions.setDraft('ses_1', 'x');
    await store.flushDrafts();
    expect(store.getState().currentSessionId).toBe('ses_1');
  });
});

describe('machines and sessions', () => {
  it('loads machines and revokes one', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    await store.actions.loadMachines();
    expect(store.getState().machines).toHaveLength(1);
    expect(await store.actions.revokeMachine('mac_1')).toBe(true);
    expect(f.client.revokeMachine).toHaveBeenCalledWith('mac_1');
    expect(store.getState().machines).toEqual([]);
  });

  it('watchMachines polls while visible only', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeClient();
      const vis = fakeVisibility(true);
      const store = createUncageStore(f.client, { visibility: vis.adapter });
      const stop = store.actions.watchMachines(1000);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.client.machines).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.client.machines).toHaveBeenCalledTimes(2);
      vis.set(false);
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.client.machines).toHaveBeenCalledTimes(2);
      vis.set(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.client.machines).toHaveBeenCalledTimes(3);
      stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.client.machines).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a dismissed machines error hidden until another failure streak', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeClient();
      const fail = new Error('network unavailable');
      f.client.machines.mockRejectedValueOnce(fail).mockRejectedValueOnce(fail).mockRejectedValueOnce(fail)
        .mockResolvedValueOnce([]).mockRejectedValueOnce(fail);
      const store = createUncageStore(f.client);
      const stop = store.actions.watchMachines(1000);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().lastError?.message).toBe(fail.message);
      store.actions.dismissError();
      await vi.advanceTimersByTimeAsync(2000);
      expect(store.getState().lastError).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2000);
      expect(store.getState().lastError?.message).toBe(fail.message);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('createSession lists the new session and selects it', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client);
    const s = await store.actions.createSession({ machineId: 'mac_1', runtime: 'fake' });
    expect(s.id).toBe('ses_new');
    expect(store.getState().sessions.map((x) => x.id)).toContain('ses_new');
    expect(store.getState().currentSessionId).toBe('ses_new');
  });

  it('a failed load records lastError', async () => {
    const f = fakeClient();
    f.client.listSessions.mockRejectedValueOnce(new UncageClientError({ code: 'network_error', message: 'down', terminal: false }));
    const store = createUncageStore(f.client);
    await store.actions.loadSessions();
    expect(store.getState()).toMatchObject({ sessionsLoading: false, sessionsLoaded: false });
    expect(store.getState().lastError!.code).toBe('network_error');
    store.actions.dismissError();
    expect(store.getState().lastError).toBeUndefined();
  });

  it('listeners are notified once per burst of changes', async () => {
    const f = fakeClient({ sessions: [sessionView()] });
    const store = createUncageStore(f.client);
    const fn = vi.fn();
    store.subscribe(fn);
    store.actions.watchSession('ses_1');
    for (let i = 1; i <= 50; i++) f.subs[0]!.push(ev(i, 'message.delta', { messageId: 'm', chunkIndex: i - 1, text: 'x' }));
    await flush();
    expect(fn.mock.calls.length).toBeLessThanOrEqual(2);
  });
});
