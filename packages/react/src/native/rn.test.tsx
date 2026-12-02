import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useConnection, useSession } from '../hooks.js';
import { UncageProvider } from '../provider.js';
import { createUncageStore } from '../store.js';
import { ev, fakeClient } from '../test-fixtures.js';
import { appStateVisibility, asyncStorage, nativeAdapters, nativeFiles, type AppStateLike } from './index.js';

afterEach(cleanup);

/** React Native's AppState, driven by the test. */
function fakeAppState(initial = 'active') {
  const listeners = new Set<(s: string) => void>();
  const appState: AppStateLike & { set(s: string): void; listeners: typeof listeners } = {
    currentState: initial,
    listeners,
    addEventListener(_type, listener) {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
    set(s) {
      this.currentState = s;
      for (const l of listeners) l(s);
    },
  };
  return appState;
}

describe('React Native adapters', () => {
  it('AppState background closes the stream, active resumes', async () => {
    const f = fakeClient();
    const appState = fakeAppState();
    const storage = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => undefined) };
    const store = createUncageStore(f.client, nativeAdapters({ appState, storage }));
    const wrapper = ({ children }: { children: ReactNode }) => <UncageProvider store={store}>{children}</UncageProvider>;
    const { result } = renderHook(() => ({ s: useSession('ses_1'), c: useConnection('ses_1') }), { wrapper });
    await waitFor(() => expect(f.open()).toHaveLength(1));
    const sub = f.open()[0]!;
    act(() => {
      sub.state('live');
      sub.push(ev(1, 'message.delta', { messageId: 'm1', chunkIndex: 0, text: 'a' }));
    });

    act(() => appState.set('inactive')); // an iOS glance keeps the stream
    expect(sub.sub.pause).not.toHaveBeenCalled();
    act(() => appState.set('background'));
    expect(sub.sub.pause).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.current.c).toMatchObject({ state: 'paused', visible: false }));
    sub.push(ev(2, 'message.delta', { messageId: 'm1', chunkIndex: 1, text: 'b' })); // not delivered while closed

    act(() => appState.set('active'));
    expect(sub.sub.resume).toHaveBeenCalledTimes(1);
    expect(sub.sub.cursor).toBe(1); // resumes from the cursor
    act(() => sub.push(ev(2, 'message.delta', { messageId: 'm1', chunkIndex: 1, text: 'b' })));
    await waitFor(() => expect(result.current.s.items[0]).toMatchObject({ text: 'ab' }));
    expect(result.current.c.state).toBe('live');
    store.dispose();
    expect(appState.listeners.size).toBe(0);
  });

  it('appStateVisibility reads the current state and ignores repeats', () => {
    const appState = fakeAppState('background');
    const v = appStateVisibility(appState);
    expect(v.visible()).toBe(false);
    const cb = vi.fn();
    const stop = v.subscribe(cb);
    appState.set('background');
    appState.set('active');
    appState.set('inactive');
    expect(cb.mock.calls).toEqual([[true]]);
    stop();
    expect(appState.listeners.size).toBe(0);
  });

  it('asyncStorage persists through AsyncStorage', async () => {
    const map = new Map<string, string>();
    const s = asyncStorage({ getItem: async (k) => map.get(k) ?? null, setItem: async (k, v) => void map.set(k, v) });
    await s.set('k', 'v');
    expect(await s.get('k')).toBe('v');
    expect(await s.get('missing')).toBeNull();
  });

  it('nativeFiles maps expo picker assets to { uri, name, type } with an image preview', async () => {
    const files = nativeFiles();
    const img = await files.toUploadable({ uri: 'file:///cache/IMG_1.jpg', fileName: 'IMG_1.jpg', mimeType: 'image/jpeg', type: 'image' });
    expect(img).toEqual({ uri: 'file:///cache/IMG_1.jpg', name: 'IMG_1.jpg', type: 'image/jpeg' });
    expect(files.preview!(img)).toEqual({ uri: 'file:///cache/IMG_1.jpg' });
    const doc = await files.toUploadable({ uri: 'file:///cache/report.pdf?x=1', mimeType: 'application/pdf' });
    expect(doc).toEqual({ uri: 'file:///cache/report.pdf?x=1', name: 'report.pdf', type: 'application/pdf' });
    expect(files.preview!(doc)).toBeUndefined();
    await expect(files.toUploadable({ name: 'x' })).rejects.toThrow(TypeError);
  });

  it('a store with native adapters uploads a picked file reference', async () => {
    const f = fakeClient();
    const store = createUncageStore(f.client, { files: nativeFiles() });
    await store.actions.addFiles('ses_1', [{ uri: 'file:///a.png', fileName: 'a.png', mimeType: 'image/png' }]);
    expect(f.client.uploadFile).toHaveBeenCalledWith('ses_1', { uri: 'file:///a.png', name: 'a.png', type: 'image/png' }, expect.anything());
    expect(store.getState().composers.ses_1!.attachments[0]).toMatchObject({ previewUri: 'file:///a.png' });
  });
});
