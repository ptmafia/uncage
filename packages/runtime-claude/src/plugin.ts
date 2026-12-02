import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SkillSpec } from '@uncage/protocol';
import { materializeSkills } from '@uncage/protocol/node';

/** The name Claude Code shows the site's skills under (`uncage-site:<skill>`). */
export const SKILLS_PLUGIN_NAME = 'uncage-site';

/**
 * Writes the site's skills as a local Claude Code plugin at `dir` (a run's scratch dir, never the
 * workspace): `<dir>/.claude-plugin/plugin.json` and `<dir>/skills/<name>/` (neutralized by
 * `materializeSkills`, which validates every skill before anything is written). Returns `dir`.
 */
export async function writeSkillsPlugin(dir: string, skills: SkillSpec[]): Promise<string> {
  await materializeSkills(join(dir, 'skills'), skills);
  await mkdir(join(dir, '.claude-plugin'), { recursive: true });
  await writeFile(join(dir, '.claude-plugin', 'plugin.json'), `${JSON.stringify({ name: SKILLS_PLUGIN_NAME, version: '1.0.0' }, null, 2)}\n`);
  return dir;
}
