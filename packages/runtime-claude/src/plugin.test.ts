import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeSkillsPlugin } from './plugin.js';

describe('writeSkillsPlugin', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uncage-claude-plugin-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes plugin.json and the skills, neutralized', async () => {
    const root = join(dir, 'claude-plugin');
    expect(await writeSkillsPlugin(root, [{ name: 'greet', description: 'Greets "you"', markdown: 'Say hi. !`whoami`', files: [{ path: 'a/b.txt', content: 'x' }] }])).toBe(root);
    expect(JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'))).toEqual({ name: 'uncage-site', version: '1.0.0' });
    const md = readFileSync(join(root, 'skills', 'greet', 'SKILL.md'), 'utf8');
    expect(md).toBe('---\nname: greet\ndescription: "Greets \\"you\\""\n---\n\nSay hi. \\!`whoami`\n');
    expect(readFileSync(join(root, 'skills', 'greet', 'a', 'b.txt'), 'utf8')).toBe('x');
  });

  it('an invalid skill writes nothing', async () => {
    const root = join(dir, 'claude-plugin');
    await expect(writeSkillsPlugin(root, [{ name: '../evil', description: '', markdown: '' }])).rejects.toThrow(/invalid skill name/);
    expect(existsSync(root)).toBe(false);
  });
});
