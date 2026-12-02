import type { HubLogger } from './logger.js';
import type { BlobStore } from './store/blob.js';
import type { HubStore, HubTx } from './store/types.js';

/** What one `Hub.sweep()` removed. */
export type SweepResult = {
  /** Files whose upload never completed (still `pending`), deleted with their chunk rows. */
  pendingFiles: number;
  /** Unused blobs deleted from an external `blobs` store (S3). Always 0 with the store's own blob table. */
  orphanBlobs: number;
};

export type SweepOptions = {
  /** How old a pending file or an unused external blob must be before it is removed. Default 24 h. */
  graceMs?: number;
  /** Default: the hub's clock. */
  now?: Date;
};

export const SWEEP_GRACE_MS = 24 * 3_600_000;
const BATCH = 100;
/** One sweep handles at most this many batches of each kind; the next sweep goes on. */
const MAX_BATCHES = 50;

export type SweepDeps = {
  store: HubStore;
  blobs: BlobStore;
  /** True when `blobs` is an override outside the database (S3): its blobs are deleted only here. */
  external: boolean;
  logger: HubLogger;
};

/**
 * Inside a tx: lets go of hashes a deleted row named. The store's own blob table deletes them now, each
 * locked and re-checked (`dropBlobIfUnreferenced`); an external store records them for a later sweep.
 * Sorted, so two transactions lock shared blobs in the same order.
 */
export async function releaseBlobs(t: HubTx, shas: string[], external: boolean, at: string): Promise<void> {
  if (shas.length === 0) return;
  if (external) {
    await t.markBlobOrphans(shas, at);
    return;
  }
  for (const sha of [...new Set(shas)].sort()) await t.dropBlobIfUnreferenced(sha);
}

/**
 * Removes what an interrupted upload or a dropped reference left behind, once it is older than the grace
 * period: pending files (with their chunk rows and, for the store's own blob table, the chunk bytes) and
 * external blobs recorded as orphan candidates that no file or chunk names any more. Each item is its own
 * transaction; an item that fails is logged and left for the next sweep.
 */
export async function sweepStore(deps: SweepDeps, o: { graceMs: number; now: Date }): Promise<SweepResult> {
  const { store, blobs, external, logger } = deps;
  const at = o.now.toISOString();
  const before = new Date(o.now.getTime() - o.graceMs).toISOString();
  const out: SweepResult = { pendingFiles: 0, orphanBlobs: 0 };

  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const stale = await store.tx((t) => t.listStalePendingFiles(before, BATCH));
    let progressed = false;
    for (const f of stale) {
      try {
        const removed = await store.tx(async (t) => {
          const cur = await t.getFile(f.id, { forUpdate: true });
          if (!cur || cur.state !== 'pending' || cur.createdAt >= before) return false;
          const shas = await t.deleteFileChunks(cur.id);
          await t.deleteFile(cur.id);
          await releaseBlobs(t, shas, external, at);
          return true;
        });
        progressed = true;
        if (removed) out.pendingFiles++;
      } catch (e) {
        logger.warn('uncage hub: sweep could not remove a pending file', { fileId: f.id, error: String(e) });
      }
    }
    if (stale.length < BATCH || !progressed) break;
  }

  if (external) {
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const due = await store.tx((t) => t.dueBlobOrphans(before, BATCH));
      let progressed = false;
      for (const sha of due) {
        try {
          const deleted = await store.tx(async (t) => {
            // Locked and re-checked: an upload of the same bytes records the hash (waiting for this lock)
            // before it writes them, so it either lands before (the row is fresh: not locked here) or after
            // the delete (it writes the bytes again).
            if (!(await t.lockBlobOrphan(sha, before))) return false;
            if (!(await t.blobReferenced(sha))) {
              await blobs.delete(sha);
              await t.deleteBlobOrphan(sha);
              return true;
            }
            await t.deleteBlobOrphan(sha);
            return false;
          });
          progressed = true;
          if (deleted) out.orphanBlobs++;
        } catch (e) {
          logger.warn('uncage hub: sweep could not delete an unused blob', { sha256: sha, error: String(e) });
        }
      }
      if (due.length < BATCH || !progressed) break;
    }
  }
  return out;
}
