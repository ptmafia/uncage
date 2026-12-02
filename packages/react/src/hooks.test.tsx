import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { StrictMode, type ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { useApprovals, useComposer, useConnection, useMachines, useSession, useSessions } from './hooks.js';
import { UncageProvider } from './provider.js';
import { ev, fakeClient, fakeVisibility, flush, sessionView } from './test-fixtures.js';

afterEach(cleanup);

const wrap = (client: ReturnType<typeof fakeClient>['client'], strict = false) =>
  function W({ children }: { children: ReactNode }) {
    const tree = <UncageProvider client={client}>{children}</UncageProvider>;
    return strict ? <StrictMode>{tree}</StrictMode> : tree;
  };

const caps = {
  models: [{ id: 'opus', label: 'Opus' }],
  efforts: ['low', 'high'],
};

describe('hooks', () => {
  it('useSession follows the log and returns items in seq order, runs and the active run', async () => {
    const f = fakeClient();
    const { result } = renderHook(() => useSession('ses_1'), { wrapper: wrap(f.client) });
    await waitFor(() => expect(f.open()).toHaveLength(1));
    act(() => {
      f.open()[0]!.state('live');
      f.open()[0]!.push(
        ev(1, 'run.queued', { run: { id: 'run_1', state: 'queued' }, prompt: 'hi', permission: 'write' }, 'run_1'),
        ev(2, 'message.delta', { messageId: 'm1', chunkIndex: 0, text: 'Hel' }, 'run_1'),
        ev(3, 'tool.started', { toolId: 't1', name: 'Bash' }, 'run_1'),
        ev(4, 'message.delta', { messageId: 'm1', chunkIndex: 1, text: 'lo' }, 'run_1'),
      );
    });
    await waitFor(() => expect(result.current.items).toHaveLength(3));
    expect(result.current.items.map((i) => i.kind)).toEqual(['user', 'assistant', 'tool']);
    expect(result.current.items[1]).toMatchObject({ text: 'Hello', streaming: true });
    expect(result.current.activeRun?.id).toBe('run_1');
    expect(result.current.runs.map((r) => r.id)).toEqual(['run_1']);
    expect(result.current.connection).toBe('live');
    await waitFor(() => expect(result.current.session?.machineId).toBe('mac_1'));
  });

  it('useSession closes the stream on unmount and survives StrictMode', async () => {
    const f = fakeClient();
    const visibility = fakeVisibility(true);
    const { unmount } = renderHook(() => useSession('ses_1'), {
      wrapper: ({ children }) => <StrictMode><UncageProvider client={f.client} adapters={{ visibility: visibility.adapter }}>{children}</UncageProvider></StrictMode>,
    });
    await waitFor(() => expect(f.open()).toHaveLength(1));
    expect(visibility.listeners.size).toBe(1);
    unmount();
    expect(f.open()).toHaveLength(0);
    expect(visibility.listeners.size).toBe(0);
  });

  it('useConnection reports paused after the last session watcher is gone', async () => {
    const f = fakeClient();
    const { result, rerender } = renderHook(({ watch }) => {
      useSession(watch ? 'ses_1' : undefined);
      return useConnection('ses_1');
    }, { initialProps: { watch: true }, wrapper: wrap(f.client) });
    await waitFor(() => expect(f.open()).toHaveLength(1));
    act(() => f.open()[0]!.state('live'));
    await waitFor(() => expect(result.current.state).toBe('live'));
    rerender({ watch: false });
    await waitFor(() => expect(result.current.state).toBe('paused'));
  });

  it('useComposer: send, settings, permissions capped by the site, runtime models', async () => {
    const f = fakeClient();
    f.client.machines.mockResolvedValue([
      { id: 'mac_1', name: 'Mac', os: 'darwin', lastSeenAt: '', online: true, runtimes: [{ id: 'fake', available: true, capabilities: caps as never }] },
    ]);
    const { result } = renderHook(() => ({ c: useComposer('ses_1'), s: useSession('ses_1') }), { wrapper: wrap(f.client) });
    await waitFor(() => expect(result.current.c.models).toEqual(caps.models));
    expect(result.current.c.efforts).toEqual(['low', 'high']);
    expect(result.current.c.permissions).toEqual(['read', 'write']);
    expect(result.current.c.permission).toBe('write');
    expect(result.current.c.canSend).toBe(false);

    act(() => result.current.c.setDraft('do it'));
    act(() => result.current.c.setPermission('read'));
    await waitFor(() => expect(result.current.c.canSend).toBe(true));
    expect(result.current.c.permission).toBe('read');
    await act(async () => {
      await result.current.c.setModel('opus');
    });
    expect(f.client.updateSettings).toHaveBeenCalledWith('ses_1', { model: 'opus' });
    await waitFor(() => expect(result.current.c.model).toBe('opus'));

    await act(async () => {
      expect(await result.current.c.send()).toBe(true);
    });
    expect(f.client.startRun).toHaveBeenCalledWith('ses_1', { prompt: 'do it', permission: 'read' });
    expect(result.current.c.draft).toBe('');

    act(() => f.open()[0]!.push(ev(1, 'run.queued', { run: { id: 'run_1', state: 'queued' }, prompt: 'do it', permission: 'read' }, 'run_1')));
    await waitFor(() => expect(result.current.c.canStop).toBe(true));
    act(() => result.current.c.setDraft('more'));
    await flush();
    expect(result.current.c.canSend).toBe(false);
    await act(async () => {
      await result.current.c.stop();
    });
    expect(f.client.cancelRun).toHaveBeenCalledWith('run_1');
  });

  it('useComposer: attachments upload and count as uploading', async () => {
    const f = fakeClient();
    let release!: () => void;
    f.client.uploadFile.mockImplementationOnce(
      (_s, file: { name: string }) => new Promise((r) => (release = () => r({ id: 'fil_1', sessionId: 'ses_1', name: file.name, mediaType: 'text/plain', bytes: 1, sha256: '', state: 'ready', origin: 'upload', createdAt: '' }))),
    );
    const { result } = renderHook(() => useComposer('ses_1'), { wrapper: wrap(f.client) });
    await act(async () => {
      await result.current.addFiles([new File(['x'], 'a.txt', { type: 'text/plain' })]);
    });
    expect(result.current.uploading).toBe(true);
    expect(result.current.attachments[0]).toMatchObject({ name: 'a.txt', status: 'uploading' });
    await act(async () => release());
    await waitFor(() => expect(result.current.attachments[0]).toMatchObject({ status: 'ready', file: { id: 'fil_1' } }));
    expect(result.current.uploading).toBe(false);
  });

  it('useApprovals lists pending approvals and decides', async () => {
    const f = fakeClient();
    const { result } = renderHook(() => ({ s: useSession('ses_1'), a: useApprovals('ses_1') }), { wrapper: wrap(f.client) });
    await waitFor(() => expect(f.open()).toHaveLength(1));
    act(() => f.open()[0]!.push(ev(1, 'approval.requested', { approval: { id: 'apr_1', title: 'Run ls?' } })));
    await waitFor(() => expect(result.current.a.pending.map((a) => a.id)).toEqual(['apr_1']));
    await waitFor(() => expect(result.current.s.session).toBeDefined());
    await act(async () => {
      await result.current.a.decide('apr_1', 'deny');
    });
    expect(f.client.decide).toHaveBeenCalledWith('apr_1', 'deny', 'mac_1');
    expect(result.current.a.pending).toEqual([]);
  });

  it('useMachines and useSessions load once and act', async () => {
    const f = fakeClient({ sessions: [sessionView(), sessionView({ id: 'ses_2' })] });
    const { result } = renderHook(() => ({ m: useMachines(), s: useSessions() }), { wrapper: wrap(f.client) });
    await waitFor(() => expect(result.current.m.machines).toHaveLength(1));
    await waitFor(() => expect(result.current.s.sessions).toHaveLength(2));
    act(() => result.current.s.select('ses_2'));
    await waitFor(() => expect(result.current.s.current).toBe('ses_2'));
    await act(async () => {
      await result.current.m.revoke('mac_1');
    });
    expect(result.current.m.machines).toEqual([]);
    expect(f.client.machines).toHaveBeenCalledTimes(1);
  });

  it('useConnection reports the selected session and reconnects it', async () => {
    const f = fakeClient();
    const { result } = renderHook(() => ({ s: useSession('ses_1'), c: useConnection(), list: useSessions() }), { wrapper: wrap(f.client) });
    act(() => result.current.list.select('ses_1'));
    await waitFor(() => expect(f.open()).toHaveLength(1));
    act(() => f.open()[0]!.state('offline'));
    await waitFor(() => expect(result.current.c.state).toBe('offline'));
    expect(result.current.c.visible).toBe(true);
    act(() => result.current.c.reconnect());
    expect(f.open()[0]!.sub.reconnect).toHaveBeenCalled();
  });

  it('hooks outside a provider throw a clear error', () => {
    expect(() => render(<Probe />)).toThrow(/inside <UncageProvider>/);
  });
});

function Probe() {
  useSessions();
  return null;
}
