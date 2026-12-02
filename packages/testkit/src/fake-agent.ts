import {
  chunkCount,
  CommandArgsSchemas,
  FILE_CHUNK_BYTES,
  PROTOCOL,
  type AgentCommandsResponse,
  type AgentHelloRequest,
  type AgentHelloResponse,
  type AgentReportsRequest,
  type AgentReportsResponse,
  type ErrorBody,
  type FileRef,
  type Report,
  type Command,
} from '@uncage/protocol';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * A report the script wants sent. `seq` is assigned by the agent and `at` defaults to now; inside a
 * run, `sessionId` and `runId` default to the run's (so every run.* event carries its `runId`).
 */
export type FakeReport = DistributiveOmit<Report, 'seq' | 'at' | 'sessionId' | 'runId'> & {
  at?: string;
  sessionId?: string;
  runId?: string;
};
/** `'flush'` POSTs everything queued so far before the script's next reports are queued. */
export type FakeStep = FakeReport | 'flush';

export type FakeRunContext = { sessionId: string; runId: string };
export type StartRunCommand = FakeRunContext & { commandId: string; prompt: string; permission: string; tools: unknown[] };
export type DecideArgs = { approvalId: string; decision: 'allow' | 'deny' };
export type ToolResultArgs = { toolCallId: string; ok: boolean; result?: unknown; error?: ErrorBody };

/**
 * What the fake agent does for each command. `createSession` is answered with an ok
 * `commandResult` unless `onCreateSession` says otherwise. `decide` and `toolResult` are routed to the run that emitted the approval or the
 * tool call; without a handler (or for an unknown id) they produce nothing.
 */
export type FakeScript = {
  onStartRun(cmd: StartRunCommand): FakeStep[];
  /** Default: an ok `commandResult` (the session becomes `ready`). */
  onCreateSession?(cmd: { commandId: string; sessionId: string }): FakeStep[];
  onDecide?(args: DecideArgs, ctx: FakeRunContext): FakeStep[];
  onToolResult?(args: ToolResultArgs, ctx: FakeRunContext): FakeStep[];
  /** Default: `run.cancelled`. */
  onCancelRun?(ctx: FakeRunContext): FakeStep[];
};

/** One `POST /agent/reports` as the agent saw it. `cursor` is undefined when the response was dropped or failed. */
export type FakePost = {
  from: number;
  firstSeq: number;
  lastSeq: number;
  status?: number;
  cursor?: number;
  responseDropped: boolean;
};

