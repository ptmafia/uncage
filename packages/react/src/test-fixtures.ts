import type { ConnectionState, FileView, MachineView, HubEvent, RunView, SessionView, SubscribeHandlers, Subscription, UncageClient } from '@uncage/client';
import { vi, type Mock } from 'vitest';
import type { VisibilityAdapter } from './adapters.js';

/** Test-only helpers (not exported from the package). */

export const AT = '2026-11-19T00:00:00.000Z';

export const sessionView = (o: Partial<SessionView> = {}): SessionView => ({
  id: 'ses_1',
  userId: 'u1',
  machineId: 'mac_1',
  runtime: 'fake',
  status: 'ready',
  settings: {},
  lastSeq: 0,
  createdAt: AT,
  ...o,
});

export const ev = (seq: number, type: string, payload: unknown, runId?: string, sessionId = 'ses_1'): HubEvent => ({
  seq,
  sessionId,
  ...(runId !== undefined ? { runId } : {}),
  type,
  v: [1, 0],
  at: AT,
  payload,
});

export const fileView = (id: string, name: string): FileView => ({
  id,
  sessionId: 'ses_1',
  name,
  mediaType: 'text/plain',
  bytes: 1,
  sha256: 'a'.repeat(64),
  state: 'ready',
  origin: 'upload',
  createdAt: AT,
});

export interface FakeSub {
  sessionId: string;
  after: number;
  handlers: SubscribeHandlers;
  sub: Subscription & { pause: Mock<() => void>; resume: Mock<() => void>; close: Mock<() => void>; reconnect: Mock<() => void> };
  closed: boolean;
  paused: boolean;
  /** Delivers events the way the client does (seq > cursor only) and moves the cursor. */
  push(...events: HubEvent[]): void;
  state(s: ConnectionState): void;
}

/** A fake `UncageClient` whose subscriptions the test drives. Every method is a `vi.fn`. */
export function fakeClient(o: { sessions?: SessionView[] } = {}) {
  const subs: FakeSub[] = [];
  let runs = 0;
  const client = {
    machines: vi.fn(async (): Promise<MachineView[]> => [{ id: 'mac_1', name: 'Mac', os: 'darwin', lastSeenAt: AT, online: true }]),
    revokeMachine: vi.fn(async () => undefined),
    listSessions: vi.fn(async () => o.sessions ?? [sessionView()]),
    createSession: vi.fn(async (r: { machineId: string; runtime: string; title?: string }) =>
      sessionView({ id: 'ses_new', machineId: r.machineId, runtime: r.runtime, status: 'pending' }),
    ),
    updateSettings: vi.fn(async (id: string, settings: Record<string, unknown>) => {
      const clean = Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== null));
      return sessionView({ id, settings: clean });
    }),
    startRun: vi.fn(async (sessionId: string): Promise<RunView> => ({ id: `run_${++runs}`, sessionId, state: 'queued', createdAt: AT })),
    cancelRun: vi.fn(async (runId: string): Promise<RunView> => ({ id: runId, sessionId: 'ses_1', state: 'cancelled', createdAt: AT })),
    decide: vi.fn(async (approvalId: string, decision: 'allow' | 'deny') => ({
      id: approvalId,
      sessionId: 'ses_1',
      runId: 'run_1',
      machineId: 'mac_1',
      title: 't',
      decision,
      createdAt: AT,
    })),
    uploadFile: vi.fn(async (_sessionId: string, file: { name: string }) => fileView(`fil_${file.name}`, file.name)),
    fileUrl: vi.fn((id: string) => `https://site.test/uncage/api/files/${id}`),
    pairInfo: vi.fn(),
    approvePair: vi.fn(),
    issueTicket: vi.fn(),
    siteInfo: vi.fn(async () => ({ origin: 'https://site.test', manifest: { version: 1, maxPermission: 'write' }, manifestHash: 'h' })),
    subscribe: vi.fn((sessionId: string, handlers: SubscribeHandlers, opts?: { after?: number }) => {
      let cursor = opts?.after ?? 0;
      const f: FakeSub = {
        sessionId,
        after: cursor,
        handlers,
        closed: false,
        paused: false,
        sub: {
          close: vi.fn(() => {
            f.closed = true;
          }),
          pause: vi.fn(() => {
            f.paused = true;
            handlers.onState?.('paused');
          }),
          resume: vi.fn(() => {
            f.paused = false;
            handlers.onState?.('live');
          }),
          reconnect: vi.fn(() => {}),
          get cursor() {
            return cursor;
          },
        },
        push(...events) {
          for (const e of events) {
            if (f.closed || f.paused || e.seq <= cursor) continue;
            cursor = e.seq;
            handlers.onEvent(e);
          }
        },
        state(s) {
          handlers.onState?.(s);
        },
      };
      subs.push(f);
      return f.sub;
    }),
  };
  return { client: client as unknown as UncageClient & typeof client, subs, open: () => subs.filter((s) => !s.closed) };
}

/** A visibility adapter the test flips. */
export function fakeVisibility(initial = true) {
  let visible = initial;
  const listeners = new Set<(v: boolean) => void>();
  const adapter: VisibilityAdapter = {
    visible: () => visible,
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  return {
    adapter,
    set(v: boolean) {
      visible = v;
      for (const l of listeners) l(v);
    },
    listeners,
  };
}

/** Resolves after pending microtasks and a macrotask. */
export const flush = () => new Promise((r) => setTimeout(r, 0));

/** A promise the test resolves. */
export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
