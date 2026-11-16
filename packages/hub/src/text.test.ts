import { describe, expect, it } from 'vitest';
import { cleanText, storableJson, storableValue } from './text.js';

describe('storable text', () => {
  it('cleanText replaces NUL and unpaired surrogates only', () => {
    expect(cleanText('a\u0000b')).toBe('a\ufffdb');
    expect(cleanText('\ud800x\udc00')).toBe('\ufffdx\ufffd');
    expect(cleanText('\udc00\ud800')).toBe('\ufffd\ufffd');
    expect(cleanText('ok \ud83d\ude00 é')).toBe('ok \ud83d\ude00 é');
  });

  it('storableJson cleans keys and values but never an escaped backslash', () => {
    const text = storableJson({ ['k\u0000']: ['\u0000', '\ud800', '\\u0000', '\\\ud800'] });
    expect(JSON.parse(text)).toEqual({ ['k\ufffd']: ['\ufffd', '\ufffd', '\\u0000', '\\\ufffd'] });
    expect(storableValue({ s: 'pair \ud83d\ude00', n: 1, z: null })).toEqual({ s: 'pair \ud83d\ude00', n: 1, z: null });
    expect(storableJson(undefined)).toBe('null');
    expect(() => storableJson({ n: 1n })).toThrow();
  });
});