export type FakeAgentOptions = {
  /** The hub mount, e.g. `https://site.test/uncage`. */
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  script: FakeScript;
  /** Pause after a failed request before retrying (default 50 ms). */
  retryMs?: number;
  /** The runtimes `hello` reports (default: one legacy entry the hub cannot read, so none are listed). */
  runtimes?: unknown[];
  /** The computer name and OS `hello` reports (default `fake-agent` / `fake`). */
  name?: string;
  os?: string;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isAbort = (e: unknown) => e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');

/**
 * An agent speaking the 1.0 HTTP protocol from a script: hello, then long-poll commands from its
 * cursor, apply the script, and POST reports numbered by its own monotonically increasing
 * `reportSeq`. Unacknowledged reports stay in its outbox and are re-sent from the last cursor the
 * hub confirmed, so a lost response makes the next POST overlap.
 */
export class FakeAgent {
  /** Every command received, in order. */
  readonly commands: Command[] = [];
  /** Every reports POST, in order. */
  readonly posts: FakePost[] = [];
  /** Unexpected failures (non-abort errors and unexpected statuses). */
  readonly errors: string[] = [];
  /** The highest report seq assigned so far. */
  reportSeq = 0;
  /** The report cursor the hub last confirmed. */
  reportCursor = 0;
  /** The command cursor (last command seq handled). */
  commandCursor = 0;

  private readonly fetchFn: typeof fetch;
  private readonly baseUrl: string;
  private outbox: Report[] = [];
  private readonly runs = new Map<string, FakeRunContext>();
  private readonly approvals = new Map<string, FakeRunContext>();
  private readonly toolCalls = new Map<string, FakeRunContext>();
  private dropNext = false;
  private stopped = false;
  private abort = new AbortController();
  private loop: Promise<void> | undefined;

  constructor(private readonly opts: FakeAgentOptions) {
    this.fetchFn = opts.fetch ?? fetch;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
  }

  /** Says hello (adopting the hub's report cursor), then runs the command loop in the background. */
  async start(): Promise<void> {
    if (this.loop) throw new Error('FakeAgent already started');
    const hello: AgentHelloRequest = {
      protocol: PROTOCOL,
      agentVersion: '0.0.0-fake',
      name: this.opts.name ?? 'fake-agent',
      os: this.opts.os ?? 'fake',
      runtimes: this.opts.runtimes ?? [{ id: 'fake', name: 'Fake runtime' }],
    };
    const res = await this.request('POST', '/agent/hello', hello);
    if (res.status !== 200) throw new Error(`FakeAgent hello failed: ${res.status} ${await res.text()}`);
    const welcome = (await res.json()) as AgentHelloResponse;
    this.reportCursor = welcome.reportCursor;
    this.reportSeq = Math.max(this.reportSeq, welcome.reportCursor);
    this.loop = this.run();
  }

  /** Aborts the in-flight long-poll and resolves when the loop has exited. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    await this.loop;
  }

  /**
   * Uploads a file of a session (and run) through the agent file routes (create, 1 MiB chunks,
   * complete), as the agent does for a spilled field; resolves with its `FileRef`.
   */
  async uploadFile(f: { fileId: string; sessionId: string; runId?: string; name: string; mediaType: string; data: Uint8Array }): Promise<FileRef> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', f.data as Uint8Array<ArrayBuffer>));
    const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
    const chunks = chunkCount(f.data.byteLength);
    const expect = async (res: Response, what: string) => {
      if (!res.ok) throw new Error(`FakeAgent ${what}: ${res.status} ${await res.text()}`);
      await res.body?.cancel();
    };
    await expect(
      await this.request('POST', '/agent/files', {
        fileId: f.fileId,
        sessionId: f.sessionId,
        ...(f.runId !== undefined ? { runId: f.runId } : {}),
        name: f.name,
        mediaType: f.mediaType,
        bytes: f.data.byteLength,
        sha256,
        chunks,
      }),
      'file create',
    );
    for (let i = 0; i < chunks; i++) {
      const res = await this.fetchFn(`${this.baseUrl}/agent/files/${f.fileId}/chunks/${i}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${this.opts.token}`, 'content-type': 'application/octet-stream' },
        body: f.data.slice(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES),
      });
      await expect(res, `chunk ${i}`);
    }
    await expect(await this.request('POST', `/agent/files/${f.fileId}/complete`, {}), 'file complete');
    return { fileId: f.fileId, name: f.name, mediaType: f.mediaType, bytes: f.data.byteLength };
  }

  /** The next reports POST is sent and applied, but its response is ignored (as if lost). */
  dropNextReportResponse(): void {
    this.dropNext = true;
  }

  private request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    return this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.opts.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      try {
        const res = await this.request('GET', `/agent/commands?after=${this.commandCursor}`, undefined, this.abort.signal);
        if (res.status !== 200) throw new Error(`GET /agent/commands: ${res.status} ${await res.text()}`);
        const { commands } = (await res.json()) as AgentCommandsResponse;
        for (const cmd of commands) {
          if (cmd.seq <= this.commandCursor) continue;
          this.commandCursor = cmd.seq;
          this.commands.push(cmd);
          await this.apply(this.handle(cmd));
        }
        await this.flush();
      } catch (e) {
        if (this.stopped && isAbort(e)) return;
        this.errors.push(String(e));
        await sleep(this.opts.retryMs ?? 50);
      }
    }
  }

  /** The script's steps for one command (empty for commands it ignores). */
  private handle(cmd: Command): { steps: FakeStep[]; ctx?: FakeRunContext } {
    const args = cmd.args;
    switch (cmd.op) {
      case 'createSession': {
        const sessionId = typeof (args as { sessionId?: unknown })?.sessionId === 'string' ? (args as { sessionId: string }).sessionId : '';
        const custom = this.opts.script.onCreateSession?.({ commandId: cmd.id, sessionId });
        return { steps: custom ?? [{ kind: 'commandResult', commandId: cmd.id, ok: true }] };
      }
      case 'startRun': {
        const a = CommandArgsSchemas.startRun.parse(args) as Omit<StartRunCommand, 'commandId'>;
        const ctx = { sessionId: a.sessionId, runId: a.runId };
        this.runs.set(a.runId, ctx);
        return { steps: this.opts.script.onStartRun({ ...a, commandId: cmd.id }), ctx };
      }
      case 'decide': {
        const a = CommandArgsSchemas.decide.parse(args) as DecideArgs;
        const ctx = this.approvals.get(a.approvalId);
        return ctx ? { steps: this.opts.script.onDecide?.(a, ctx) ?? [], ctx } : { steps: [] };
      }
      case 'toolResult': {
        const a = CommandArgsSchemas.toolResult.parse(args) as ToolResultArgs;
        const ctx = this.toolCalls.get(a.toolCallId);
        return ctx ? { steps: this.opts.script.onToolResult?.(a, ctx) ?? [], ctx } : { steps: [] };
      }
      case 'cancelRun': {
        const a = CommandArgsSchemas.cancelRun.parse(args) as { runId: string };
        const ctx = this.runs.get(a.runId);
        if (!ctx) return { steps: [] };
        const steps = this.opts.script.onCancelRun?.(ctx) ?? [{ kind: 'event', type: 'run.cancelled', payload: { runId: a.runId } }];
        return { steps, ctx };
      }
      default:
        return { steps: [] };
    }
  }

  /** Numbers and queues each report; `'flush'` POSTs the queue first. */
  private async apply({ steps, ctx }: { steps: FakeStep[]; ctx?: FakeRunContext }): Promise<void> {
    for (const step of steps) {
      if (step === 'flush') {
        await this.flush();
        continue;
      }
      const report = this.number(step, ctx);
      if (report.kind === 'event' && report.type === 'approval.requested' && ctx) {
        const approval = isRecord(report.payload) && isRecord(report.payload.approval) ? report.payload.approval : undefined;
        if (typeof approval?.id === 'string') this.approvals.set(approval.id, ctx);
      }
      if (report.kind === 'toolCall') this.toolCalls.set(report.toolCallId, { sessionId: report.sessionId, runId: report.runId });
      this.outbox.push(report);
    }
  }

  private number(step: FakeReport, ctx: FakeRunContext | undefined): Report {
    const seq = ++this.reportSeq;
    const at = step.at ?? new Date().toISOString();
    if (step.kind === 'commandResult') return { ...step, seq, at };
    const sessionId = step.sessionId ?? ctx?.sessionId;
    const runId = step.runId ?? ctx?.runId;
    if (sessionId === undefined) throw new Error(`FakeAgent: ${step.kind} report outside a run needs a sessionId`);
    if (step.kind === 'toolCall') {
      if (runId === undefined) throw new Error('FakeAgent: toolCall report outside a run needs a runId');
      return { ...step, seq, at, sessionId, runId };
    }
    return { ...step, seq, at, sessionId, ...(runId !== undefined ? { runId } : {}) };
  }

  /** POSTs the outbox from the confirmed cursor until the hub has acknowledged all of it (or a response is dropped). */
  private async flush(): Promise<void> {
    while (this.outbox.length > 0) {
      const from = this.reportCursor;
      const reports = this.outbox;
      const post: FakePost = { from, firstSeq: reports[0]!.seq, lastSeq: reports.at(-1)!.seq, responseDropped: false };
      this.posts.push(post);
      const res = await this.request('POST', '/agent/reports', { from, reports } satisfies AgentReportsRequest);
      post.status = res.status;
      if (this.dropNext) {
        // The hub applied the batch, but the agent never learns it (as if the request timed out):
        // the outbox stays as it was and is re-sent, from the old cursor, with the next flush.
        this.dropNext = false;
        post.responseDropped = true;
        await res.body?.cancel();
        return;
      }
      const body = (await res.json()) as Partial<AgentReportsResponse> & { details?: { cursor?: number } };
      if (res.status === 200 && typeof body.cursor === 'number') {
        post.cursor = body.cursor;
        this.ack(body.cursor);
      } else if (res.status === 409 && typeof body.details?.cursor === 'number') {
        // A gap: resync to the hub's cursor and re-send from there.
        this.ack(body.details.cursor);
      } else {
        throw new Error(`POST /agent/reports: ${res.status} ${JSON.stringify(body)}`);
      }
    }
  }

  private ack(cursor: number): void {
    this.reportCursor = cursor;
    this.outbox = this.outbox.filter((r) => r.seq > cursor);
    if (this.outbox.length > 0 && this.outbox[0]!.seq !== cursor + 1) {
      throw new Error(`FakeAgent: hub cursor ${cursor} is behind reports it can no longer get (next queued ${this.outbox[0]!.seq})`);
    }
  }
}
