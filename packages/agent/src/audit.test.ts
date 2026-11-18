import { appendFile, mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuditLog, readAudit } from './audit.js';

const tmp = async () => join(await mkdtemp(join(tmpdir(), 'uncage-audit-')), 'audit.jsonl');

describe('AuditLog', () => {
  it('appends JSONL in order and rotates at maxBytes', async () => {
    const file = await tmp();
    const log = new AuditLog(file, 'site1', { maxBytes: 600, now: () => new Date('2026-01-01T00:00:00Z') });
    for (let i = 0; i < 10; i++) {
      void log.append({ action: `a${i}`, grantRef: null, decision: 'info', detail: { n: i } });
    }
    await log.flush();
    const cur = await readAudit(file);
    const old = await readAudit(`${file}.1`);
    expect((await stat(`${file}.1`)).size).toBeGreaterThan(0);
    const all = [...old, ...cur];
    expect(all.length).toBeGreaterThan(0);
    expect(all.length).toBeLessThanOrEqual(10);
    expect(all.map((e) => e.action)).toEqual(all.map((e) => e.action).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
    expect(all.at(-1)).toMatchObject({ action: 'a9', site: 'site1', at: '2026-01-01T00:00:00.000Z' });
  });

  it('readAudit skips a torn last line', async () => {
    const file = await tmp();
    const log = new AuditLog(file, 's');
    await log.append({ action: 'x', grantRef: 'g', decision: 'allow', sessionId: 'a', runId: 'r' });
    await appendFile(file, '{"at":"tor');
    const got = await readAudit(file);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ action: 'x', grantRef: 'g', decision: 'allow' });
    expect(await readFile(file, 'utf8')).toContain('tor');
    expect(await readAudit(`${file}.missing`)).toEqual([]);
  });

  it('reports write errors via onError instead of throwing', async () => {
    const errs: unknown[] = [];
    const log = new AuditLog('/nonexistent-root-dir/x/audit.jsonl', 's', { onError: (e) => errs.push(e) });
    await log.append({ action: 'x', grantRef: null, decision: 'deny' });
    expect(errs).toHaveLength(1);
  });
});
