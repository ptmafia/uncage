import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { RunAttachment } from '@uncage/protocol';

type ContentBlocks = Exclude<SDKUserMessage['message']['content'], string>;
type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
const IMAGE_TYPES = new Set<string>(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** `image/png; x=y` → `image/png`. */
const baseType = (mime: string): string => mime.split(';')[0]!.trim().toLowerCase();

/**
 * The SDK prompt for one run. Without attachments it is the plain prompt string; otherwise a single
 * streaming-input user message: the images Claude reads inline (base64), then the prompt text, with
 * every other file listed by absolute path for Claude to read with its tools. Rejects when an
 * attachment can't be read.
 */
export async function buildPrompt(prompt: string, atts: RunAttachment[]): Promise<string | AsyncIterable<SDKUserMessage>> {
  if (atts.length === 0) return prompt;
  const images = atts.filter((a) => IMAGE_TYPES.has(baseType(a.mediaType)));
  const files = atts.filter((a) => !IMAGE_TYPES.has(baseType(a.mediaType)));
  // Claude reads files itself later; fail now (before spawning) if one is already gone.
  await Promise.all(files.map((f) => access(f.path, constants.R_OK)));
  const content: ContentBlocks = await Promise.all(
    images.map(async (a) => ({
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: baseType(a.mediaType) as ImageMediaType, data: (await readFile(a.path)).toString('base64') },
    })),
  );
  const listing = files.length ? `\n\nAttached files (read them with your tools):\n${files.map((f) => `- ${f.path}`).join('\n')}` : '';
  content.push({ type: 'text', text: prompt + listing });
  const message: SDKUserMessage = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
  return (async function* () {
    yield message;
  })();
}
