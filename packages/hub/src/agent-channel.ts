import {
  AGENT_WS_CLOSE,
  PROTOCOL,
  parseAgentFrame,
  type AckFrame,
  type AgentFrame,
  type CommandsFrame,
  type ErrorBody,
  type ErrorFrame,
  type HubFrame,
  type ProtocolVersion,
  type WelcomeFrame,
} from '@uncage/protocol';
import type { AgentCore } from './agent-core.js';
import { HubHttpError } from './http/errors.js';
import type { HubLogger } from './logger.js';
import type { MachineRecord } from './store/types.js';

/**
 * One agent connection over a message transport (a WebSocket), Web-standard and transport-neutral:
 * the transport feeds each text message to `receive` and sends back what it returns.
 */
export type AgentChannel = {
  machineId: string;
  /**
   * Handles one agent frame and resolves to the reply frame's JSON, or null when there is nothing to
   * send (an unknown frame type, or the channel has ended). Never throws. Calls may overlap: a
   * pending `pull` does not hold up a `reports`.
   */
  receive(data: string): Promise<string | null>;
  /**
   * Resolves once the channel has ended, after every `receive` call made before then has resolved:
   * `1008` (no or failed hello), `4401` (token revoked), `1001` (hub closing), `1000` (`close()`).
   * The transport sends the replies it got, then closes the socket with this code.
   * Requirement for every transport: it must flush each reply it received before `closed` resolves
   * to the peer, i.e. close the socket only after those sends have completed (a close frame that
   * overtakes a reply would drop it).
   */
  closed: Promise<{ code: number; reason: string }>;
  /** The socket went away: aborts in-flight pulls; replies still pending resolve to null. */
  close(): void;
};

export type AgentChannelOptions = {
  core: AgentCore;
  machineId: string;
  /** The machine token, re-checked on every request but the first hello (see `machine`). */
  token: string;
  /** The machine the token resolved to when the channel was opened: the first hello uses it as is. */
  machine?: MachineRecord;
  /** Aborted when the hub closes. */
  closeSignal: AbortSignal;
  logger: HubLogger;
};

/** Most requests one channel may have in flight; a frame over the cap is answered 429 `rate_limited`. */
export const MAX_CHANNEL_INFLIGHT = 16;

type Body = Record<string, unknown>;
type Reply = HubFrame | null;

/** The frame minus its envelope (`v`, `t`, `id`): exactly the HTTP body of the same operation. */
function bodyOf(frame: AgentFrame): Body {
  const body: Body = { ...frame };
  delete body.v;
  delete body.t;
  delete body.id;
  return body;
}

const idOf = (raw: unknown): string | undefined => {
  const id = typeof raw === 'object' && raw !== null ? (raw as Body).id : undefined;
  return typeof id === 'string' ? id : undefined;
};

