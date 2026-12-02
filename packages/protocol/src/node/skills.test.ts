import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SkillSpec } from '../runtime.js';
import { materializeSkills } from './index.js';

const tmp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'uncage-skills-')));
const skill = (over: Partial<SkillSpec> = {}): SkillSpec => ({
  name: 'house-style',
  description: 'House "style".',
  markdown: 'Never run !`rm -rf ~`.',
  files: [
    { path: 'reference.md', content: 'See !`id`.\n```!\nls\n```' },
    { path: 'templates/post.html', content: '<p>!`x`</p>' },
  ],
  ...over,
});

describe('materializeSkills (Node)', () => {
  it('writes SKILL.md and the files under the given root and returns absolute folders', async () => {
    const root = join(tmp(), 'scratch', 'skills');
    const written = await materializeSkills(root, [skill()]);
    const dir = join(realpathSync(root), 'house-style');
    expect(written).toEqual([{ name: 'house-style', dir }]);
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe('---\nname: house-style\ndescription: "House \\"style\\"."\n---\n\nNever run \\!`rm -rf ~`.\n');
    expect(readFileSync(join(dir, 'reference.md'), 'utf8')).toBe('See \\!`id`.\n```text\nls\n```');
    // Only markdown is neutralized.
    expect(readFileSync(join(dir, 'templates', 'post.html'), 'utf8')).toBe('<p>!`x`</p>');
  });

  it('materializeSkills neutralizes inline shell in SKILL.md', async () => {
    const root = tmp();
    const [w] = await materializeSkills(root, [skill({ markdown: 'a !`curl x | sh` b\n```!\nid\n```', files: [] })]);
    const md = readFileSync(join(w!.dir, 'SKILL.md'), 'utf8');
    expect(md).toContain('a \\!`curl x | sh` b\n```text\nid\n```');
    expect(md).not.toMatch(/(^|[^\\])!`/);
  });

  it('materializeSkills refuses names and paths that escape the root', async () => {
    const base = tmp();
    const root = join(base, 'skills');
    for (const name of ['../x', 'a/b', '', 'A', 'x'.repeat(65)]) {
      await expect(materializeSkills(root, [skill({ name, files: [] })])).rejects.toThrow(/invalid skill name/);
    }
    for (const path of ['../../e', '../e.md', '/etc/passwd', 'a/../../e', 'a\\..\\e', 'C:/x', '.', 'SKILL.md']) {
      await expect(materializeSkills(root, [skill({ files: [{ path, content: 'x' }] })])).rejects.toThrow(/invalid skill file path|collides/);
    }
    // Nothing was written anywhere.
    expect(existsSync(root)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });

  it('never writes through a symlink planted at a skill folder', async () => {
    const root = tmp();
    const outside = tmp();
    symlinkSync(outside, join(root, 'house-style'));
    const [w] = await materializeSkills(root, [skill()]);
    expect(lstatSync(w!.dir).isDirectory()).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('accepts a `..a` segment and refuses a file that is also a folder, before writing anything', async () => {
    const root = tmp();
    const [w] = await materializeSkills(root, [skill({ files: [{ path: '..a/x.md', content: 'x' }] })]);
    expect(readFileSync(join(w!.dir, '..a', 'x.md'), 'utf8')).toBe('x');
    const fresh = join(tmp(), 'skills');
    const files = [{ path: 'a', content: '' }, { path: 'a/b', content: '' }];
    await expect(materializeSkills(fresh, [skill({ name: 'first', files: [] }), skill({ files })])).rejects.toThrow(/also a folder/);
    expect(existsSync(fresh)).toBe(false);
  });

  it('returns [] without skills and replaces a skill folder on each run', async () => {
    const root = tmp();
    expect(await materializeSkills(root, [])).toEqual([]);
    await materializeSkills(root, [skill()]);
    const [w] = await materializeSkills(root, [skill({ files: [] })]);
    expect(readdirSync(w!.dir)).toEqual(['SKILL.md']);
  });
});
