import type {
  ConnectionState,
  FileView,
  HubEvent,
  MachineView,
  RunView,
  RuntimeView,
  SessionView,
  SubscribeHandlers,
  Subscription,
  UncageClient,
} from '@uncage/client';
import type { UncageClientError } from '@uncage/client';
import type { RuntimeCapabilities } from '@uncage/protocol';
import { vi, type Mock } from 'vitest';

/** Test-only helpers (not exported from the package). */

export const AT = new Date(Date.now() - 5_000).toISOString();

/** Capabilities with every composer control populated. */
export const caps = (o: Partial<RuntimeCapabilities> = {}): RuntimeCapabilities => ({
  siteTools: 'in-process',
  approvals: true,
  resume: true,
  cancel: true,
  skills: 'native',
  attachments: { images: true, files: true, maxBytes: 10 * 1024 * 1024 },
  models: [
    { id: 'opus', label: 'Opus' },
    { id: 'sonnet', label: 'Sonnet' },
  ],
  modelsAuthoritative: true,
  efforts: ['low', 'medium', 'high'],
  permissions: {
    read: { native: 'plan', exact: true },
    write: { native: 'acceptEdits', exact: true },
    grant: { native: 'default', exact: false },
  },
  enforcement: { shellNone: true, innerSandbox: 'nests', settingsInjectionSafe: true, proxyEnv: true },
  ...o,
});

export const runtime = (o: Partial<RuntimeView> = {}): RuntimeView => ({
  id: 'claude',
  displayName: 'Claude Code',
  available: true,
  outerSandbox: 'seatbelt',
  capabilities: caps(),
  ...o,
});

export const machine = (o: Partial<MachineView> = {}): MachineView => ({
  id: 'mac_1',
  name: 'Studio Mac',
  os: 'darwin',
  lastSeenAt: AT,
  online: true,
  runtimes: [runtime()],
  ...o,
});

export const sessionView = (o: Partial<SessionView> = {}): SessionView => ({
  id: 'ses_1',
  userId: 'u1',
  machineId: 'mac_1',
  runtime: 'claude',
  title: 'Fix the build',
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

export const fileView = (id: string, name: string, mediaType = 'text/plain', bytes = 1): FileView => ({
  id,
  sessionId: 'ses_1',
  name,
  mediaType,
  bytes,
  sha256: 'a'.repeat(64),
  state: 'ready',
  origin: 'upload',
  createdAt: AT,
});

export interface FakeSub {
  sessionId: string;
  handlers: SubscribeHandlers;
  sub: Subscription & { reconnect: Mock<() => void>; close: Mock<() => void> };
  closed: boolean;
  /** Delivers events the way the client does (seq > cursor only). */
  push(...events: HubEvent[]): void;
  state(s: ConnectionState): void;
  error(e: UncageClientError): void;
}

/** A fake `UncageClient` whose subscriptions the test drives. Every method is a `vi.fn`. */
export function fakeClient(o: { sessions?: SessionView[]; machines?: MachineView[]; maxPermission?: 'read' | 'write' | 'grant' } = {}) {
  const subs: FakeSub[] = [];
  let runs = 0;
  const client = {
    machines: vi.fn(async (): Promise<MachineView[]> => o.machines ?? [machine()]),
    revokeMachine: vi.fn(async () => undefined),
    listSessions: vi.fn(async () => o.sessions ?? [sessionView()]),
    createSession: vi.fn(async (r: { machineId: string; runtime: string; title?: string }) =>
      sessionView({ id: 'ses_new', machineId: r.machineId, runtime: r.runtime, status: 'pending', title: undefined }),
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
    uploadFile: vi.fn(async (_sessionId: string, file: { name: string; type?: string; size?: number }) =>
      fileView(`fil_${file.name.replace(/[^A-Za-z0-9]/g, '_')}`, file.name, file.type || 'text/plain', file.size ?? 1),
    ),
    fileUrl: vi.fn((id: string, opts?: { inline?: boolean }) => `https://site.test/uncage/api/files/${id}${opts?.inline ? '?inline=1' : ''}`),
    pairInfo: vi.fn(),
    approvePair: vi.fn(),
    issueTicket: vi.fn(),
    siteInfo: vi.fn(async () => ({ origin: 'https://site.test', manifest: { version: 1, maxPermission: o.maxPermission ?? 'grant' }, manifestHash: 'h' })),
    subscribe: vi.fn((sessionId: string, handlers: SubscribeHandlers, opts?: { after?: number }) => {
      let cursor = opts?.after ?? 0;
      const f: FakeSub = {
        sessionId,
        handlers,
        closed: false,
        sub: {
          close: vi.fn(() => {
            f.closed = true;
          }),
          pause: vi.fn(() => handlers.onState?.('paused')),
          resume: vi.fn(() => handlers.onState?.('live')),
          reconnect: vi.fn(() => handlers.onState?.('connecting')),
          get cursor() {
            return cursor;
          },
        } as FakeSub['sub'],
        push(...events) {
          for (const e of events) {
            if (f.closed || e.seq <= cursor) continue;
            cursor = e.seq;
            handlers.onEvent(e);
          }
        },
        state(s) {
          handlers.onState?.(s);
        },
        error(e) {
          handlers.onError?.(e);
        },
      };
      subs.push(f);
      handlers.onState?.('live');
      return f.sub;
    }),
  };
  return {
    client: client as unknown as UncageClient & typeof client,
    subs,
    /** The open subscription of a session (the most recent). */
    sub: (sessionId = 'ses_1') => subs.filter((s) => s.sessionId === sessionId && !s.closed).at(-1),
  };
}