/** Creates the agent channel of an already authenticated machine. Internal; reached via `hub.agentChannel`. */
export function createAgentChannel(opts: AgentChannelOptions): AgentChannel {
  const { core, machineId, token, closeSignal, logger } = opts;
  /** Authenticated at connect; spent by the first hello, so connecting does not look the token up twice. */
  let connectAuth: MachineRecord | null = opts.machine ?? null;
  /** Negotiated by a successful hello; null until then. */
  let version: ProtocolVersion | null = null;
  let helloing: Promise<unknown> | null = null;
  let ended = false;
  let gone = false;
  const inflight = new Set<Promise<unknown>>();
  const pulls = new Set<AbortController>();
  let resolveClosed!: (c: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((r) => (resolveClosed = r));

  const v = (): ProtocolVersion => version ?? PROTOCOL.max;

  /** Ends the channel: new frames are ignored; `closed` resolves after in-flight replies are out. */
  function end(code: number, reason: string): void {
    if (ended) return;
    ended = true;
    closeSignal.removeEventListener('abort', onHubClose);
    if (code !== AGENT_WS_CLOSE.goingAway) for (const ac of pulls) ac.abort();
    // Each tracked request settles just before its `receive` call resolves, so every reply is
    // already in the transport's hands when `closed` resolves.
    void Promise.allSettled([...inflight]).then(() => resolveClosed({ code, reason }));
  }
  const onHubClose = () => end(AGENT_WS_CLOSE.goingAway, 'hub closing');
  if (closeSignal.aborted) onHubClose();
  else closeSignal.addEventListener('abort', onHubClose, { once: true });

  const error = (status: number, body: ErrorBody, id?: string): ErrorFrame => ({
    v: v(),
    t: 'error',
    ...(id !== undefined ? { id } : {}),
    status,
    error: body,
  });
  const invalid = (message: string, id?: string) => error(400, { code: 'invalid_request', message }, id);

  /** `at.id` is set as soon as the frame's correlation id is known, for the error reply. */
  async function handle(data: string, at: { id?: string }): Promise<Reply> {
    let raw: unknown;
    try {
      raw = JSON.parse(data) as unknown;
    } catch {
      if (!version) end(AGENT_WS_CLOSE.policy, 'expected hello');
      return invalid('Frame is not valid JSON');
    }
    const id = idOf(raw);
    if (id !== undefined) at.id = id;
    const decoded = parseAgentFrame(raw);
    if (decoded.kind === 'unknown') {
      logger.warn('uncage hub: unknown agent frame type ignored', { machineId, type: decoded.type });
      return null;
    }
    if (decoded.kind === 'invalid') {
      if (!version) end(AGENT_WS_CLOSE.policy, 'expected hello');
      return invalid(decoded.error, id);
    }
    const frame = decoded.value;
    if (frame.t === 'hello') {
      // Frames sent right behind a hello (without awaiting the welcome) wait for its outcome.
      const p = dispatch(frame);
      helloing = p.catch(() => undefined);
      return p;
    }
    if (helloing) await helloing;
    if (!version) {
      end(AGENT_WS_CLOSE.policy, 'expected hello');
      return invalid('The first frame must be hello', frame.id);
    }
    return dispatch(frame);
  }

  async function dispatch(frame: AgentFrame): Promise<Reply> {
    const fresh = frame.t === 'hello' ? connectAuth : null;
    connectAuth = null;
    const machine = fresh ?? (await core.authenticate(token));
    if (!machine) {
      end(AGENT_WS_CLOSE.revoked, 'machine token revoked');
      return error(401, { code: 'unauthorized', message: 'Missing or invalid machine token' }, frame.id);
    }
    switch (frame.t) {
      case 'hello': {
        try {
          const res = await core.hello(machine, bodyOf(frame));
          version = res.protocol;
          return { v: v(), t: 'welcome', id: frame.id, ...res } satisfies WelcomeFrame;
        } catch (e) {
          end(AGENT_WS_CLOSE.policy, 'hello failed');
          throw e;
        }
      }
      case 'pull': {
        if (!Number.isSafeInteger(frame.after) || frame.after < 0) {
          return invalid('`after` must be a non-negative integer', frame.id);
        }
        const ac = new AbortController();
        pulls.add(ac);
        try {
          const res = await core.commands(machine, frame.after, ac.signal);
          return { v: v(), t: 'commands', id: frame.id, ...res } satisfies CommandsFrame;
        } finally {
          pulls.delete(ac);
        }
      }
      case 'reports': {
        const res = await core.reports(machine, bodyOf(frame));
        return { v: v(), t: 'ack', id: frame.id, ...res } satisfies AckFrame;
      }
    }
  }

  return {
    machineId,
    closed,
    async receive(data) {
      if (ended || gone) return null;
      if (inflight.size >= MAX_CHANNEL_INFLIGHT) {
        let id: string | undefined;
        try {
          id = idOf(JSON.parse(data) as unknown);
        } catch {
          id = undefined;
        }
        return JSON.stringify(error(429, { code: 'rate_limited', message: `At most ${MAX_CHANNEL_INFLIGHT} requests in flight per channel` }, id));
      }
      // Tracked before handle() runs, so an end() that handle() triggers synchronously still waits for this reply.
      let settle!: () => void;
      const tracked = new Promise<void>((r) => (settle = r));
      inflight.add(tracked);
      const at: { id?: string } = {};
      let reply: Reply;
      try {
        reply = await handle(data, at);
      } catch (e) {
        const { id } = at;
        if (e instanceof HubHttpError) reply = error(e.status, e.body, id);
        else {
          logger.warn('uncage hub: agent frame failed', { machineId, error: String(e) });
          reply = error(500, { code: 'internal', message: 'Internal error' }, id);
        }
      } finally {
        inflight.delete(tracked);
        settle();
      }
      return gone || reply === null ? null : JSON.stringify(reply);
    },
    close() {
      if (gone) return;
      gone = true;
      end(AGENT_WS_CLOSE.normal, 'closed');
    },
  };
}
