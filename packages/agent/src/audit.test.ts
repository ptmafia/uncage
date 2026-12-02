import { appendFile, chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuditLog, readAudit } from './audit.js';

const tmp = async () => join(await mkdtemp(join(tmpdir(), 'uncage-audit-')), 'audit.jsonl');

describe('AuditLog', () => {
  it('appends JSONL in order and rotates at maxBytes', async () => {
    const file = await tmp();
    const log = new AuditLog(file, 'site1', { maxBytes: 400, now: () => new Date('2026-01-01T00:00:00Z') });
    for (let i = 0; i < 10; i++) {
      void log.append({ action: `a${i}`, grantRef: null, decision: 'info', detail: { n: i } });
    }
    await log.flush();
    const lineBytes = (await readFile(file, 'utf8')).split('\n')[0]!.length + 1;
    const perFile = Math.floor(400 / lineBytes);
    expect(perFile).toBeGreaterThan(1);
    expect(perFile).toBeLessThan(5); // so the last rotation dropped the oldest generation
    // the current file holds the newest entries; `.1` exactly the ones written just before them
    const inCurrent = ((10 - 1) % perFile) + 1;
    const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `a${from + i}`);
    expect((await readAudit(file)).map((e) => e.action)).toEqual(names(10 - inCurrent, 10));
    expect((await readAudit(`${file}.1`)).map((e) => e.action)).toEqual(names(10 - inCurrent - perFile, 10 - inCurrent));
    expect((await stat(file)).size).toBeLessThanOrEqual(400);
    expect((await stat(`${file}.1`)).size).toBeLessThanOrEqual(400);
    expect((await readAudit(file)).at(-1)).toEqual({
      action: 'a9', grantRef: null, decision: 'info', detail: { n: 9 }, at: '2026-01-01T00:00:00.000Z', site: 'site1',
    });
  });

  it('at and site are always the log’s own', async () => {
    const file = await tmp();
    const log = new AuditLog(file, 'site1', { now: () => new Date('2026-01-01T00:00:00Z') });
    await log.append({ action: 'x', grantRef: null, decision: 'info', at: 'forged', site: 'other' } as Parameters<AuditLog['append']>[0]);
    expect(await readAudit(file)).toEqual([{ action: 'x', grantRef: null, decision: 'info', at: '2026-01-01T00:00:00.000Z', site: 'site1' }]);
  });

  it.skipIf(process.platform === 'win32')('an existing audit file is made 0600 on open', async () => {
    const file = await tmp();
    await writeFile(file, '', { mode: 0o644 });
    await appendFile(file, `${JSON.stringify({ action: 'old', grantRef: null, decision: 'info', at: 'a', site: 's' })}\n`);
    await chmod(file, 0o644);
    await new AuditLog(file, 's').append({ action: 'x', grantRef: null, decision: 'info' });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('readAudit skips entries that are not audit entries', async () => {
    const file = await tmp();
    const good = { action: 'x', grantRef: null, decision: 'allow', at: 'a', site: 's' };
    await writeFile(
      file,
      [good, { foo: 1 }, { ...good, decision: 'maybe' }, { ...good, action: 5 }, { ...good, detail: { nested: { no: 1 } } }, 7, null]
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
    );
    expect(await readAudit(file)).toEqual([good]);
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
    const file = await tmp();
    await writeFile(file, 'Not a directory');
    const log = new AuditLog(join(file, 'audit.jsonl'), 's', { onError: (e) => errs.push(e) });
    await log.append({ action: 'x', grantRef: null, decision: 'deny' });
    expect(errs).toHaveLength(1);
  });
});
