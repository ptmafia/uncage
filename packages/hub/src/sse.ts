import { EVENT_TYPE_PATTERN, type HubEvent } from '@uncage/protocol';
import { waitForLog, type Bus, type LogRef } from './bus/index.js';
import { HubHttpError } from './http/errors.js';
import type { HubLogger } from './logger.js';

/**
 * One SSE frame per event: `id` is the event seq, so a reconnect's `Last-Event-ID` is the cursor.
 * The `event:` line is written only for a type matching `EVENT_TYPE_PATTERN`, so a stored type can
 * never inject fields or frames; `data` (one JSON line) always carries the full event.
 */
export function sseFrame(e: HubEvent): string {
  const event = EVENT_TYPE_PATTERN.test(e.type) ? `event: ${e.type}\n` : '';
  return `id: ${e.seq}\n${event}data: ${JSON.stringify(e)}\n\n`;
}

export const SSE_PING = ': ping\n\n';

export type EventStreamOptions = {
  bus: Bus;
  log: LogRef;
  /** Events with `seq > after` are sent. */
  after: number;
  read: (after: number) => Promise<HubEvent[]>;
  /** The stream closes this long after it opened; the client resumes by cursor. */
  maxMs: number;
  pollIntervalMs: number;
  heartbeatMs: number;
  /** The request's signal: abort = client gone. */
  signal?: AbortSignal;
  logger: HubLogger;
};

/**
 * A Web-standard SSE body that sends every event after the cursor, a `: ping` comment every
 * `heartbeatMs`, and closes at `maxMs`. On client abort or body cancel it stops at once: the
 * heartbeat and deadline timers are cleared and the in-flight `waitForLog` (with its bus
 * subscription) is aborted.
 */
export function eventStream(o: EventStreamOptions): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const halt = new AbortController();
  let cursor = o.after;
  let done = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const deadlineAt = Date.now() + o.maxMs;

  const release = () => {
    if (done) return;
    done = true;
    clearInterval(heartbeat);
    clearTimeout(deadline);
    o.signal?.removeEventListener('abort', finish);
    halt.abort();
  };
  function finish() {
    if (done) return;
    release();
    try {
      controller.close();
    } catch {
      // already closed or errored
    }
  }

  return new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      if (o.signal?.aborted) return finish();
      o.signal?.addEventListener('abort', finish, { once: true });
      heartbeat = setInterval(() => {
        if (!done) c.enqueue(enc.encode(SSE_PING));
      }, o.heartbeatMs);
      deadline = setTimeout(finish, o.maxMs);
    },
    async pull(c) {
      // Loop until there is something to send: a pull that enqueues nothing is not pulled again.
      while (!done) {
        let rows: HubEvent[];
        try {
          rows = await waitForLog({
            bus: o.bus,
            log: o.log,
            after: cursor,
            read: o.read,
            timeoutMs: Math.max(0, deadlineAt - Date.now()),
            pollIntervalMs: o.pollIntervalMs,
            signal: halt.signal,
          });
        } catch (e) {
          // The client resumes by cursor; a failed read only ends this window early.
          if (!(e instanceof HubHttpError && e.status === 404)) {
            o.logger.warn('uncage hub: event stream read failed', { log: o.log, after: cursor, error: String(e) });
          }
          return finish();
        }
        if (done) return;
        if (rows.length === 0) {
          if (Date.now() >= deadlineAt) return finish();
          continue;
        }
        for (const e of rows) c.enqueue(enc.encode(sseFrame(e)));
        cursor = rows[rows.length - 1]!.seq;
        return;
      }
    },
    cancel() {
      release();
    },
  });
}
