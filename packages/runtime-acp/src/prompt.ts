import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { ContentBlock, PromptCapabilities } from '@agentclientprotocol/sdk';
import type { RunAttachment } from '@uncage/protocol';

const isText = (mediaType: string): boolean => mediaType.startsWith('text/') || /^application\/(json|xml|yaml|x-yaml|javascript)\b/.test(mediaType);

/** An attachment the agent cannot take (`promptCapabilities`), or undefined when all can go. */
export function unsupportedAttachment(attachments: RunAttachment[], caps: PromptCapabilities | undefined): RunAttachment | undefined {
  return attachments.find((a) => (a.mediaType.startsWith('image/') ? caps?.image !== true : caps?.embeddedContext !== true));
}

/**
 * The `session/prompt` blocks of a run: the skills preamble (when any), the prompt text, then each
 * attachment: images as base64 `image` blocks (`promptCapabilities.image`), other files embedded
 * as `resource` blocks (`promptCapabilities.embeddedContext`; text as text, anything else as a
 * base64 blob). Check `unsupportedAttachment` first.
 */
export async function toPromptBlocks(o: { preamble: string; prompt: string; attachments: RunAttachment[] }): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];
  if (o.preamble !== '') blocks.push({ type: 'text', text: o.preamble });
  blocks.push({ type: 'text', text: o.prompt });
  for (const a of o.attachments) {
    const data = await readFile(a.path);
    if (a.mediaType.startsWith('image/')) {
      blocks.push({ type: 'image', data: data.toString('base64'), mimeType: a.mediaType });
      continue;
    }
    const uri = pathToFileURL(a.path).href;
    blocks.push({
      type: 'resource',
      resource: isText(a.mediaType) ? { uri, mimeType: a.mediaType, text: data.toString('utf8') } : { uri, mimeType: a.mediaType, blob: data.toString('base64') },
    });
  }
  return blocks;
}
