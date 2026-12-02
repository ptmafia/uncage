import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function checkWebPages(origin, home, docs, sitemap, llms) {
  for (const [html, expectedPath] of [[home, '/'], [docs, '/docs/']]) {
    const link = html.match(/<link\b[^>]*\brel=["']canonical["'][^>]*>/i)?.[0];
    const href = link?.match(/\bhref=["']([^"']+)["']/i)?.[1];
    const canonical = href && new URL(href);
    if (!canonical || canonical.origin !== origin || canonical.pathname.replace(/\/?$/, '/') !== expectedPath) {
      throw new Error(`Unexpected canonical URL for ${expectedPath}: ${href ?? 'missing'}`);
    }
  }
  const links = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => new URL(match[1]));
  if (links.length === 0 || links.some((link) => link.origin !== origin)) throw new Error('Sitemap URLs must use the configured site origin');
  if (!llms.includes('Uncage') || !llms.includes(`${origin}/docs/`)) throw new Error('llms.txt must describe Uncage and link to the configured help site');
}

async function smoke() {
  const requested = process.env.SITE_URL || 'https://uncage-dev.vercel.app';
  const url = new URL(requested);
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('SITE_URL must be a bare HTTP(S) origin');
  }
  const paths = ['/', '/docs/', '/sitemap-index.xml', '/docs/llms.txt'];
  const dir = process.argv[2];
  const pages = dir
    ? paths.map((path) => readFileSync(resolve(dir, `.${path.endsWith('/') ? path + 'index.html' : path}`), 'utf8'))
    : await Promise.all(paths.map(async (path) => {
      const response = await fetch(new URL(path, url), { signal: AbortSignal.timeout(15000) });
      if (!response.ok || new URL(response.url).origin !== url.origin) throw new Error(`${path} returned ${response.status} at ${response.url}`);
      return response.text();
    }));
  checkWebPages(url.origin, ...pages);
  console.log(`Web smoke passed for ${url.origin}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await smoke();
