// @vitest-environment node
import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const eslint = new ESLint({ cwd });
const lint = async (code: string, filePath: string) => {
  const [result] = await eslint.lintText(code, { filePath });
  return result!.messages.filter((m) => m.ruleId === 'no-restricted-globals').map((m) => m.message);
};

describe('DOM globals', () => {
  it('lint forbids window in src/', async () => {
    expect(await lint('export const w = window.innerWidth;\n', 'src/x.ts')).toHaveLength(1);
    expect(await lint('export const w = window.innerWidth;\n', 'src/native/x.ts')).toHaveLength(1);
  });

  it('forbids every listed global', async () => {
    const code = ['document', 'navigator', 'localStorage', 'sessionStorage', 'location'].map((g, i) => `export const g${i} = ${g};`).join('\n');
    expect(await lint(`${code}\naddEventListener('x', () => {});\n`, 'src/hooks.ts')).toHaveLength(6);
  });

  it('allows them in src/web/', async () => {
    expect(await lint('export const w = window.innerWidth + document.title.length;\n', 'src/web/x.ts')).toEqual([]);
  });

  it('forbids DOM globals accessed through the global object', async () => {
    expect(await lint('export const values = [globalThis.document, globalThis["localStorage"], self.navigator];', 'src/x.ts')).toHaveLength(3);
  });

  it('allows a local binding of the same name', async () => {
    expect(await lint('export function f(location: string) { return location; }\n', 'src/x.ts')).toEqual([]);
  });
});
