import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { siteIdentity } from '@uncage/agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linkConfirmText } from './commands/connect.js';
import { CANCEL_COOLDOWN_MS, inCooldown, parseConnectLink, recordCancel, relaunchHidden, rotateLog, takeLock } from './connect-link.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'uncage-link-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const link = (site: string) => `uncage://connect?site=${encodeURIComponent(site)}`;

describe('uncage://connect links', () => {
  it('url handler refuses a non-https site except loopback', () => {
    expect(parseConnectLink(link('https://app.example.com'))).toEqual({ origin: 'https://app.example.com' });
    expect(parseConnectLink(link('https://app.example.com:8443/'))).toEqual({ origin: 'https://app.example.com:8443' });
    expect(parseConnectLink(link('http://127.0.0.1:3000'))).toEqual({ origin: 'http://127.0.0.1:3000' });
    expect(parseConnectLink(link('http://localhost:3000'))).toEqual({ origin: 'http://localhost:3000' });
    expect(parseConnectLink(link('http://[::1]:3000'))).toEqual({ origin: 'http://[::1]:3000' });
    for (const bad of [
      'http://app.example.com',
      'http://192.168.1.10',
      'http://127.0.0.1.evil.test',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,x',
      'ftp://example.com',
      'app.example.com',
      'https://user:pw@app.example.com',
      'https://app.example.com/some/page',
      'https://app.example.com/?x=1',
      'https://app.example.com/#x',
      'https://app.example.com.',
      'https://app example.com',
      '',
    ]) {
      expect(parseConnectLink(link(bad)), bad).toHaveProperty('error');
    }
  });

  it('accepts only uncage://connect with exactly one site parameter', () => {
    expect(parseConnectLink('uncage://connect/?site=https%3A%2F%2Fa.test')).toEqual({ origin: 'https://a.test' });
    expect(parseConnectLink('UNCAGE://CONNECT?site=https://a.test')).toEqual({ origin: 'https://a.test' });
    for (const bad of [
      'https://a.test',
      'uncage://pair?site=https://a.test',
      'uncage://connect/x?site=https://a.test',
      'uncage://connect?url=https://a.test',
      'uncage://connect?site=https://a.test&site=https://b.test',
      'uncage://connect?site=https://a.test&x=1',
      'uncage://connect?site=https://a.test#frag',
      'uncage://user@connect?site=https://a.test',
      'uncage://connect:1?site=https://a.test',
      `uncage://connect?site=https://${'a'.repeat(2100)}.test`,
    ]) {
      expect(parseConnectLink(bad), bad).toHaveProperty('error');
    }
    // A custom UNCAGE_HOME's handler scheme is accepted only when listed.
    expect(parseConnectLink('uncage-1a2b3c4d://connect?site=https://a.test')).toHaveProperty('error');
    expect(parseConnectLink('uncage-1a2b3c4d://connect?site=https://a.test', ['uncage', 'uncage-1a2b3c4d'])).toEqual({ origin: 'https://a.test' });
  });

  it('one question at a time: a live lock refuses, a dead one is taken over', async () => {
    const path = join(dir, 'connect.lock');
    const first = await takeLock(path);
    expect(first).not.toBeNull();
    expect(await takeLock(path)).toBeNull();
    await first!.release();
    const again = await takeLock(path);
    expect(again).not.toBeNull();
    // Held by a pid that is gone: stale, taken over.
    await again!.release();
    await writeFile(path, `999999 ${new Date().toISOString()} tok\n`);
    const taken = await takeLock(path, { isAlive: () => false });
    expect(taken).not.toBeNull();
    await taken!.release();
  });

  it('a cancelled domain cannot ask again for 30 s', async () => {
    const file = join(dir, 'cooldown.json');
    expect(await inCooldown(file, 'evil.test', 1000)).toBe(false);
    await recordCancel(file, 'evil.test', 1000);
    expect(await inCooldown(file, 'evil.test', 1000 + CANCEL_COOLDOWN_MS - 1)).toBe(true);
    expect(await inCooldown(file, 'other.test', 1001)).toBe(false);
    expect(await inCooldown(file, 'evil.test', 1000 + CANCEL_COOLDOWN_MS)).toBe(false);
  });

  it('rotates connect.log past its cap and relaunches hidden only on Windows', async () => {
    const log = join(dir, 'connect.log');
    await writeFile(log, 'x'.repeat(20));
    await rotateLog(log, 10);
    expect(await readFile(`${log}.1`, 'utf8')).toHaveLength(20);
    await expect(stat(log)).rejects.toThrow();
    const spawned: string[][] = [];
    const spawn = (file: string, args: string[]) => (spawned.push([file, ...args]), { unref() {} });
    expect(relaunchHidden({ platform: 'darwin', argv: ['node', 'bin.js', 'connect'], env: {}, spawn })).toBe(false);
    expect(relaunchHidden({ platform: 'win32', argv: ['node', 'bin.js', 'connect'], env: {}, spawn })).toBe(true);
    expect(relaunchHidden({ platform: 'win32', argv: ['node', 'bin.js', 'connect'], env: { UNCAGE_CONNECT_RELAUNCHED: '1' }, spawn })).toBe(false);
    expect(spawned).toEqual([['node', 'bin.js', 'connect']]);
  });
});

describe('IDN sites', () => {
  it('a Unicode host comes back as punycode and the confirmation warns about it', () => {
    const parsed = parseConnectLink(link('https://аpple.com'), ['uncage']); // Cyrillic "а"
    expect(parsed).toEqual({ origin: 'https://xn--pple-43d.com' });
    if ('error' in parsed) throw new Error(parsed.error);
    const identity = siteIdentity(parsed.origin, []);
    expect(identity.warnings).toContain('idn');
    const text = linkConfirmText(identity);
    expect(text.title).toBe('Connect this computer to xn--pple-43d.com?');
    expect(text.warnings.length).toBeGreaterThan(0);
  });
});
