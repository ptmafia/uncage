import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function checkReleasePlan(plan, expectedTag) {
  if (plan?.version !== 1 || !Array.isArray(plan.plan) || !plan.plan.every(Array.isArray)) {
    throw new Error('Unsupported Changesets publish plan');
  }
  for (const release of plan.plan.flat()) {
    if (release?.kind === 'tag-only') continue;
    if (release?.kind !== 'publish') throw new Error('Unsupported Changesets release kind');
    const versionMatches = expectedTag === 'next'
      ? /^\d+\.\d+\.\d+-next\.\d+$/.test(release.version)
      : /^\d+\.\d+\.\d+$/.test(release.version);
    if (release.tag !== expectedTag || !versionMatches) {
      throw new Error(`${release.name}@${release.version} targets ${release.tag}. Expected a ${expectedTag} release.`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , file, expectedTag] = process.argv;
  if (!file || !['next', 'latest'].includes(expectedTag)) throw new Error('Usage: check-release-plan <plan.json> <next|latest>');
  checkReleasePlan(JSON.parse(readFileSync(file, 'utf8')), expectedTag);
}
