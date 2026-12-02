import { describe, expect, it } from 'vitest';
import { detectSandbox, LANDLOCK_PROBE, LANDRUN_MIN_VERSION, type CommandCheck } from './detect.js';

const runs = (ok: string[]): CommandCheck => async (file) => ok.includes(file);
const verified = async (): Promise<string> => 'landrun version 0.1.17';

describe('detectSandbox', () => {
  it('darwin uses seatbelt when sandbox-exec exists', async () => {
    expect(await detectSandbox({ platform: 'darwin', env: {}, exists: (p) => p === '/usr/bin/sandbox-exec' })).toBe('seatbelt');
    expect(await detectSandbox({ platform: 'darwin', env: {}, exists: () => false })).toBe('weak');
  });

  it('linux prefers bwrap, then landlock only when landrun enforces every rule, else weak', async () => {
    expect(await detectSandbox({ platform: 'linux', env: {}, run: runs(['bwrap', 'landrun']) })).toBe('bwrap');
    expect(await detectSandbox({ platform: 'linux', env: {}, run: runs(['landrun']), landrunVersion: verified })).toBe('landlock');
    expect(await detectSandbox({ platform: 'linux', env: {}, run: runs([]) })).toBe('weak');
    // The probe is a real landrun run without --best-effort: a kernel below the ABI landrun needs
    // (9: pathname Unix sockets) makes it fail, and the kind is weak, never a silently weaker Landlock.
    const calls: [string, string[]][] = [];
    const probe: CommandCheck = async (file, args) => {
      calls.push([file, args]);
      return false;
    };
    expect(await detectSandbox({ platform: 'linux', env: {}, run: probe })).toBe('weak');
    expect(calls).toContainEqual(['landrun', [...LANDLOCK_PROBE]]);
    expect(LANDLOCK_PROBE).not.toContain('--best-effort');
    expect(LANDLOCK_PROBE.join(' ')).not.toMatch(/--unrestricted/);
  });

  it('landlock needs a landrun whose rule set was verified (Task 10 minor: the probe relies on landrun requesting every right)', async () => {
    expect(LANDRUN_MIN_VERSION).toBe('0.1.17');
    const linux = (version: string | null) => detectSandbox({ platform: 'linux', env: {}, run: runs(['landrun']), landrunVersion: async () => version });
    expect(await linux('landrun version 0.1.17')).toBe('landlock');
    expect(await linux('landrun version 0.2.0')).toBe('landlock');
    // An older (unverified) landrun may ask the kernel for fewer rights: the probe could pass while a rule is dropped.
    expect(await linux('landrun version 0.1.16')).toBe('weak');
    expect(await linux('landrun version 0.1.4')).toBe('weak');
    expect(await linux('something else')).toBe('weak');
    expect(await linux(null)).toBe('weak');
  });

  it('windows is weak; force overrides', async () => {
    expect(await detectSandbox({ platform: 'win32', env: {} })).toBe('weak');
    expect(await detectSandbox({ platform: 'win32', env: { UNCAGE_SANDBOX_KIND: 'weak' }, force: 'bwrap' })).toBe('bwrap');
    expect(await detectSandbox({ platform: 'darwin', force: 'weak', exists: () => true })).toBe('weak');
  });

  it('UNCAGE_SANDBOX_KIND never weakens or switches off the detected sandbox', async () => {
    const darwin = (kind: string) => detectSandbox({ platform: 'darwin', env: { UNCAGE_SANDBOX_KIND: kind }, exists: () => true });
    expect(await darwin('weak')).toBe('seatbelt');
    expect(await darwin('landlock')).toBe('seatbelt');
    expect(await darwin('bogus')).toBe('seatbelt');
    const linux = (kind: string) => detectSandbox({ platform: 'linux', env: { UNCAGE_SANDBOX_KIND: kind }, run: runs(['bwrap', 'landrun']) });
    expect(await linux('landlock')).toBe('bwrap');
    expect(await linux('weak')).toBe('bwrap');
    // Picking an equally strong or stronger kind is allowed (a test run).
    expect(await detectSandbox({ platform: 'win32', env: { UNCAGE_SANDBOX_KIND: 'bwrap' } })).toBe('bwrap');
    expect(await detectSandbox({ platform: 'linux', env: { UNCAGE_SANDBOX_KIND: 'seatbelt' }, run: runs(['bwrap']) })).toBe('seatbelt');
  });
});
