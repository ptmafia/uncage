/**
 * Plain-markdown versions of the pages, for coding agents: `/<page>.md`, `/llms.txt`,
 * `/llms-full.txt`. The source of every page is already markdown (no MDX), so the raw body is
 * served as is, with the title and description on top and site links made absolute (pointing at
 * the `.md` version of the target page).
 */
import type { CollectionEntry } from 'astro:content';
import { SITE_URL, translatedLocales } from '../nav.mjs';

export type DocsEntry = CollectionEntry<'docs'>;

/** `index` → '', `zh-cn/index` → 'zh-cn', anything else unchanged. */
export function slugOf(entry: DocsEntry): string {
  return entry.id.replace(/(^|\/)index$/, '');
}

/** Path of the markdown version, relative to the site root: '' → 'index.md'. */
export function mdPathOf(slug: string): string {
  return slug === '' ? 'index.md' : `${slug}.md`;
}

export const htmlUrl = (slug: string): string => `${SITE_URL}/${slug === '' ? '' : `${slug}/`}`;
export const mdUrl = (slug: string): string => `${SITE_URL}/${mdPathOf(slug)}`;

/** `](/docs/guides/x/#a)` → `](https://…/docs/guides/x.md#a)`. Other links are left alone. */
export function toMarkdownLinks(body: string): string {
  return body.replace(/\]\(\/docs\/([^)\s#]*?)\/?(#[^)\s]*)?\)/g, (_m, path: string, hash: string | undefined) => {
    const isFile = /\.[a-z]+$/i.test(path);
    const target = isFile ? `${SITE_URL}/${path}` : mdUrl(path);
    return `](${target}${hash ?? ''})`;
  });
}

/** MDX pages (imports, `<Image>`, components) become plain markdown: screenshots turn into their alt text. */
export function stripMdx(body: string): string {
  // Transform prose separately so TypeScript imports and JSX in runnable examples survive.
  let offset = 0;
  let output = '';
  for (const fence of body.matchAll(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm)) {
    output += stripMdxProse(body.slice(offset, fence.index)) + fence[0];
    offset = fence.index + fence[0].length;
  }
  return (output + stripMdxProse(body.slice(offset))).replace(/^\n+/, '');
}

function stripMdxProse(body: string): string {
  return body
    .replace(/^import\s+(?:[^'"\n]*?\sfrom\s+)?['"][^'"\n]+['"];?[ \t]*\n?/gm, '') // side-effect imports and single-line imports
    .replace(/^import\s[^'"]*?\sfrom\s+['"][^'"\n]+['"];?[ \t]*\n?/gm, '') // multi-line imports
    .replace(/<Image\b[^>]*?\balt=(?:"([^"]*)"|'([^']*)'|\{\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)\s*\})[^>]*?\/>/gs, (_m, ...g) => `*(Screenshot: ${g.slice(0, 5).find((x) => x) ?? ''})*`)
    .replace(/^[ \t]*<[A-Z][\w.]*(?:\s[^>]*)?\/>[ \t]*$\n?/gms, '') // self-closing components, with props
    .replace(/\n{3,}/g, '\n\n');
}

export function toMarkdown(entry: DocsEntry): string {
  const { title, description } = entry.data;
  const body = toMarkdownLinks(stripMdx((entry.body ?? '').trim()));
  const head = `# ${title}\n\n${description ? `> ${description}\n\n` : ''}`;
  const source = `<!-- ${htmlUrl(slugOf(entry))} -->\n\n`;
  return `${head}${source}${body}\n`;
}

export const isApiPage = (entry: DocsEntry): boolean => entry.id.startsWith('api/');
export const isTranslatedId = (id: string): boolean => translatedLocales.some((l) => id === l || id.startsWith(`${l}/`));
export const isTranslatedPage = (entry: DocsEntry): boolean => isTranslatedId(entry.id);
