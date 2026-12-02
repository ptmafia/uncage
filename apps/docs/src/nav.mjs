// @ts-check
import { URL } from 'node:url';

/**
 * The site's reading order: the sidebar (astro.config.mjs) and /llms.txt + /llms-full.txt are built
 * from this one list, so agents read the pages in the same order people do.
 */
/** @param {string} value */
export function siteOrigin(value) {
  const origin = URL.parse(value);
  if (!origin || origin.protocol !== 'https:' || value.replace(/\/+$/, '') !== origin.origin) {
    throw new Error('SITE_URL must be a canonical HTTPS origin such as https://uncage-dev.vercel.app.');
  }
  return origin.origin;
}

export const SITE_ORIGIN = siteOrigin(process.env.SITE_URL || 'https://uncage-dev.vercel.app');
export const SITE_URL = `${SITE_ORIGIN}/docs`;

/** Locale directories of the translated pages (English is the root). */
export const translatedLocales = ['zh-cn', 'ja'];

/**
 * Pages that exist in English only (generated or release-process content). zh-cn and ja fall back to
 * the English page automatically (Starlight shows it with a notice); scripts/check-i18n.ts skips them.
 */
export const englishOnly = ['reference/changelog', 'guides/ci-and-releases'];
export const isEnglishOnly = (/** @type {string} */ slug) => slug.startsWith('api/') || englishOnly.includes(slug);

/** @type {Array<{ label: string; zh: string; ja: string; items: string[] }>} */
export const sections = [
  {
    label: 'Start here',
    zh: '开始',
    ja: 'はじめに',
    items: ['start/how-it-works', 'start/choose-deployment-mode', 'start/quickstart-connected', 'start/quickstart-local', 'start/try-the-demo', 'start/install-on-your-computer', 'start/for-coding-agents'],
  },
  {
    label: 'Deploy',
    zh: '部署',
    ja: 'デプロイ',
    items: ['deploy/node', 'deploy/vercel', 'deploy/cloudflare-workers', 'deploy/other-fetch-platforms'],
  },
  {
    label: 'Concepts',
    zh: '概念',
    ja: 'コンセプト',
    items: ['concepts', 'concepts/pairing', 'concepts/grants', 'concepts/trust-model', 'reference/glossary'],
  },
  {
    label: 'Guides',
    zh: '指南',
    ja: 'ガイド',
    items: [
      'guides/mount-the-hub',
      'guides/auth-and-device-approval',
      'guides/react-native',
      'guides/authenticate-apps',
      'guides/push-notifications',
      'guides/browser-extension',
      'guides/one-click-connect',
      'guides/define-tools',
      'guides/write-skills',
      'guides/multi-node',
      'guides/custom-ui',
      'guides/local-policy',
      'guides/use-any-acp-agent',
      'guides/ci-and-releases',
    ],
  },
  {
    label: 'Reference',
    zh: '参考',
    ja: 'リファレンス',
    items: [
      'reference/cli',
      'reference/local-mode',
      'reference/background-service',
      'reference/agent-protocol',
      'reference/attachments',
      'reference/client',
      'reference/http-api',
      'reference/errors',
      'reference/pairing-ui',
      'reference/push-and-app-tokens',
      'reference/react',
      'reference/react-ui',
      'reference/runtimes',
      'reference/sandbox',
      'reference/security',
      'reference/troubleshooting',
      'reference/migrate-from-0x',
      'reference/changelog',
    ],
  },
  { label: 'Archive', zh: '归档', ja: 'アーカイブ', items: ['archive/0x'] },
];
