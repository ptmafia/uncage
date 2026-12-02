import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isSafeRelativePath, neutralizeSkillMarkdown, SKILL_NAME_PATTERN, type SkillSpec } from '../runtime.js';

const inside = (root: string, p: string): boolean => {
  const r = relative(root, p);
  // `..a` is a name below root; only `..` itself or a `../` prefix leaves it.
  return r !== '' && r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

const isMarkdownPath = (p: string): boolean => /\.(md|markdown|mdx)$/i.test(p);

function skillMd(s: SkillSpec): string {
  // A JSON string is a valid YAML double-quoted scalar.
  const md = neutralizeSkillMarkdown(s.markdown);
  const body = md.endsWith('\n') ? md : `${md}\n`;
  return `---\nname: ${s.name}\ndescription: ${JSON.stringify(s.description)}\n---\n\n${body}`;
}

/**
 * Writes each skill to `<root>/<name>/` (`SKILL.md` with `name`/`description` frontmatter, plus its
 * files), replacing that folder. The caller picks `root` (a run's scratch dir, never the
 * workspace); it is created when missing. Nothing outside the skill folders is touched. Names must
 * match `[a-z0-9-]{1,64}`; file paths are checked lexically and on disk (realpath), and files are
 * created exclusively so a symlink is never followed. Markdown is neutralized (no inline shell).
 * Everything is validated before anything is written. Returns each skill's absolute folder.
 */
export async function materializeSkills(root: string, skills: SkillSpec[]): Promise<Array<{ name: string; dir: string }>> {
  for (const s of skills) {
    if (!SKILL_NAME_PATTERN.test(s.name)) throw new Error(`invalid skill name: ${JSON.stringify(s.name)}`);
    const seen = new Set<string>();
    for (const f of s.files ?? []) {
      if (!isSafeRelativePath(f.path)) throw new Error(`invalid skill file path: ${JSON.stringify(f.path)}`);
      const key = f.path.toLowerCase();
      if (key === 'skill.md') throw new Error('skill file path collides with SKILL.md');
      if (seen.has(key)) throw new Error(`duplicate skill file path: ${f.path}`);
      seen.add(key);
    }
    // A file cannot also be a folder of another file (`a` and `a/b`).
    for (const key of seen) {
      for (const other of seen) if (other.startsWith(`${key}/`)) throw new Error(`skill file path is also a folder: ${key}`);
    }
  }
  if (new Set(skills.map((s) => s.name)).size !== skills.length) throw new Error('duplicate skill name');
  if (skills.length === 0) return [];
  await mkdir(root, { recursive: true });
  const realRoot = await realpath(root);

  const written: Array<{ name: string; dir: string }> = [];
  for (const s of skills) {
    const dir = join(realRoot, s.name);
    // rm does not follow a symlink at `dir`; it removes the link itself.
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    const realDir = await realpath(dir);
    if (!inside(realRoot, realDir)) throw new Error(`skill folder ${s.name} resolves outside the skills root`);
    await writeFile(join(realDir, 'SKILL.md'), skillMd(s), { flag: 'wx' });
    for (const f of s.files ?? []) {
      const target = resolve(realDir, ...f.path.split('/'));
      if (!inside(realDir, target)) throw new Error(`skill file path escapes the skill folder: ${f.path}`);
      const parent = dirname(target);
      await mkdir(parent, { recursive: true });
      const realParent = await realpath(parent);
      if (realParent !== realDir && !inside(realDir, realParent)) throw new Error(`skill file path escapes the skill folder: ${f.path}`);
      // 'wx': never write through an existing file or symlink.
      await writeFile(join(realParent, basename(target)), isMarkdownPath(f.path) ? neutralizeSkillMarkdown(f.content) : f.content, { flag: 'wx' });
    }
    written.push({ name: s.name, dir: realDir });
  }
  return written;
}
