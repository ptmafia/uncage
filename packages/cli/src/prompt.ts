import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import { CliError } from './output.js';

/** Longest input `readAll` accepts from a pipe (a ticket is far shorter). */
export const MAX_STDIN_BYTES = 64 * 1024;

/**
 * The terminal a command talks to: whether stdin and stdout are terminals, a one-line question
 * (optionally with hidden echo, for secrets such as a connection ticket) and the whole of a piped
 * stdin.
 */
export type Terminal = {
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  /** Asks `question` (written to stderr) and resolves with the line typed, without its line ending. */
  ask(question: string, o?: { hidden?: boolean; signal?: AbortSignal }): Promise<string>;
  /** Reads stdin to its end (at most `MAX_STDIN_BYTES`). */
  readAll(): Promise<string>;
};

type TtyIn = Readable & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };
type TtyOut = Writable & { isTTY?: boolean };

const CTRL_C = '\u0003';
const CTRL_D = '\u0004';
const BACKSPACE = new Set(['\u007f', '\b']);

/**
 * Reads one line from a raw-mode terminal without echoing it: Enter ends it, Backspace deletes,
 * Ctrl+C rejects (`cancelled`), Ctrl+D on an empty line ends it. Only a newline is written back.
 */
function askHidden(input: TtyIn, output: TtyOut, question: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    output.write(question);
    let line = '';
    const wasRaw = (input as { isRaw?: boolean }).isRaw === true;
    input.setRawMode?.(true);
    input.setEncoding('utf8');
    const finish = (err: Error | null) => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onEnd);
      signal?.removeEventListener('abort', onAbort);
      input.setRawMode?.(wasRaw);
      input.pause();
      output.write('\n');
      if (err) reject(err);
      else resolve(line);
    };
    const onAbort = () => finish(new CliError('cancelled', 'No answer in time.'));
    // The terminal went away before Enter: restore it and give up rather than wait forever.
    const onEnd = () => finish(new CliError('cancelled', 'The terminal closed before an answer.'));
    const onData = (chunk: string) => {
      const chars = [...chunk];
      for (const [i, ch] of chars.entries()) {
        if (ch === '\r' || ch === '\n') {
          // What was typed ahead (the next answer) stays for the next question; a CRLF counts once.
          const rest = chars.slice(ch === '\r' && chars[i + 1] === '\n' ? i + 2 : i + 1).join('');
          finish(null);
          if (rest !== '') input.unshift(rest);
          return;
        }
        if (ch === CTRL_C) return finish(new CliError('cancelled', 'Cancelled.', 130));
        if (ch === CTRL_D) {
          if (line === '') return finish(null);
          continue;
        }
        if (BACKSPACE.has(ch)) {
          line = [...line].slice(0, -1).join('');
          continue;
        }
        line += ch;
      }
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('close', onEnd);
    input.resume();
  });
}

async function askVisible(input: TtyIn, output: TtyOut, question: string, signal?: AbortSignal): Promise<string> {
  const rl = createInterface({ input, output, terminal: input.isTTY === true });
  try {
    return await rl.question(question, signal ? { signal } : {});
  } finally {
    rl.close();
  }
}

async function readAll(input: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += b.length;
    if (size > MAX_STDIN_BYTES) throw new CliError('usage', `More than ${MAX_STDIN_BYTES} bytes on stdin; expected one line.`, 2);
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The terminal of `input` / `output` (default the process's stdin and stderr; `stdoutIsTTY` is stdout's). */
export function streamTerminal(
  o: { input?: TtyIn; output?: TtyOut; stdout?: { isTTY?: boolean } } = {},
): Terminal {
  const input: TtyIn = o.input ?? process.stdin;
  const output: TtyOut = o.output ?? process.stderr;
  return {
    stdinIsTTY: input.isTTY === true,
    stdoutIsTTY: (o.stdout ?? process.stdout).isTTY === true,
    ask: (question, a = {}) =>
      a.hidden && input.isTTY && input.setRawMode ? askHidden(input, output, question, a.signal) : askVisible(input, output, question, a.signal),
    readAll: () => readAll(input),
  };
}
