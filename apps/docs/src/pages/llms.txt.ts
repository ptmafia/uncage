import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { isApiPage, mdUrl, slugOf, type DocsEntry } from '../lib/markdown';
import { SITE_URL, sections } from '../nav.mjs';

/** https://llmstxt.org: a title, a summary, then sections of links with one-line descriptions. */
export const GET: APIRoute = async () => {
  const entries = await getCollection('docs');
  const bySlug = new Map(entries.map((e) => [slugOf(e), e]));
  const line = (e: DocsEntry) => `- [${e.data.title}](${mdUrl(slugOf(e))}): ${e.data.description ?? ''}`.trimEnd();

  const out: string[] = [
    '# Uncage',
    '',
    '> Uncage 1.0 connects a site to an agent running on the user’s computer. In Connected Mode, mount the hub on the site, pair using `uncage connect <url>`, and confirm the capability grant on the computer. In Local Mode, `uncage serve --workspace <path>` runs an embedded hub and chat on loopback. The hub stores the event log; the agent checks its local grant for each run.',
    '',
    'Every page is plain markdown at the URLs below. All pages in one file: ' + `${SITE_URL}/llms-full.txt` + '. A ready-made skill for coding agents ("Integrate Uncage into a website"): ' + `${SITE_URL}/skills/uncage/SKILL.md` + '.',
    '',
    'Packages: `@uncage/hub` (browser and agent endpoints), `@uncage/react-ui` (chat and pairing UI), `@uncage/react` (headless state), `@uncage/client` (transport), `@uncage/cli` (install, pair and serve), `@uncage/agent` (local grants and runtime host) and `@uncage/protocol` (wire types).',
    '',
  ];
  const home = bySlug.get('');
  if (home) out.push('## Overview', '', line(home), '');
  for (const sec of sections) {
    out.push(`## ${sec.label}`, '');
    for (const slug of sec.items) {
      const e = bySlug.get(slug);
      if (!e) throw new Error(`llms.txt: no page "${slug}"`);
      out.push(line(e));
    }
    out.push('');
  }
  const api = entries.filter((e) => isApiPage(e) && /^api\/[^/]+$/.test(e.id)).sort((a, b) => a.id.localeCompare(b.id));
  out.push('## Optional', '');
  out.push(`- [简体中文 (zh-CN) overview](${mdUrl('zh-cn')}): Chinese versions of the overview, quickstarts and concepts live under /zh-cn/.`);
  out.push(`- [日本語 (ja) overview](${mdUrl('ja')}): Japanese versions of the overview, quickstarts and concepts live under /ja/.`);
  for (const e of api) out.push(`- [API: ${e.data.title}](${mdUrl(slugOf(e))}): Generated TypeScript API reference.`);
  out.push('');
  return new Response(out.join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
