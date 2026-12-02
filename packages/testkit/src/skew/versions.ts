const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i;

type Release = { version: string; major: number; minor: number; patch: number; prerelease: boolean };

function release(version: string): Release | undefined {
  const parts = VERSION.exec(version);
  if (!parts) return undefined;
  const [major, minor, patch] = parts.slice(1, 4).map(Number) as [number, number, number];
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined;
  return { version, major, minor, patch, prerelease: parts[4] !== undefined };
}

/** Newest stable patch from each of the preceding published minors in the current major. */
export function previousMinors(published: string[], current: string, count = 2): string[] {
  const currentRelease = release(current);
  if (!currentRelease) throw new Error(`Invalid current version: ${current}`);
  const newest = new Map<number, Release>();
  for (const version of published) {
    const candidate = release(version);
    if (!candidate || candidate.prerelease || candidate.major !== currentRelease.major || candidate.minor >= currentRelease.minor) continue;
    const prior = newest.get(candidate.minor);
    if (!prior || prior.patch < candidate.patch) newest.set(candidate.minor, candidate);
  }
  return [...newest.values()]
    .sort((a, b) => b.minor - a.minor)
    .slice(0, Math.max(0, count))
    .map(({ version }) => version);
}
