# connected-extension

A Chrome (Manifest V3) **side panel** that drives the user's own local agent through a website's
Uncage 1.0 hub. The panel is `@uncage/react-ui`'s `<AgentChat>` on the hub's browser API
(`src/panel-client.ts`):

```tsx
const client = createUncageClient({ baseUrl: `${HUB_ORIGIN}/uncage`, credentials: 'include' });
<AgentChat client={client} />
```

> **Preview, not verified in a browser on the 1.0 stack.** Type-checked, unit-tested and built here;
> loading it unpacked against a 1.0 site comes with connected-demo and the e2e suite in phase 6.
> `docs/compatibility.md` records it as "preview, not verified on device" until then.

There is no sign-in UI in the extension. It uses the **site's cookie**: the manifest's host
permission for the site's origin plus `credentials: 'include'` send it, so the hub's `getUser` sees
the user already signed in on the site. Events arrive over SSE: the side panel is an ordinary
extension page with a streaming `fetch` (the client falls back to long-poll on its own if a proxy
buffers the stream). With no computer on the account the panel shows **Connect your computer**:
pairing always happens on the computer (`uncage connect <site>`, a command of the 1.0 CLI that arrives in phase 6).

## Trust the extension on the hub

The extension's own origin (`chrome-extension://<id>`) is not the site's, so the hub's CSRF check
refuses its POSTs (sending a message, uploading a file, approving, issuing a connect command) until
the site lists it explicitly:

```ts
createHub({ ..., trustedOrigins: ['chrome-extension://bocaoaanfikfdhmnhipmjpkcepaioapj'] });
```

Only exact origins are accepted (no wildcards, paths or trailing slashes; `createHub` throws on
them), so list every id you ship (store build, development build). `trustedOrigins` adds no CORS
headers; the extension needs none because it holds a host permission for the site.

The id above is stable during development because `manifest.json` carries a fixed public `key` (a
throwaway RSA key generated for this example; its private key was discarded). **For your own
extension**, remove the `key` (or generate your own); Chrome Web Store extensions get their id from
the store.

## Build and load

```sh
pnpm install && pnpm build   # the workspace packages first
HUB_ORIGIN=https://app.example.com pnpm --filter connected-extension build
```

| Variable | Default | |
| --- | --- | --- |
| `HUB_ORIGIN` | `http://localhost:3200` | The site's origin (no path). It becomes the manifest's only `host_permissions` entry. |
| `HUB_BASE_PATH` | `/uncage` | Where the site mounts the hub (`createHub({ basePath })`). |

Then open `chrome://extensions`, turn on Developer mode, **Load unpacked** and pick
`examples/connected-extension/dist`. Click the toolbar icon to open the panel. Sign in on the site in
the same Chrome profile.

## Cookies and SameSite

Chrome sends the site's cookies to extension pages that hold the host permission, including
`SameSite=Lax` ones. If your site's session cookie is `SameSite=Strict`, or the user blocks
third-party cookies for the site, the panel shows the signed-out state. Then use bearer app tokens
instead (`@uncage/hub/app-tokens`, and `createUncageClient({ headers: async () => ({ authorization:
'Bearer …' }) })`), as the Expo example does; bearer requests from the panel still carry the
extension's `Origin`, so the hub needs `trustedOrigins` either way.

## Development

```sh
pnpm --filter connected-extension typecheck
pnpm --filter connected-extension lint
pnpm --filter connected-extension test    # the cookie client (credentials include, no bearer), SSE events, build config, manifest
pnpm --filter connected-extension build   # vite build into dist/
```

## Changes from 0.4

- On `@uncage/client` / `@uncage/react-ui` 1.0. The hub is at `<origin>/uncage` (was
  `<origin>/api/uncage`); `HUB_BASE_PATH` changes it.
- `trustedOrigins` is back in `createHub` 1.0 (exact origins only).
- The 0.4 `extension-mock` Playwright project returns with the e2e suite in phase 6.
