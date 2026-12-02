import { DEFAULT_MANIFEST, type CapabilityManifest, type RuntimeMeta } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { grantText, type GrantTextInput } from './confirm-text.js';
import { siteIdentity } from './identity.js';

const meta = (id: string, displayName: string, modelHosts: string[]): RuntimeMeta => ({
  id,
  displayName,
  stateEnv: null,
  credentialEnv: [],
  requiredEnv: [],
  modelHosts,
});
const CLAUDE = meta('claude', 'Claude Code', ['api.anthropic.com']);
const CODEX = meta('codex', 'Codex', ['api.openai.com', 'chatgpt.com']);

const MANIFEST: CapabilityManifest = {
  version: 2,
  files: 'workspace',
  network: { allow: ['api.example.net', '*.cdn.example.net'] },
  shell: 'workspace',
  tools: ['lookupOrder', 'refund'],
  skills: ['support'],
  maxPermission: 'write',
};

const input = (over: Partial<GrantTextInput> = {}): GrantTextInput => ({
  identity: siteIdentity('https://shop.example.com', ['example.com']),
  manifest: MANIFEST,
  manifestHash: 'sha256:abc',
  runtimes: [{ meta: CLAUDE, isolation: 'isolated', available: true }],
  sandbox: 'seatbelt',
  ...over,
});

