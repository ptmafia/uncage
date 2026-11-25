import type { AgentLogger } from '@uncage/agent';
import { plainText } from './text.js';

/** Process exit codes of every `uncage` command. */
export const EXIT = {
  ok: 0,
  error: 1,
  /** Wrong arguments. */
  usage: 2,
  /** Paired, but the grant awaits confirmation on this computer. */
  pending: 3,
  /** This computer is already connected to that site (with an account). */
  alreadyBound: 4,
} as const;

/**
 * An error a command reports to the person: `message` is a plain sentence saying what happened and
 * the next command to run; `code` is stable (JSON output, the control socket); `exitCode` is the
 * process exit code (`EXIT`).
 */
export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  constructor(code: string, message: string, exitCode: number = EXIT.error) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** A usage error (exit 2). */
export const usageError = (message: string): CliError => new CliError('usage', message, EXIT.usage);

/** The message of anything thrown. */
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Where a command writes: `out` for results (stdout), `err` for errors and notes (stderr). */
export type Io = {
  out(text: string): void;
  err(text: string): void;
};

/** The process's stdout and stderr. */
export const processIo: Io = {
  out: (text) => void process.stdout.write(`${text}\n`),
  err: (text) => void process.stderr.write(`${text}\n`),
};

/** Prints `e` (a `CliError`'s message as is, anything else prefixed) and returns the exit code. */
export function reportError(io: Io, e: unknown): number {
  if (e instanceof CliError) {
    io.err(plainText(e.message));
    return e.exitCode;
  }
  io.err(`Error: ${plainText(errorMessage(e))}`);
  return EXIT.error;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

/**
 * The daemon's logger: one JSON line per entry (`{time, level, msg, ...fields}`) to `write` (default
 * stderr), entries below `level` dropped (default `UNCAGE_LOG_LEVEL`, else `info`).
 */
export function createLogger(o: { level?: string; write?: (line: string) => void } = {}): AgentLogger {
  const wanted = (o.level ?? process.env.UNCAGE_LOG_LEVEL ?? 'info') as LogLevel;
  const min = LEVELS[wanted] ?? LEVELS.info;
  const write = o.write ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const at =
    (level: LogLevel) =>
    (msg: string, fields?: Record<string, unknown>): void => {
      if (LEVELS[level] < min) return;
      write(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));
    };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}
