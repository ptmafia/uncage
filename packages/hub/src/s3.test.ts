import { describe, expect, it } from 'vitest';
import { createS3BlobStore, signV4 } from './s3.js';

const KEY = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
const DATE = new Date('2013-05-24T00:00:00Z');
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('signV4', () => {
  it('signs a PUT with SigV4 matching the AWS test vector', async () => {
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html (PUT Object)
    const h = await signV4({
      ...KEY,
      method: 'PUT',
      url: 'https://examplebucket.s3.amazonaws.com/test$file.text',
      headers: { Date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
      payloadSha256: '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072',
      region: 'us-east-1',
      date: DATE,
    });
    expect(h.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, ' +
        'Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd',
    );
  });

  it('signs a GET with a Range header matching the AWS test vector', async () => {
    const h = await signV4({
      ...KEY,
      method: 'GET',
      url: 'https://examplebucket.s3.amazonaws.com/test.txt',
      headers: { Range: 'bytes=0-9' },
      payloadSha256: EMPTY,
      region: 'us-east-1',
      date: DATE,
    });
    expect(h.authorization).toContain('Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  });
});

describe('createS3BlobStore', () => {
  const sha = (s: string) => s.padEnd(64, '0');
  function fake(handler: (req: { method: string; url: string; headers: Headers; body?: Uint8Array }) => Response) {
    const calls: Array<{ method: string; url: string; headers: Headers; body?: Uint8Array }> = [];
    const f = (async (input: string | URL, init?: RequestInit) => {
      const call = { method: init?.method ?? 'GET', url: String(input), headers: new Headers(init?.headers), body: init?.body as Uint8Array | undefined };
      calls.push(call);
      return handler(call);
    }) as typeof fetch;
    return { f, calls };
  }
  const store = (f: typeof fetch) =>
    createS3BlobStore({ endpoint: 'https://s3.example.test/', bucket: 'b', region: 'auto', prefix: 'uncage/', ...KEY, fetch: f });

  it('put signs and uploads to prefix + sha256', async () => {
    const { f, calls } = fake(() => new Response(null, { status: 200 }));
    const out = await store(f).put(new TextEncoder().encode('hello'));
    expect(out).toEqual({ sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', bytes: 5 });
    expect(calls[0]!.method).toBe('PUT');
    expect(calls[0]!.url).toBe(`https://s3.example.test/b/uncage/${out.sha256}`);
    expect(calls[0]!.headers.get('x-amz-content-sha256')).toBe(out.sha256);
    expect(calls[0]!.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  });
  it('get 404 gives null; 200 gives the bytes; 500 throws', async () => {
    const s404 = fake(() => new Response('<Error/>', { status: 404 }));
    expect(await store(s404.f).get(sha('ab'))).toBeNull();
    const ok = fake(() => new Response(new Uint8Array([1, 2, 3])));
    expect(Array.from((await store(ok.f).get(sha('ab')))!)).toEqual([1, 2, 3]);
    const bad = fake(() => new Response('boom', { status: 500 }));
    await expect(store(bad.f).get(sha('ab'))).rejects.toThrow(/500/);
  });
  it('has and delete map status codes; a malformed sha never reaches the network', async () => {
    const { f, calls } = fake((r) => new Response(null, { status: r.method === 'HEAD' ? 404 : 204 }));
    const s = store(f);
    expect(await s.has(sha('ab'))).toBe(false);
    await s.delete(sha('ab'));
    expect(calls.map((c) => c.method)).toEqual(['HEAD', 'DELETE']);
    expect(await s.has('../x')).toBe(false);
    expect(await s.get('../x')).toBeNull();
    expect(calls).toHaveLength(2);
  });
});
