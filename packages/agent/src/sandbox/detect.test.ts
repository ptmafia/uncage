import { describe, expect, it } from 'vitest';
import { detectSandbox, type CommandCheck } from './detect.js';

const runs = (ok: string[]): CommandCheck => async (file) => ok.includes(file);

describe('detectSandbox', () => {
  it('darwin uses seatbelt when sandbox-exec exists', async () => {
    expect(await detectSandbox({ platform: 'darwin', env: {}, exists: (p) => p === '/usr/bin/sandbox-exec' })).toBe('seatbelt');
    expect(await detectSandbox({ platform: 'darwin', env: {}, exists: () => false })).toBe('weak');
  });

  it('linux prefers bwrap, then landlock at ABI 4, else weak', async () => {
    expect(await detectSandbox({ platform: 'linux', env: {}, run: runs(['bwrap', 'landrun']), landlockAbi: () => 4 })).toBe('bwrap');
    expect(await detectSandbox({ platform: 'linux', env: {}, run: runs(['landrun']), landlockAbi: () => 4 })).toBe('landlock');
    expect(await detectSandbox({ platform: 'linux', env: {}, run: runs(['landrun']), landlockAbi: () => 3 })).toBe('weak');
    expect(await detectSandbox({ platform: 'linux', env: {}, run: runs([]), landlockAbi: () => 4 })).toBe('weak');
  });

  it('windows is weak; force and UNCAGE_SANDBOX_KIND override', async () => {
    expect(await detectSandbox({ platform: 'win32', env: {} })).toBe('weak');
    expect(await detectSandbox({ platform: 'darwin', env: { UNCAGE_SANDBOX_KIND: 'weak' }, exists: () => true })).toBe('weak');
    expect(await detectSandbox({ platform: 'darwin', env: { UNCAGE_SANDBOX_KIND: 'bogus' }, exists: () => true })).toBe('seatbelt');
    expect(await detectSandbox({ platform: 'win32', env: { UNCAGE_SANDBOX_KIND: 'weak' }, force: 'bwrap' })).toBe('bwrap');
  });
});
