import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isTranslatedId, stripMdx, toMarkdownLinks } from '../src/lib/markdown.ts';
import { ACP_PRESETS } from '@uncage/runtime-acp';
import { SITE_URL, sections, siteOrigin } from '../src/nav.mjs';

describe('toMarkdownLinks', () => {
  it('rewrites only /docs/ page links to absolute .md URLs', () => {
    const out = toMarkdownLinks('[a](/docs/guides/x/#h) [b](/api/uncage/agent)');
    expect(out).toBe(`[a](${SITE_URL}/guides/x.md#h) [b](/api/uncage/agent)`);
    expect(out).toContain('/docs/guides/x.md#h');
  });

  it('keeps file links as they are, without .md', () => {
    expect(toMarkdownLinks('[s](/docs/skills/uncage/SKILL.md)')).toBe(`[s](${SITE_URL}/skills/uncage/SKILL.md)`);
  });
});

describe('stripMdx', () => {
  it('drops imports and components, keeps screenshot alt text', () => {
    const out = stripMdx("import { Image } from 'astro:assets';\n\nHi\n\n<DemoLink />\n\n<Image src={a} alt=\"A card\" />\n");
    expect(out).toBe('Hi\n\n*(Screenshot: A card)*\n');
  });
});

describe('stripMdx robustness', () => {
  it('handles multi-line imports, props and single-quoted or expression alt', () => {
    const src = "import {\n  A,\n  B,\n} from 'x';\nimport c from './c.png';\n\n<Demo url=\"x\" />\n\n<Image src={c} alt='Single' width={3} />\n<Image\n  src={c}\n  alt={\"Braced\"}\n/>\n\nText\n";
    const out = stripMdx(src);
    expect(out).not.toMatch(/^import/m);
    expect(out).not.toMatch(/<[A-Z]/);
    expect(out).not.toContain("from '");
    expect(out).not.toMatch(/^\s*[A-Z],/m);
    expect(out).toContain('*(Screenshot: Single)*');
    expect(out).toContain('*(Screenshot: Braced)*');
  });

  it('leaves no import or component in the try-the-demo page', () => {
    const mdx = readFileSync(new URL('../src/content/docs/start/try-the-demo.mdx', import.meta.url), 'utf8');
    const out = stripMdx(mdx.replace(/^---[\s\S]*?---\n/, ''));
    expect(out).not.toMatch(/^import/m);
    expect(out).not.toMatch(/<[A-Z]/);
  });
});

describe('stripMdx imports', () => {
  it('removes multi-line and side-effect imports completely', () => {
    expect(stripMdx("import {\n  A,\n  B,\n} from 'x';\n\nText\n")).toBe('Text\n');
    expect(stripMdx("import './a.css';\nimport D, { E } from \"y\"\nText\n")).toBe('Text\n');
  });
});

describe('isTranslatedId', () => {
  it('covers zh-cn and ja, not English or api', () => {
    for (const id of ['zh-cn/index', 'ja/start/x', 'ja', 'zh-cn']) expect(isTranslatedId(id)).toBe(true);
    for (const id of ['index', 'start/x', 'api/hub/index', 'jaws/x']) expect(isTranslatedId(id)).toBe(false);
  });
});

describe('the ACP guide', () => {
  it('describes runtime availability and keeps preset commands in sync', () => {
    for (const locale of ['', 'zh-cn/', 'ja/']) {
      const page = readFileSync(new URL(`../src/content/docs/${locale}guides/use-any-acp-agent.md`, import.meta.url), 'utf8');
      for (const preset of ACP_PRESETS) {
        expect(page).toContain(`\`${preset.id}\``);
        expect(page).toContain(preset.displayName);
        expect(page).toContain(`\`${preset.command.join(' ')}\``);
      }
      for (const term of ['uncage runtimes list --all', 'uncage runtimes add', 'not_installed', 'auth_required']) {
        expect(page, term).toContain(term);
      }
    }
  });
});

