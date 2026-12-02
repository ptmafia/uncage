import { describe, expect, it } from 'vitest';
import {
  CapabilityManifestSchema,
  DEFAULT_MANIFEST,
  PERMISSION_RANK,
  canonicalJson,
  isValidNetworkRule,
  manifestHash,
  permissionWithin,
  type CapabilityManifest,
} from './manifest.js';

describe('manifestHash', () => {
  it('is stable under key order', async () => {
    const a = { ...DEFAULT_MANIFEST };
    const b = JSON.parse(
      '{"maxPermission":"read","skills":[],"tools":[],"shell":"none","network":{"allow":[]},"files":"workspace","version":1}',
    ) as CapabilityManifest;
    expect(await manifestHash(a)).toBe(await manifestHash(b));
  });

  it('matches the pinned vector for DEFAULT_MANIFEST', async () => {
    expect(canonicalJson(DEFAULT_MANIFEST)).toBe(
      '{"files":"workspace","maxPermission":"read","network":{"allow":[]},"shell":"none","skills":[],"tools":[],"version":1}',
    );
    expect(await manifestHash(DEFAULT_MANIFEST)).toBe('sha256:5ed377e202003a1523c0af529f414f9d00cd43772e7513231087d8a0e97d1a1d');
  });

  it('keeps and hashes unknown fields (I5)', async () => {
    const parsed = CapabilityManifestSchema.parse({ ...DEFAULT_MANIFEST, future: { x: 1 } });
    expect((parsed as Record<string, unknown>).future).toEqual({ x: 1 });
    expect(await manifestHash(parsed)).not.toBe(await manifestHash(DEFAULT_MANIFEST));
  });

  it('is unchanged by parsing (no defaults added)', async () => {
    const parsed = CapabilityManifestSchema.parse(DEFAULT_MANIFEST);
    expect(await manifestHash(parsed)).toBe(await manifestHash(DEFAULT_MANIFEST));
  });

  it('keeps array order and drops undefined members', () => {
    expect(canonicalJson({ b: [2, 1], a: undefined, c: 'é' })).toBe('{"b":[2,1],"c":"é"}');
  });
});

describe('permissionWithin', () => {
  it('orders read < write < grant', () => {
    expect(PERMISSION_RANK).toEqual({ read: 0, write: 1, grant: 2 });
    expect(permissionWithin('read', 'read')).toBe(true);
    expect(permissionWithin('write', 'read')).toBe(false);
    expect(permissionWithin('write', 'grant')).toBe(true);
    expect(permissionWithin('grant', 'write')).toBe(false);
  });
});

describe('network rules (ledger X3)', () => {
  it.each([
    'example.com',
    'api.example.com:8443',
    '*.example.com',
    '*.example.com:3000',
    'localhost:3000',
    '127.0.0.1:8787',
    '10.0.0.1',
    '[::1]:8080',
  ])('accepts %s', (r) => expect(isValidNetworkRule(r)).toBe(true));

  it.each([
    '',
    'Example.com',
    '*',
    '*.',
    '*.*.com',
    'a*.com',
    '*.127.0.0.1',
    'example.com:0',
    'example.com:65536',
    'example.com:080',
    'example.com:',
    'https://example.com',
    'example.com/path',
    'user@example.com',
    'exa mple.com',
    '-a.com',
    'a..com',
    '999.1.1.1',
    '*.com:abc',
  ])('rejects %j', (r) => expect(isValidNetworkRule(r)).toBe(false));
});

describe('CapabilityManifestSchema', () => {
  it('accepts the default and a full manifest', () => {
    expect(CapabilityManifestSchema.safeParse(DEFAULT_MANIFEST).success).toBe(true);
    const full = {
      version: 3,
      files: 'workspace',
      network: { allow: ['api.example.com', '*.cdn.example.com:8443'] },
      shell: 'workspace',
      tools: ['search_docs', 'cart.add'],
      skills: ['seo-audit'],
      runtimes: ['claude'],
      maxPermission: 'grant',
    };
    expect(CapabilityManifestSchema.safeParse(full).success).toBe(true);
  });

  it('accepts any non-empty tool name up to 128 chars (ledger X23)', () => {
    const tools = ['search/docs', 'cart add', 'a'.repeat(128)];
    expect(CapabilityManifestSchema.safeParse({ ...DEFAULT_MANIFEST, tools }).success).toBe(true);
  });

  it.each([
    ['uppercase host', { network: { allow: ['Example.com'] } }],
    ['more than 256 rules', { network: { allow: Array.from({ length: 257 }, (_, i) => `h${i}.example.com`) } }],
    ['empty tool name', { tools: [''] }],
    ['129-char tool name', { tools: ['a'.repeat(129)] }],
    ['bad skill name', { skills: ['Bad_Skill'] }],
    ['unknown permission', { maxPermission: 'root' }],
    ['unknown files mode', { files: 'home' }],
    ['unknown shell mode', { shell: 'any' }],
    ['fractional version', { version: 1.5 }],
  ])('rejects %s', (_n, patch) => {
    expect(CapabilityManifestSchema.safeParse({ ...DEFAULT_MANIFEST, ...patch }).success).toBe(false);
  });
});
