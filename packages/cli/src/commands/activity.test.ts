import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { siteDir, sitesFile, type AuditEntry } from '@uncage/agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureIo } from '../test-site.js';
import { activityCommand } from './activity.js';

let home: string;
beforeEach(async () => {
  home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-act-')));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const entry = (site: string, at: string, action: string, extra: Partial<AuditEntry> = {}): AuditEntry => ({ at, site, action, grantRef: null, decision: 'allow', ...extra });

async function writeAudit(site: string, entries: AuditEntry[], file = 'audit.jsonl'): Promise<void> {
  await mkdir(siteDir(home, site), { recursive: true });
  await writeFile(join(siteDir(home, site), file), `${entries.map((e) => JSON.stringify(e)).join('\n')}\n{"torn`);
}

const run = async (args: string[]) => {
  const io = captureIo();
  const code = await activityCommand({ env: { UNCAGE_HOME: home } }).run(args, io);
  return { code, out: io.stdout.join('\n'), lines: io.stdout };
};

describe('uncage activity', () => {
  it('activity prints the audit newest last', async () => {
    await writeFile(join(home, '.keep'), '');
    await writeAudit('a.test', [entry('a.test', '2026-11-25T10:00:00.000Z', 'run.start', { runId: 'r1' }), entry('a.test', '2026-11-25T10:00:03.000Z', 'run.end', { runId: 'r1', decision: 'info' })]);
    await writeAudit('a.test', [entry('a.test', '2026-11-25T09:00:00.000Z', 'session.open')], 'audit.jsonl.1');
    await writeAudit('b.test', [entry('b.test', '2026-11-25T10:00:01.000Z', 'tool.call', { runId: 'r2', decision: 'deny' })]);
    await writeFile(sitesFile(home), JSON.stringify({ sites: [{ siteKey: 'a.test', origin: 'https://a.test', hubUrl: 'https://a.test/uncage', machineId: 'm', connectedAt: 'x' }] }));

    const all = await run([]);
    expect(all.code).toBe(0);
    const rows = all.out.split('\n');
    expect(rows[0]).toMatch(/^AT\s+SITE\s+ACTION\s+DECISION\s+RUN$/);
    expect(rows.slice(1).map((r) => r.split(/\s+/).slice(0, 5))).toEqual([
      ['2026-11-25T09:00:00.000Z', 'a.test', 'session.open', 'allow', '-'],
      ['2026-11-25T10:00:00.000Z', 'a.test', 'run.start', 'allow', 'r1'],
      ['2026-11-25T10:00:01.000Z', 'b.test', 'tool.call', 'deny', 'r2'],
      ['2026-11-25T10:00:03.000Z', 'a.test', 'run.end', 'info', 'r1'],
    ]);

    // --limit keeps the newest; a site by key, origin or host; a leftover log of a disconnected site.
    expect((await run(['--limit', '2'])).out.split('\n').slice(1).map((r) => r.split(/\s+/)[2])).toEqual(['tool.call', 'run.end']);
    for (const s of ['a.test', 'https://a.test']) expect((await run([s])).out.split('\n').length).toBe(4);
    expect((await run(['b.test'])).out.split('\n').length).toBe(2);

    const json = await run(['--json', '--limit', '1']);
    expect(json.lines.map((l) => JSON.parse(l) as AuditEntry)).toEqual([entry('a.test', '2026-11-25T10:00:03.000Z', 'run.end', { runId: 'r1', decision: 'info' })]);
  });

  it('no activity, an unknown site, a bad limit', async () => {
    expect((await run([])).out).toBe('No activity yet.');
    await expect(run(['nowhere.test'])).rejects.toMatchObject({ code: 'not_connected' });
    for (const l of ['0', '-1', 'x', '1.5']) await expect(run(['--limit', l])).rejects.toMatchObject({ exitCode: 2 });
  });
});