describe('the deploy pages', () => {
  const apps = {
    'deploy/node': ['toNodeHandler', 'attachWebSocket', 'postgresHubStore'],
    'deploy/vercel': ['hub.handle', 'UNCAGE_FAAS', 'hub.sweep'],
    'deploy/cloudflare-workers': ['hub.handle', 'waitUntil', 'hub.sweep'],
    'deploy/other-fetch-platforms': ['hub.handle', 'bus:', 'waitUntil'],
  };

  it('documents mounting, storage or platform maintenance for each deployment', () => {
    for (const [slug, terms] of Object.entries(apps)) {
      for (const locale of ['', 'zh-cn/', 'ja/']) {
        const page = readFileSync(new URL(`../src/content/docs/${locale}${slug}.md`, import.meta.url), 'utf8');
        for (const term of terms) expect(page, `${locale}${slug}`).toContain(term);
      }
    }
  });

  it('links deployment modes, current migration and the archive from the sidebar', () => {
    const items = sections.flatMap((s) => s.items);
    for (const slug of ['start/choose-deployment-mode', 'reference/migrate-from-0x', 'archive/0x', ...Object.keys(apps)]) {
      expect(items).toContain(slug);
    }
  });
});

describe('the install page', () => {
  const page = (loc: string) => readFileSync(new URL(`../src/content/docs/${loc}start/install-on-your-computer.md`, import.meta.url), 'utf8');

  it('covers the candidate install, runtime check, pairing and per-user service on all platforms', () => {
    for (const loc of ['', 'zh-cn/', 'ja/']) {
      for (const term of [
        'npm install -g @uncage/cli@next',
        'uncage doctor --sandbox',
        'uncage connect',
        'uncage service install',
        'uncage service status',
        'uncage service uninstall',
        'launchd',
        'systemd',
        'uncage serve --workspace',
      ]) expect(page(loc), `${loc}${term}`).toContain(term);
      expect(page(loc)).toMatch(/Windows/);
    }
  });

  it('the install page is in the sidebar after Try the demo', () => {
    const start = sections.find((s) => s.label === 'Start here')!.items;
    expect(start.indexOf('start/install-on-your-computer')).toBe(start.indexOf('start/try-the-demo') + 1);
  });

  it('no page says the agent is macOS only any more', () => {
    for (const loc of ['', 'zh-cn/', 'ja/']) {
      for (const slug of ['index.md', 'start/try-the-demo.mdx', 'start/how-it-works.md', 'start/quickstart-connected.md', 'guides/custom-ui.md', 'guides/local-policy.md']) {
        const text = readFileSync(new URL(`../src/content/docs/${loc}${slug}`, import.meta.url), 'utf8');
        expect(text, `${loc}${slug}`).not.toMatch(/macOS only|A Mac \(|on your Mac|coming soon|仅支持 macOS|只在 macOS|即将支持|macOSのみ|近日対応/);
      }
    }
  });
});


describe('canonical origin', () => {
  it('accepts a bare HTTPS origin including an optional trailing slash', () => {
    expect(siteOrigin('https://docs.example.test')).toBe('https://docs.example.test');
    expect(siteOrigin('https://docs.example.test/')).toBe('https://docs.example.test');
  });

  it.each([
    'https://docs.example.test/docs',
    'https://user@docs.example.test',
    'https://docs.example.test/?preview=1',
    'https://docs.example.test/#guide',
    'http://docs.example.test',
    'docs.example.test',
  ])('rejects a noncanonical origin (%s)', (value) => {
    expect(() => siteOrigin(value)).toThrow('SITE_URL must be a canonical HTTPS origin');
  });
});

describe('plain Markdown examples', () => {
  it('retains imports and JSX inside a code fence while removing MDX-only imports', () => {
    const example = '```tsx\nimport { AgentChat } from "@uncage/react-ui";\n<AgentChat />\n```';
    expect(stripMdx("import DemoLink from './DemoLink.astro';\n\n" + example)).toBe(example);
  });
});
