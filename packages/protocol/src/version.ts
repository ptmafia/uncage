import { z } from 'zod';

export type ProtocolVersion = readonly [major: number, minor: number];
export type ProtocolRange = { min: ProtocolVersion; max: ProtocolVersion };

export const PROTOCOL: ProtocolRange = { min: [1, 0], max: [1, 0] };

export function compareVersion(a: ProtocolVersion, b: ProtocolVersion): -1 | 0 | 1 {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return 0;
}

/** Highest version contained in both ranges, or null when they do not overlap. */
export function negotiate(local: ProtocolRange, remote: ProtocolRange): ProtocolVersion | null {
  const lo = compareVersion(local.min, remote.min) >= 0 ? local.min : remote.min;
  const hi = compareVersion(local.max, remote.max) <= 0 ? local.max : remote.max;
  return compareVersion(lo, hi) <= 0 ? hi : null;
}

/** `[major, minor]` on the wire. */
export const VersionSchema = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]);
/** `{ min, max }` on the wire (an agent's supported range in `hello`). */
export const ProtocolRangeSchema = z.looseObject({ min: VersionSchema, max: VersionSchema });
