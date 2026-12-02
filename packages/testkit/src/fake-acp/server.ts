#!/usr/bin/env node
/**
 * A scripted ACP agent for tests: newline-delimited JSON-RPC over stdio (stable ACP v1, official
 * SDK). Scenarios: ./scenarios.ts.
 *
 * Every process records one `BackendObservation` (../fake-backends.ts) to `UNCAGE_FAKE_RECORD`, at
 * its first prompt's end (or when it exits). Sessions persist next to the record file (else in
 * memory), so a later process can `session/load` or `session/resume` them; unknown ids are -32002.
 *
 * Env knobs:
 *   UNCAGE_FAKE_ACP_CAPS            JSON `agentCapabilities` for `initialize`
 *   UNCAGE_FAKE_ACP_PROTOCOL        `protocolVersion` to answer `initialize` with (default 1)
 *   UNCAGE_FAKE_ACP_IGNORE_CANCEL=1 ignore `session/cancel`
 *   UNCAGE_FAKE_ACP_AUTH=required   `session/new` fails with -32000 (auth required)
 *   UNCAGE_FAKE_ACP_MODES           comma-separated session mode ids (default `default,acceptEdits,plan`; empty: none)
 *   UNCAGE_FAKE_ACP_CURRENT_MODE    the mode sessions start in (default: the first offered)
 *   UNCAGE_FAKE_ACP_SET_MODE=fail   `session/set_mode` fails
 *   UNCAGE_FAKE_ACP_RESUME=fail|hang `session/resume` / `session/load` fail (internal error) or never answer
 *   UNCAGE_FAKE_TRACE               append every received JSON-RPC message to this JSONL file
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { fakeStateFile, spawnBackgroundChild, startRecording } from '../fake-backends.js';
import { createFakeAcpAgent, type StoredAcpSession } from './scenarios.js';

const env = process.env;
const trace = env.UNCAGE_FAKE_TRACE;
const recorder = startRecording();

/** Passes stdin through unchanged, appending each complete line to the trace file. */
function tracer(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let buffer = '';
  return new TransformStream({
    transform(chunk, controller) {
      if (trace) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line !== '') appendFileSync(trace, `${line}\n`);
        }
      }
      controller.enqueue(chunk);
    },
  });
}

const stateFile = fakeStateFile('fake-acp-sessions.json');
const load = (): Record<string, StoredAcpSession> =>
  stateFile && existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, StoredAcpSession>) : {};

const app = createFakeAcpAgent({
  ...(env.UNCAGE_FAKE_ACP_CAPS ? { caps: JSON.parse(env.UNCAGE_FAKE_ACP_CAPS) as Record<string, unknown> } : {}),
  ...(env.UNCAGE_FAKE_ACP_PROTOCOL ? { protocolVersion: Number(env.UNCAGE_FAKE_ACP_PROTOCOL) } : {}),
  ignoreCancel: env.UNCAGE_FAKE_ACP_IGNORE_CANCEL === '1',
  authRequired: env.UNCAGE_FAKE_ACP_AUTH === 'required',
  ...(env.UNCAGE_FAKE_ACP_MODES !== undefined ? { modes: env.UNCAGE_FAKE_ACP_MODES.split(',').filter((m) => m !== '') } : {}),
  ...(env.UNCAGE_FAKE_ACP_CURRENT_MODE ? { currentMode: env.UNCAGE_FAKE_ACP_CURRENT_MODE } : {}),
  failSetMode: env.UNCAGE_FAKE_ACP_SET_MODE === 'fail',
  ...((env.UNCAGE_FAKE_ACP_RESUME === 'fail' || env.UNCAGE_FAKE_ACP_RESUME === 'hang') && { resume: env.UNCAGE_FAKE_ACP_RESUME }),
  backgroundChild: () => void spawnBackgroundChild(recorder.obs),
  obs: recorder.obs,
  onTurnStart: recorder.turnStarted,
  onTurnEnd: recorder.flush,
  ...(stateFile && {
    store: {
      load,
      save: (s: StoredAcpSession) => {
        const all = load();
        all[s.id] = s;
        mkdirSync(dirname(stateFile), { recursive: true });
        writeFileSync(stateFile, JSON.stringify(all));
      },
    },
  }),
  crash: () => process.exit(1),
  writeRaw: (messages) => void writeSync(1, `${messages.map((m) => JSON.stringify(m)).join('\n')}\n`),
});

const input = (Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>).pipeThrough(tracer());
const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), input));
void connection.closed.then(() => process.exit(0));
