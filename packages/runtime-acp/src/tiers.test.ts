import { describe, expect, it } from 'vitest';
import { acpPermissions, acpTier, isKnownMode, looseness } from './tiers.js';

const ALL = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];

describe('acpTier', () => {
  it('read: plan if offered, else default; refuses edits and commands; exact only with plan', () => {
    expect(acpTier('read', ALL)).toEqual({ mode: 'plan', autoAllowKinds: [], autoDenyKinds: ['edit', 'delete', 'move', 'execute'], exact: true });
    expect(acpTier('read', ['default', 'acceptEdits'])).toMatchObject({ mode: 'default', exact: false });
    expect(acpTier('read', [])).toMatchObject({ mode: null, exact: false });
  });

  it('write and grant: acceptEdits if offered, else default; allow edits; exact only with acceptEdits', () => {
    for (const p of ['write', 'grant'] as const) {
      expect(acpTier(p, ALL)).toEqual({ mode: 'acceptEdits', autoAllowKinds: ['edit', 'delete', 'move'], autoDenyKinds: [], exact: true });
      expect(acpTier(p, ['default', 'plan'])).toMatchObject({ mode: 'default', exact: false });
      expect(acpTier(p, ['ask', 'code'])).toMatchObject({ mode: null, exact: false });
    }
  });

  it('never picks bypassPermissions', () => {
    for (const p of ['read', 'write', 'grant'] as const) expect(acpTier(p, ['bypassPermissions']).mode).toBeNull();
  });
});

describe('looseness', () => {
  it('orders the known modes; unknown modes are looser than any', () => {
    expect(looseness('plan')).toBeLessThan(looseness('default'));
    expect(looseness('default')).toBeLessThan(looseness('acceptEdits'));
    expect(looseness('acceptEdits')).toBeLessThan(looseness('bypassPermissions'));
    expect(looseness('architect')).toBe(Number.POSITIVE_INFINITY);
    expect(isKnownMode('auto')).toBe(true);
    expect(isKnownMode('architect')).toBe(false);
  });
});

describe('acpPermissions', () => {
  it('before any session: the preferred modes, not exact; then what the agent offers, exact only when pinned', () => {
    expect(acpPermissions(null)).toEqual({
      read: { native: 'plan', exact: false },
      write: { native: 'acceptEdits', exact: false },
      grant: { native: 'acceptEdits', exact: false },
    });
    // Without the agent's own rules pinned, no tier is exact.
    for (const t of Object.values(acpPermissions(ALL))) expect(t.exact).toBe(false);
    expect(acpPermissions(ALL, true)).toEqual({
      read: { native: 'plan', exact: true },
      write: { native: 'acceptEdits', exact: true },
      grant: { native: 'acceptEdits', exact: true },
    });
    expect(acpPermissions([])).toEqual({
      read: { native: 'default', exact: false },
      write: { native: 'default', exact: false },
      grant: { native: 'default', exact: false },
    });
  });
});
