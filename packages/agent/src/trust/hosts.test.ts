import { DEFAULT_MANIFEST } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { effectiveAllow, hostAllowed, isPublicSuffixWildcard, splitAuthority } from './hosts.js';

describe('hostAllowed', () => {
  // Review Focus 2: suffix, userinfo, trailing dot, case, IP literal and port tricks.
  const table: [host: string, rules: string[], port: number | undefined, allowed: boolean][] = [
    ['api.anthropic.com', ['api.anthropic.com'], undefined, true],
    ['API.Anthropic.COM', ['api.anthropic.com'], undefined, true],
    ['api.anthropic.com.', ['api.anthropic.com'], undefined, true],
    ['api.anthropic.com..', ['api.anthropic.com'], undefined, false],
    ['api.anthropic.com.evil.test', ['api.anthropic.com'], undefined, false],
    ['evilapi.anthropic.com', ['api.anthropic.com'], undefined, false],
    ['evil.test:443@api.anthropic.com', ['api.anthropic.com'], undefined, false],
    ['user@api.anthropic.com', ['api.anthropic.com'], undefined, false],
    ['api.anthropic.com:443', ['api.anthropic.com'], undefined, false],
    ['api.anthropic.com/x', ['api.anthropic.com'], undefined, false],
    ['', ['api.anthropic.com'], undefined, false],
    ['a.example.com', ['*.example.com'], undefined, true],
    ['a.b.example.com', ['*.example.com'], undefined, true],
    ['example.com', ['*.example.com'], undefined, false],
    ['badexample.com', ['*.example.com'], undefined, false],
    ['*.example.com', ['*.example.com'], undefined, false],
    ['1.2.3.4', ['*.example.com', 'example.com'], undefined, false],
    ['1.2.3.4', ['1.2.3.4'], undefined, true],
    ['4.3.2.1.example.com', ['*.example.com'], undefined, true],
    ['127.1', ['127.0.0.1'], undefined, false],
    ['2130706433', ['127.0.0.1'], undefined, false],
    ['0x7f.0.0.1', ['127.0.0.1'], undefined, false],
    ['127.000.000.001', ['127.0.0.1'], undefined, false],
    ['1.2.3.4', ['*.3.4'], undefined, false],
    ['[::1]', ['[::1]'], undefined, true],
    ['::1', ['[::1]'], undefined, true],
    ['[::2]', ['[::1]'], undefined, false],
    // Ports: a portless rule means 443 and 80; a rule with a port means exactly that port.
    ['api.anthropic.com', ['api.anthropic.com'], 443, true],
    ['api.anthropic.com', ['api.anthropic.com'], 80, true],
    ['api.anthropic.com', ['api.anthropic.com'], 8443, false],
    ['localhost', ['localhost:3000'], 3000, true],
    ['localhost', ['localhost:3000'], 3001, false],
    ['localhost', ['localhost:3000'], 443, false],
    ['localhost', ['localhost:3000'], undefined, true],
    ['127.0.0.1', ['127.0.0.1:8787'], 8787, true],
    ['a.cdn.test', ['*.cdn.test:8443'], 8443, true],
    ['a.cdn.test', ['*.cdn.test:8443'], 443, false],
    ['[::1]', ['[::1]:9000'], 9000, true],
  ];
  it.each(table)('hostAllowed(%j, %j, port %j) is %j', (host, rules, port, allowed) => {
    expect(hostAllowed(host, rules, port)).toBe(allowed);
  });

  it('ignores a wildcard over a public suffix (review A4)', () => {
    for (const [host, rule] of [['a.com', '*.com'], ['a.co.uk', '*.co.uk'], ['a.github.io', '*.github.io'], ['a.com', '*.com:443']] as const) {
      expect(hostAllowed(host, [rule], 443), rule).toBe(false);
    }
    expect(isPublicSuffixWildcard('*.com')).toBe(true);
    expect(isPublicSuffixWildcard('*.example.com')).toBe(false);
    expect(isPublicSuffixWildcard('*.lan')).toBe(false);
    expect(isPublicSuffixWildcard('com')).toBe(false);
    expect(hostAllowed('a.example.com', ['*.example.com'], 443)).toBe(true);
  });

  it('ignores invalid rules', () => {
    expect(hostAllowed('a.example.com', ['*', '*.', 'a.example.com:0', 'a.example.com:99999'], undefined)).toBe(false);
  });
});

describe('splitAuthority', () => {
  it('splits host and port, refuses userinfo and junk', () => {
    expect(splitAuthority('Example.com:8443')).toEqual({ host: 'example.com', port: 8443 });
    expect(splitAuthority('example.com')).toEqual({ host: 'example.com' });
    expect(splitAuthority('[::1]:9000')).toEqual({ host: '[::1]', port: 9000 });
    expect(splitAuthority('[::1]')).toEqual({ host: '[::1]' });
    expect(splitAuthority('a@example.com:443')).toBeNull();
    expect(splitAuthority('example.com:0')).toBeNull();
    expect(splitAuthority('example.com:70000')).toBeNull();
    expect(splitAuthority('example.com:')).toBeNull();
  });
});

describe('effectiveAllow', () => {
  it('is the origin with its port, the manifest allow list and the runtime model hosts', () => {
    const manifest = { ...DEFAULT_MANIFEST, network: { allow: ['api.example.com', '*.cdn.test'] } };
    expect(effectiveAllow({ origin: 'https://Shop.Example', manifest, meta: { modelHosts: ['api.anthropic.com'] } })).toEqual([
      'shop.example:443',
      'api.example.com',
      '*.cdn.test',
      'api.anthropic.com',
    ]);
    expect(effectiveAllow({ origin: 'http://localhost:3000', manifest: DEFAULT_MANIFEST, meta: { modelHosts: [] } })).toEqual([
      'localhost:3000',
    ]);
    expect(effectiveAllow({ origin: 'http://[::1]', manifest: DEFAULT_MANIFEST })).toEqual(['[::1]:80']);
  });
});
