import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  ApprovalView,
  ConnectionState,
  ErrorBody,
  FileView,
  HubEvent,
  MachineView,
  PairInfoResponse,
  RunPermission,
  RunView,
  SessionView,
  SubscribeHandlers,
  TicketIssueResponse,
  UncageClient,
} from './index.js';

const MAX_MIN_BYTES = 16 * 1024;
const entry = fileURLToPath(new URL('./index.ts', import.meta.url));

describe('@uncage/client bundle (I7)', () => {
  it('bundle has no Node imports (workerd/esbuild check)', async () => {
    // The same check the hub build runs on its Web entries: a workerd-condition bundle with no
    // Node built-ins, no Buffer / process / require, and no pg / pglite / ws.
    const checker = new URL('../../hub/scripts/web-entry-check.mjs', import.meta.url).href;
    const { checkWebEntry } = (await import(checker)) as { checkWebEntry(entry: string): Promise<string[]> };
    expect(await checkWebEntry(entry)).toEqual([]);
  });

  it(`a browser bundle stays under ${MAX_MIN_BYTES / 1024} KB minified, with no zod and no protocol runtime code`, async () => {
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      minify: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    const [out] = Object.values(result.metafile.outputs);
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.filter((i) => /node_modules\/(\.pnpm\/)?zod/.test(i))).toEqual([]);
    expect(inputs.filter((i) => i.includes('protocol/'))).toEqual([]);
    expect(out!.bytes).toBeLessThanOrEqual(MAX_MIN_BYTES);
  });

  it('re-exports the protocol types its API uses (no direct @uncage/protocol import needed)', () => {
    expectTypeOf<Parameters<SubscribeHandlers['onEvent']>[0]>().toEqualTypeOf<HubEvent>();
    expectTypeOf<Awaited<ReturnType<UncageClient['machines']>>>().toEqualTypeOf<MachineView[]>();
    expectTypeOf<Awaited<ReturnType<UncageClient['listSessions']>>>().toEqualTypeOf<SessionView[]>();
    expectTypeOf<Awaited<ReturnType<UncageClient['startRun']>>>().toEqualTypeOf<RunView>();
    expectTypeOf<Awaited<ReturnType<UncageClient['decide']>>>().toEqualTypeOf<ApprovalView>();
    expectTypeOf<Awaited<ReturnType<UncageClient['uploadFile']>>>().toEqualTypeOf<FileView>();
    expectTypeOf<Awaited<ReturnType<UncageClient['pairInfo']>>>().toEqualTypeOf<PairInfoResponse>();
    expectTypeOf<Awaited<ReturnType<UncageClient['issueTicket']>>>().toEqualTypeOf<TicketIssueResponse>();
    expectTypeOf<RunPermission>().toEqualTypeOf<'read' | 'write' | 'grant'>();
    expectTypeOf<ErrorBody['code']>().toBeString();
    expectTypeOf<ConnectionState>().toEqualTypeOf<'connecting' | 'live' | 'polling' | 'reconnecting' | 'paused' | 'offline' | 'failed'>();
  });
});
