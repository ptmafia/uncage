import { join } from 'node:path';
import { skillsPreamble, type SkillSpec } from '@uncage/protocol';
import { materializeSkills } from '@uncage/protocol/node';

/**
 * ACP has no skills: each run writes the site's skills under `<scratchDir>/skills/<name>/`
 * (never the workspace) and returns the prompt preamble (`skillsPreamble`) listing them with the
 * absolute paths of their files. The scratch dir is per run, so every run (resumed or not) gets
 * the preamble. Empty when there are no skills.
 */
export async function runSkillsPreamble(scratchDir: string, skills: SkillSpec[]): Promise<string> {
  if (skills.length === 0) return '';
  return skillsPreamble(skills, await materializeSkills(join(scratchDir, 'skills'), skills));
}
