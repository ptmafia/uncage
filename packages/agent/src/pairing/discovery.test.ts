import { describe, expect, it } from 'vitest';
import { discoverSite } from './discovery.js';
import { PairError } from './connect.js';

const answer =
  (status: number, body?: unknown): typeof fetch =>
  async () =>
    body === undefined ? new Response('nope', { status }) : Response.json(body, { status });

describe('discoverSite', () => {
  it('reads /.well-known/uncage at the site origin', async () => {
    const seen: string[] = [];
    const f: typeof fetch = async (input) => {
      seen.push(new Request(input).url);
      return Response.json({ hub: 'https://shop.example.com/api/hub/', pairPage: 'https://shop.example.com/connect' });
    };
    expect(await discoverSite('https://shop.example.com/some/page?x=1', f)).toEqual({
      origin: 'https://shop.example.com',
      hubUrl: 'https://shop.example.com/api/hub',
      pairPage: 'https://shop.example.com/connect',
    });
    expect(seen).toEqual(['https://shop.example.com/.well-known/uncage']);
  });

  it('404 means the default mount /uncage', async () => {
    expect(await discoverSite('https://shop.example.com', answer(404))).toEqual({
      origin: 'https://shop.example.com',
      hubUrl: 'https://shop.example.com/uncage',
      pairPage: 'https://shop.example.com/uncage/pair',
    });
  });

  it('refuses a hub on another origin (ledger X9) and a pair page that is not a web page', async () => {
    for (const body of [
      { hub: 'https://api.shop.example.com/uncage', pairPage: 'https://shop.example.com/uncage/pair' },
      { hub: 'http://shop.example.com/uncage', pairPage: 'https://shop.example.com/uncage/pair' },
      { hub: 'https://shop.example.com/uncage', pairPage: 'javascript:alert(1)' },
      { hub: 'not a url', pairPage: 'https://shop.example.com/uncage/pair' },
    ]) {
      const e = await discoverSite('https://shop.example.com', answer(200, body)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(PairError);
      expect((e as PairError).code).toBe('pair_rejected');
    }
  });

  it('only https, or http on this computer (local mode)', async () => {
    expect((await discoverSite('http://localhost:3000', answer(404))).hubUrl).toBe('http://localhost:3000/uncage');
    expect((await discoverSite('http://127.0.0.1:8787', answer(404))).hubUrl).toBe('http://127.0.0.1:8787/uncage');
    for (const url of ['http://shop.example.com', 'ftp://shop.example.com', 'file:///etc/passwd']) {
      await expect(discoverSite(url, answer(404))).rejects.toMatchObject({ code: 'pair_rejected' });
    }
  });

  it('other answers fail without guessing', async () => {
    await expect(discoverSite('https://shop.example.com', answer(500))).rejects.toThrow(/500/);
    await expect(discoverSite('https://shop.example.com', answer(200, { nope: true }))).rejects.toMatchObject({ code: 'pair_rejected' });
  });
});
