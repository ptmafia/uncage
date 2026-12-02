import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPrompt } from './input.js';

describe('buildPrompt', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uncage-claude-input-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('without attachments: the plain prompt', async () => {
    expect(await buildPrompt('hi', [])).toBe('hi');
  });

  it('images inline (base64), other files listed by path for Claude to read', async () => {
    const png = join(dir, 'a.png');
    const md = join(dir, 'b.md');
    writeFileSync(png, Buffer.from([1, 2, 3]));
    writeFileSync(md, '# b');
    const p = await buildPrompt('look', [
      { name: 'a.png', mediaType: 'image/png; x=y', path: png },
      { name: 'b.md', mediaType: 'text/markdown', path: md },
    ]);
    const messages: SDKUserMessage[] = [];
    for await (const m of p as AsyncIterable<SDKUserMessage>) messages.push(m);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.message.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
      { type: 'text', text: `look\n\nAttached files (read them with your tools):\n- ${md}` },
    ]);
  });

  it('rejects when a file is gone', async () => {
    await expect(buildPrompt('x', [{ name: 'gone.txt', mediaType: 'text/plain', path: join(dir, 'gone.txt') }])).rejects.toThrow();
  });
});
