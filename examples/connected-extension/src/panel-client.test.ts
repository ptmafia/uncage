import { describe, expect, it, vi } from 'vitest';
import { createPanelClient, hubConfig, manifestFor } from './panel-client';

type FetchFn = (u: RequestInfo | URL, i?: RequestInit) => Promise<Response>;
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

describe('panel client', () => {
  it('uses the site cookie: credentials include, no bearer header, the hub under <origin>/uncage', async () => {
    const f = vi.fn<FetchFn>(async () => json({ sessions: [] }));
    const client = createPanelClient({ origin: 'https://site.test', basePath: '/uncage' }, f as unknown as typeof fetch);
    await client.listSessions();
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe('https://site.test/uncage/api/sessions');
    expect(init!.credentials).toBe('include');
    expect(new Headers(init!.headers).get('authorization')).toBeNull();
  });

  it('follows events over SSE (the side panel is a page with streaming fetch), not long-poll', async () => {
    const f = vi.fn<FetchFn>(async () => new Response(new ReadableStream({ start: () => undefined }), { headers: { 'content-type': 'text/event-stream' } }));
    const client = createPanelClient({ origin: 'https://site.test', basePath: '/uncage' }, f as unknown as typeof fetch);
    const sub = client.subscribe('ses_1', { onEvent: () => undefined }, { after: 0 });
    await vi.waitFor(() => expect(f).toHaveBeenCalled());
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toContain('/uncage/api/sessions/ses_1/events');
    expect(String(url)).not.toContain('wait=');
    expect(new Headers(init!.headers).get('accept')).toBe('text/event-stream');
    expect(init!.credentials).toBe('include');
    sub.close();
  });
});

describe('build config', () => {
  it('HUB_ORIGIN must be a bare origin; HUB_BASE_PATH defaults to /uncage', () => {
    expect(hubConfig({})).toEqual({ origin: 'http://localhost:3200', basePath: '/uncage' });
    expect(hubConfig({ HUB_ORIGIN: 'https://app.example.com', HUB_BASE_PATH: '/api/hub/' })).toEqual({ origin: 'https://app.example.com', basePath: '/api/hub' });
    for (const bad of ['https://app.example.com/path', 'https://u@app.example.com', 'https://app.example.com/?q=1', 'ftp://x.example']) {
      expect(() => hubConfig({ HUB_ORIGIN: bad }), bad).toThrow(/HUB_ORIGIN/);
    }
    expect(() => hubConfig({ HUB_BASE_PATH: 'uncage' })).toThrow(/HUB_BASE_PATH/);
  });

  it('the manifest grants exactly the hub origin as host permission', () => {
    const m = JSON.parse(manifestFor('{"host_permissions":["__HUB_ORIGIN__/*"]}', 'https://app.example.com')) as { host_permissions: string[] };
    expect(m.host_permissions).toEqual(['https://app.example.com/*']);
  });
});
