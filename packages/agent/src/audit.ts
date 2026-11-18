import { appendFile, chmod, readFile, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { ensureDir } from './fsutil.js';

/** One audited command or runtime action. Never contains prompt text or tool inputs (lengths only). */
export type AuditEntry = {
  at: string;
  site: string;
  sessionId?: string;
  runId?: string;
  action: string;
  grantRef: string | null;
  decision: 'allow' | 'deny' | 'info';
  detail?: Record<string, string | number | boolean | null>;
};

/** An entry as a writer hands it over: the log fills in `at` and `site` (ledger X14). */
export type AuditInput = Omit<AuditEntry, 'at' | 'site'>;

const AuditEntrySchema = z.object({
  at: z.string(),
  site: z.string(),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
  action: z.string(),
  grantRef: z.string().nullable(),
  decision: z.enum(['allow', 'deny', 'info']),
  detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});

/** Bytes of `v` as JSON, for audit details (0 for undefined, -1 when it cannot be serialized). */
export function jsonBytes(v: unknown): number {
  if (v === undefined) return 0;
  try {
    return Buffer.byteLength(JSON.stringify(v) ?? '');
  } catch {
    return -1;
  }
}

/**
 * Append-only JSONL audit log (mode 0600, also set on a file it finds); at `maxBytes` the file moves
 * to `<file>.1` (one generation kept).
 */
export class AuditLog {
  private readonly maxBytes: number;
  private readonly now: () => Date;
  private readonly onError: (e: unknown) => void;
  private chain: Promise<void> = Promise.resolve();
  private size: number | undefined;

  constructor(
    private readonly file: string,
    private readonly site: string,
    opts: { maxBytes?: number; now?: () => Date; onError?: (e: unknown) => void } = {},
  ) {
    this.maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
    this.now = opts.now ?? (() => new Date());
    this.onError = opts.onError ?? (() => {});
  }

  /** Queue an entry. Write failures go to `onError`; this never rejects. */
  append(e: AuditInput): Promise<void> {
    const line = `${JSON.stringify({ ...e, at: this.now().toISOString(), site: this.site })}\n`;
    const run = this.chain.then(async () => {
      try {
        await ensureDir(dirname(this.file));
        // On open (first write, or after a failed one) and after a rotation, the file is (re)made 0600:
        // `mode` only applies when appendFile creates it.
        let opening = false;
        if (this.size === undefined) {
          this.size = await stat(this.file).then((s) => s.size, () => 0);
          opening = true;
        }
        const bytes = Buffer.byteLength(line);
        if (this.size > 0 && this.size + bytes > this.maxBytes) {
          await rename(this.file, `${this.file}.1`);
          this.size = 0;
        }
        await appendFile(this.file, line, { mode: 0o600 });
        if (process.platform !== 'win32' && (opening || this.size === 0)) await chmod(this.file, 0o600);
        this.size += bytes;
      } catch (err) {
        this.size = undefined;
        this.onError(err);
      }
    });
    this.chain = run;
    return run;
  }

  /** Resolve once every queued entry is written. */
  flush(): Promise<void> {
    return this.chain;
  }
}

/**
 * Read an audit file; unparsable lines (e.g. a torn last line) and lines that are not audit entries
 * are skipped, a missing file gives `[]`.
 */
export async function readAudit(file: string): Promise<AuditEntry[]> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: AuditEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    const r = AuditEntrySchema.safeParse(value);
    if (r.success) out.push(r.data);
  }
  return out;
}
