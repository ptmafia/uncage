import { describe, expect, it } from 'vitest';
import { PROTOCOL, compareVersion, negotiate } from './version.js';

describe('version', () => {
  it('negotiate picks the highest common version', () => {
    expect(negotiate({ min: [1, 0], max: [1, 3] }, { min: [1, 2], max: [2, 0] })).toEqual([1, 3]);
    expect(negotiate({ min: [1, 0], max: [1, 0] }, { min: [2, 0], max: [2, 1] })).toBeNull();
  });
  it('compareVersion orders by major then minor', () => {
    expect(compareVersion([1, 0], [1, 1])).toBe(-1);
    expect(compareVersion([2, 0], [1, 9])).toBe(1);
    expect(compareVersion([1, 2], [1, 2])).toBe(0);
  });
  it('PROTOCOL is 1.0', () => {
    expect(PROTOCOL).toEqual({ min: [1, 0], max: [1, 0] });
  });
});