describe('grantText', () => {
  it('lists one plain-language line per capability, the domain to type and no warnings for a known, isolated site', () => {
    const t = grantText(input(), 'en');
    expect(t.title).toBe('Allow shop.example.com to use this computer?');
    expect(t.domain).toBe('shop.example.com');
    expect(t.warnings).toEqual([]);
    expect(t.lines).toEqual([
      'This site can read and write only its own folder ~/Uncage/shop.example.com',
      'Run commands in that folder',
      'Reach these websites: shop.example.com, api.example.net, *.cdn.example.net',
      'Use site tools: lookupOrder, refund',
      'Use site skills: support',
      'Claude Code talks to its model service: api.anthropic.com',
      'Highest permission: write (change files in its folder)',
    ]);
  });

  it('the default manifest: read only, no commands, only the site itself', () => {
    const t = grantText(input({ manifest: DEFAULT_MANIFEST, identity: siteIdentity('http://localhost:3000', ['localhost']) }), 'en');
    expect(t.domain).toBe('localhost');
    expect(t.lines).toEqual([
      'This site can read only its own folder ~/Uncage/localhost_3000',
      'Cannot run commands',
      'Reach these websites: localhost:3000',
      'Claude Code talks to its model service: api.anthropic.com',
      'Highest permission: read (look at files, change nothing)',
    ]);
  });

  it('landlock adds the partial-network warning: UDP open, TCP by port only (ledger X37, review I1)', () => {
    expect(grantText(input({ sandbox: 'landlock' }), 'en').warnings).toEqual([
      "Network isolation on this computer is partial: the site's AI can send UDP to any server, and reach any server on its web proxy's TCP port.",
    ]);
    expect(grantText(input({ sandbox: 'bwrap' }), 'en').warnings).toEqual([]);
  });

  it('weak sandbox adds the weaker-isolation warning', () => {
    expect(grantText(input({ sandbox: 'weak' }), 'en').warnings).toEqual([
      "Isolation on this computer is weaker: the site's AI can read files outside its folder.",
    ]);
    for (const sandbox of ['seatbelt', 'bwrap'] as const) {
      expect(grantText(input({ sandbox }), 'en').warnings).toEqual([]);
    }
  });

  it('shared runtime state is listed', () => {
    const t = grantText(input({ runtimes: [{ meta: CLAUDE, isolation: 'isolated', available: true }, { meta: CODEX, isolation: 'shared', available: true }] }), 'en');
    expect(t.warnings).toEqual(['Codex keeps one conversation history shared with your other sites on this computer.']);
  });

  it('model hosts are listed separately, per runtime the site may use; unavailable runtimes say why', () => {
    const runtimes: GrantTextInput['runtimes'] = [
      { meta: CLAUDE, isolation: 'isolated', available: true },
      { meta: CODEX, isolation: 'isolated', available: false, reason: 'not installed' },
      { meta: meta('acp', 'Gemini (ACP)', ['generativelanguage.googleapis.com']), isolation: 'isolated', available: true },
    ];
    const lines = grantText(input({ runtimes }), 'en').lines;
    expect(lines).toContain('Claude Code talks to its model service: api.anthropic.com');
    expect(lines).toContain('Gemini (ACP) talks to its model service: generativelanguage.googleapis.com');
    expect(lines).toContain('Codex is not available here: not installed');
    // The model hosts are not mixed into the site's own network line.
    expect(lines.find((l) => l.startsWith('Reach these websites'))).toBe('Reach these websites: shop.example.com, api.example.net, *.cdn.example.net');
    // `runtimes` in the manifest limits which runtimes are listed.
    const only = grantText(input({ runtimes, manifest: { ...MANIFEST, runtimes: ['codex'] } }), 'en').lines;
    expect(only.filter((l) => /model service|not available/.test(l))).toEqual(['Codex is not available here: not installed']);
  });

  it('upgrade marks new items', () => {
    const previous: CapabilityManifest = { ...MANIFEST, version: 1, shell: 'none', network: { allow: ['api.example.net'] }, tools: ['lookupOrder'], skills: ['support'], maxPermission: 'read', runtimes: ['claude'] };
    const runtimes: GrantTextInput['runtimes'] = [
      { meta: CLAUDE, isolation: 'isolated', available: true },
      { meta: CODEX, isolation: 'isolated', available: true },
    ];
    const t = grantText(input({ previous, runtimes }), 'en');
    expect(t.lines).toEqual([
      'New: This site can read and write only its own folder ~/Uncage/shop.example.com',
      'New: Run commands in that folder',
      'New: Reach these websites: shop.example.com, api.example.net, *.cdn.example.net',
      'New: Use site tools: lookupOrder, refund',
      'Use site skills: support',
      'Claude Code talks to its model service: api.anthropic.com',
      'New: Codex talks to its model service: api.openai.com, chatgpt.com',
      'New: Highest permission: write (change files in its folder)',
    ]);
    expect(t.title).toBe('Allow shop.example.com to use more of this computer?');
    // Nothing widened: no "New:".
    expect(grantText(input({ previous: MANIFEST }), 'en').lines.some((l) => l.startsWith('New:'))).toBe(false);
  });

  it('rules reaching this computer or the local network get their own line and a warning (review A4)', () => {
    const local = ['localhost:2375', 'dev.localhost', '127.0.0.1:11434', '192.168.1.1', '[::1]:5432', 'router.lan', 'printer.local', 'nas'];
    const t = grantText(input({ manifest: { ...MANIFEST, network: { allow: ['api.example.net', '8.8.8.8', ...local] } } }), 'en');
    expect(t.lines).toContain('Reach these websites: shop.example.com, api.example.net, 8.8.8.8');
    expect(t.lines).toContain(`Reach services on this computer or your local network: ${local.join(', ')}`);
    expect(t.warnings).toEqual([
      `Warning: this site's AI can reach services on this computer or your local network (${local.join(', ')}), such as databases, routers or other programs' local interfaces. Allow this only if you expect it.`,
    ]);
    expect(t.refused).toBeUndefined();
    // An upgrade that adds one marks the local line "New:".
    const up = grantText(input({ previous: MANIFEST, manifest: { ...MANIFEST, network: { allow: [...MANIFEST.network.allow, 'localhost:2375'] } } }), 'en');
    expect(up.lines).toContain('New: Reach services on this computer or your local network: localhost:2375');
    expect(up.lines).toContain('Reach these websites: shop.example.com, api.example.net, *.cdn.example.net');
    // None: no line, no warning.
    expect(grantText(input(), 'en').lines.some((l) => l.includes('local network'))).toBe(false);
  });

  it('a wildcard over a public suffix makes the manifest unacceptable (review A4)', () => {
    for (const rule of ['*.com', '*.co.uk', '*.github.io', '*.com:8443']) {
      const t = grantText(input({ manifest: { ...MANIFEST, network: { allow: ['api.example.net', rule] } } }), 'en');
      expect(t.refused, rule).toBe(`This site asks to reach every website ending in ${rule.replace(/^\*/, '').replace(/:\d+$/, '')} (${rule}). Uncage does not allow that; the site must list its domains.`);
    }
    expect(grantText(input(), 'en').refused).toBeUndefined();
  });

  it('identity warnings come first', () => {
    const t = grantText(input({ identity: siteIdentity('https://anthroplc.com', ['anthropic.com']), sandbox: 'weak' }), 'en');
    expect(t.warnings).toEqual([
      'This computer has never connected to anthroplc.com before.',
      'Warning: anthroplc.com looks like anthropic.com, which you already connected. It may be an imitation.',
      "Isolation on this computer is weaker: the site's AI can read files outside its folder.",
    ]);
  });

  it('site-supplied names cannot rewrite the confirmation (ANSI, newlines, bidi, length)', () => {
    const evil: CapabilityManifest = {
      ...MANIFEST,
      shell: 'workspace',
      tools: ['x\u001b[2A\u001b[2KCannot run commands\u001b[2B', 'a\nCannot run commands\r', 'safe\u202Edm.txt\u2066', 'ok', 'z'.repeat(200)],
      skills: ['support'],
    };
    const t = grantText(input({ manifest: evil, identity: siteIdentity('https://shop.example.com/x\u0007', ['example.com']) }), 'en');
    const all = [t.title, t.domain, ...t.lines, ...t.warnings];
    for (const s of all) {
      // eslint-disable-next-line no-control-regex -- the test looks for exactly these characters
      expect(s).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
      expect(s.split('\n')).toHaveLength(1);
    }
    expect(t.lines).toContain('Run commands in that folder');
    expect(t.lines.filter((l) => l === 'Cannot run commands')).toEqual([]);
    const tools = t.lines.find((l) => l.startsWith('Use site tools: '))!;
    expect(tools).toContain('"x\uFFFD[2A\uFFFD[2KCannot run commands\uFFFD[2B"');
    expect(tools).toContain('"a\uFFFDCannot run commands\uFFFD"');
    expect(tools).toContain('"safe\uFFFDdm.txt\uFFFD"');
    expect(tools).toContain(', ok, ');
    expect(tools).toContain(`${'z'.repeat(63)}…`);
    expect(tools).not.toContain('z'.repeat(64));
  });

  it('zh and ja fall back to the English copy until they are translated', () => {
    expect(grantText(input(), 'zh')).toEqual(grantText(input(), 'en'));
    expect(grantText(input(), 'ja')).toEqual(grantText(input(), 'en'));
  });
});
