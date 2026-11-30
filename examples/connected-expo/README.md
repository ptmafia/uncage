# connected-expo: the Uncage React Native (Expo) reference app

A phone app for a site that runs `@uncage/hub` 1.0 (the reference site is
[connected-demo](../connected-demo)): the same account, computers and chats as the website, with the
agent still running on the user's own computer.

> **Preview, not verified on a device.** Type-checked, unit-tested (`lib/`) and bundled for Android
> and iOS (`expo export`) in this repository. It has not been run on a phone against the 1.0 stack,
> and the site routes it signs in with arrive with connected-demo in phase 6 (below).
> `docs/compatibility.md` records it as "preview, not verified on device" until a device run is
> recorded.

- **Computers and chats**: the signed-in user's computers (online, offline or "Not connected yet"),
  each runtime as available or unavailable with its reason and hint, "Weaker isolation on this
  computer" when the computer's OS sandbox is weak or absent, "Runtime status unknown" for an older
  agent. "New chat" offers only the runtimes the computer reports as available.
- **Connect a computer**: pairing always happens on the computer (`uncage connect <site>` opens the
  site in that computer's browser). The app says "Open <site> on your computer to connect it" and
  the computer shows up once connected. There is no device-code or QR screen any more.
- **Chat**: streamed replies, tool steps (tap one for its output), approval cards with **Allow
  once** / **Deny**, model / effort pickers (what the runtime reports), the permission tier (Read
  only / Edit files / Full access, capped by the site; Full access asks first), Send and Stop.
  Model and effort are saved on the session (`updateSettings`); the tier goes with the next run.
- **Photos**: attach images from the library (expo-image-picker). They upload at once as
  `{ uri, name, type }` (`nativeFiles()` from `@uncage/react/native`); sent images load with the
  access token as a header. A runtime that takes no images keeps "+" disabled with the reason.
- **Background and resume**: `appStateVisibility(AppState)` from `@uncage/react/native` closes every
  event stream and stops computer polling when the app goes to the background; back in the
  foreground each stream resumes from its last event (`after=<seq>`), so nothing is missed or
  duplicated. The last open chat and unsent drafts are kept in SecureStore per user and the chat
  reopens after a restart.
- **Push notifications** (development build only): "Needs your attention" / "Run finished" / "Run
  failed" from the hub's `onAttention` with `@uncage/hub/push-expo` (no content by default). Tapping
  one opens that chat.

## How it talks to the site

Everything platform-specific is in `lib/app.tsx`. `lib/uncage.ts`, `lib/push.ts`,
`lib/machines.ts` and `lib/attachments.ts` take the platform pieces as arguments, so they run under
Vitest.

**Hub API.** `createUncageClient({ baseUrl: '<site>/uncage', fetch, headers })` (`lib/uncage.ts`).
`headers()` is awaited before every request and stream attempt and returns `Authorization: Bearer
<access token>`, refreshing the token pair first when the access token expires within a minute
(one refresh at a time). Event streams go through `expo/fetch`, which can read a streaming body
(SSE); without one the client long-polls by itself. Other requests and uploads use the global
fetch (expo/fetch in SDK 58+). The app sends no `Origin`, so the hub's CSRF check lets the bearer
requests through. The hub is expected at `createHub`'s default `basePath`, `/uncage`.

**Site routes (the contract).** These are your site's routes, not the hub's. The reference
implementation is `@uncage/hub/app-tokens` (`createAppTokens`: `issue`, `verify` as `getUser`,
`refresh`, `revoke`, `onRevoke` to unbind push tokens) and `@uncage/hub/push-expo`
(`createExpoPusher`). The [connected-demo site](../connected-demo/README.md) implements these routes.

| Route | Request | Response |
| --- | --- | --- |
| `POST /api/app/sign-in` | `{ username, device? }` (connected-demo's demo-only sign-in; use your own) | `200 { accessToken, refreshToken, tokenId, expiresAt, user: { id, name } }` from `tokens.issue(user.id, { name: device })` |
| `POST /api/app/token/refresh` | `{ refreshToken }` | `200 { accessToken, refreshToken, tokenId, expiresAt }` from `tokens.refresh`; `401` when revoked, expired or reused (the app signs out) |
| `POST /api/app/token/revoke` | `Authorization: Bearer <access>` with `{}`, or `{ refreshToken }` when the access token is unavailable or rejected | `204`; `tokens.revoke(tokenId)` or `tokens.revokeByRefreshToken(refreshToken)` unbinds the login through `onRevoke` |
| `POST /api/app/push-tokens` | Bearer, `{ token: 'ExponentPushToken[…]', platform: 'ios' \| 'android' }` | `204`; store it for the user (and the `tokenId`) for `createExpoPusher({ tokensFor })` |
| `DELETE /api/app/push-tokens/:token` | Bearer (the token is URI-encoded in the path) | `204`; remove it |
| hub `getUser(req)` | | `(await cookieUser(req)) ?? (await tokens.verify(req))` |

Access tokens last 15 minutes and refresh tokens 30 days; a refresh rotates both, and a refresh
token used twice signs that device out (decision D-25). The pair is kept in SecureStore.

**Push registration** happens once per device login: after sign-in the app asks for notification
permission, gets the Expo push token and `POST`s it; it remembers which token it registered for
which login and sends nothing on later launches (it registers again only for a new login or a new
Expo token). When Expo rotates the push token, the app registers the new one and removes the previous one.
**Sign-out** removes the registration and revokes the login, falling back to the saved refresh token
if the access token is refused. The app forgets both tokens locally even when the site is unavailable. Android notifications use the channel `uncage`, the default
`channelId` of `@uncage/hub/push-expo`.

## Configuration

Read when Expo starts or EAS builds (`app.config.ts`):

| Variable | What |
| --- | --- |
| `EXPO_PUBLIC_HUB_URL` | The website, e.g. `http://192.168.1.20:3200` (Expo Go on the LAN) or `https://demo.example.com`. Required. A plain-http LAN URL turns on cleartext traffic for Android builds. |
| `EAS_PROJECT_ID` | The EAS project id (`eas init` prints it), needed for push tokens. |
| `ANDROID_PACKAGE` / `IOS_BUNDLE_ID` | App ids (default `dev.uncage.connectedexpo`). Use your own for a build. |
| `GOOGLE_SERVICES_JSON` | Path to Firebase's `google-services.json` (Android push). Defaults to `./google-services.json` when present. |
| `APPLE_TEAM_ID` | The Apple team for iOS builds (push on iOS needs a paid Apple Developer account). |

## Run it

1. Start a site with the routes above and a computer connected to it (`uncage connect <site>` on
   the computer, once the 1.0 CLI ships in phase 6). With connected-demo (phase 6) on your Mac, start it on all interfaces
   (`HOST=0.0.0.0`) so the phone can reach it.
2. **Expo Go** (free, no build): chat, computers, approvals, pickers, photos, background and resume.
   No push (Expo Go has no remote push on Android since SDK 53; the app says so). `start:go` opens
   Expo Go; plain `pnpm start` opens a development build.

   ```sh
   cd examples/connected-expo
   EXPO_PUBLIC_HUB_URL=http://192.168.1.20:3200 pnpm start:go
   ```

3. **Android development build** (free: EAS free tier + Firebase) adds push: `eas init` (put the id
   in `EAS_PROJECT_ID`), add an Android app in Firebase with your `ANDROID_PACKAGE` and put
   `google-services.json` here (or upload it as the EAS file variable `GOOGLE_SERVICES_JSON`),
   upload the FCM V1 service account key with `eas credentials`, set `EXPO_PUBLIC_HUB_URL`,
   `ANDROID_PACKAGE` and `EAS_PROJECT_ID` in `eas.json`'s `development` profile, then
   `eas build --profile development --platform android` and `pnpm start`.
4. **iOS**: Expo Go covers step 2. A development build with push needs a paid Apple Developer
   account (`APPLE_TEAM_ID`, `IOS_BUNDLE_ID`, `eas build --profile development --platform ios`).

## Development

```sh
pnpm --filter connected-expo typecheck
pnpm --filter connected-expo lint
pnpm --filter connected-expo test           # lib/: bearer client, AppState pause/resume, token refresh, push once + sign-out, runtimes, photos
pnpm --filter connected-expo bundle:check   # expo export for Android and iOS into dist/ (no device needed)
```

`expo export --platform web` is not available: the app targets iOS and Android only (`app.json`
`platforms`; no `react-native-web`, and SecureStore has no web implementation).

In this pnpm monorepo, `metro.config.js` adds the workspace node_modules and makes `react`,
`react-dom` and `react-native` resolve from this app only. React Native needs exactly its
renderer's React version, and `@uncage/react` would otherwise load its own copy. Build the
workspace packages first (`pnpm build` at the root): Metro reads `@uncage/*` from their `dist`.

## Changes from 0.4

- Built on `@uncage/client` / `@uncage/react` 1.0: `useSession`, `useComposer`, `useApprovals`,
  `useMachines`, `useSessions`; the store's adapters replace `useReconnect` + `AppState` and
  `usePersistSession`.
- Sign-in returns an access/refresh pair (`/api/app/sign-in`, `/api/app/token/refresh`,
  `/api/app/token/revoke`) instead of one 30-day token (`/api/app/token`).
- Push tokens: `POST /api/app/push-tokens` once per login and `DELETE /api/app/push-tokens/:token`
  on sign-out (was `POST`/`DELETE /api/app/push-token` on every launch); Android channel `uncage`.
- The device-code / QR approval screen, the `/device` app links and `+native-intent` are gone:
  computers pair on the computer.
