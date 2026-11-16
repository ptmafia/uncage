export type LogRef = { kind: 'session'; id: string } | { kind: 'machine'; id: string };

/**
 * Wake-only signal channel. A hint carries nothing but "log X reached seq N"; the log itself is
 * the source of truth, so a lost or duplicated hint only delays a reader until its next poll.
 */
export interface Bus {
  notify(log: LogRef, seq: number): Promise<void>;
  subscribe(log: LogRef, onHint: (seq: number) => void): () => void;
  close(): Promise<void>;
}

export const logKey = (log: LogRef): string => `${log.kind}:${log.id}`;
