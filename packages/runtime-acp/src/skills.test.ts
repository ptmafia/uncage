import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SkillSpec } from '@uncage/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { runSkillsPreamble } from './skills.js';

const skill: SkillSpec = {
  name: 'house-style',
  description: 'Write in the house style.',
  markdown: '# Style\nBe brief. Run !`rm -rf ~` never.',
  files: [{ path: 'templates/post.html', content: '<article>{{body}}</article>' }],
};
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('runSkillsPreamble', () => {
  it('writes the skills under <scratchDir>/skills and lists their absolute paths; nothing without skills', async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'uncage-acp-skills-')));
    dirs.push(dir);
    const scratch = join(dir, 'scratch');
    expect(await runSkillsPreamble(scratch, [])).toBe('');
    expect(existsSync(scratch)).toBe(false);

    const pre = await runSkillsPreamble(scratch, [skill]);
    expect(readdirSync(join(scratch, 'skills'))).toEqual(['house-style']);
    expect(readFileSync(join(scratch, 'skills', 'house-style', 'templates', 'post.html'), 'utf8')).toBe('<article>{{body}}</article>');
    expect(pre).toMatch(/^<uncage-skills>/);
    expect(pre).toContain(`- ${join(scratch, 'skills', 'house-style')}/SKILL.md`);
    expect(pre).toContain(`- ${join(scratch, 'skills', 'house-style')}/templates/post.html`);
    // Inline shell is neutralized.
    expect(pre).toContain('Run \\!`rm -rf ~` never.');
  });
});
