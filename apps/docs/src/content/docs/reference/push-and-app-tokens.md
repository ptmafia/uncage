---
title: Push notifications and app tokens (1.0)
description: "Notifying users when a run needs them or ends, and signing in native apps and extensions without cookies, in Uncage 1.0: onAttention and the content-free default, the Expo pusher, app tokens with 15 minute access and 30 day refresh, and the site endpoints the Expo example expects."
---

> This page describes Uncage **1.0** (`1.0.0-next`). It replaces the 0.x [Push notifications](/docs/guides/push-notifications/) and [Authenticate apps](/docs/guides/authenticate-apps/) guides. Reference code is in `@uncage/hub/push-expo` and `@uncage/hub/app-tokens`; both use Web-standard APIs only and run on Workers.

## When the user is needed: `onAttention`

`createHub({ onAttention })` is called once for every approval request and once for every run that ends `completed` or `failed`, in the background after the change is stored. A failure in your hook is logged and never fails the agent's report.

An `Attention` is `{ kind, userId, sessionId, runId?, approvalId?, deepLink }`, where `deepLink` is `/sessions/<id>`. **By default it carries no content**: no prompt, no session text, no tool input, no file names. Set `attentionContent: true` to add `content: { title?, text? }`, and only do it when you accept that this text goes to your push provider.

## Expo push

```ts
import { createHub } from '@uncage/hub';
import type { HubStore } from '@uncage/hub';
import { createExpoPusher } from '@uncage/hub/push-expo';

declare const store: HubStore;
declare const db: {
  pushTokens(userId: string): Promise<string[]>;
  removePushToken(token: string): Promise<void>;
};

export const pusher = createExpoPusher({
  tokensFor: (userId) => db.pushTokens(userId),
  removeToken: (token) => db.removePushToken(token),
  accessToken: process.env.EXPO_ACCESS_TOKEN, // optional
  store, // tickets survive a restart; any node may poll receipts
});

export const hub = createHub({
  publicUrl: 'https://app.example.com',
  getUser: async () => ({ id: 'u1' }),
  store,
  onAttention: pusher.send,
});

// Every few minutes (a cron): reads Expo's receipts and removes tokens it reports DeviceNotRegistered.
export const checkReceipts = (): Promise<void> => pusher.pollReceipts();
```

What the notification says, by default: title **Uncage**, body **Needs your attention** (approval), **Run finished** or **Run failed**, and `data: { deepLink, sessionId, kind }`. The Android `channelId` is `uncage` (option `channelId`). `collapseId` and `tag` are the session id, so a session keeps one notification instead of a stack. Messages go out in batches of 100. Receipts are fetched after `receiptDelayMs` (default 15 minutes); pass `store` (the hub's store) and tickets are kept in the database, so a restart or any node still fetches their receipts and removes `DeviceNotRegistered` tokens; without it they are kept in the process (up to 10 000), so call `pollReceipts` from the instance that sends. `onError` sees every Expo failure other than `DeviceNotRegistered`; a throwing `onError` never stops the other batches.

## App tokens

Browsers use your session cookie. React Native apps and extensions cannot, so they send a bearer token. `@uncage/hub/app-tokens` is a reference for issuing them:

```ts
import { createHub } from '@uncage/hub';
import type { HubStore } from '@uncage/hub';
import { createAppTokens, memoryAppTokenStore } from '@uncage/hub/app-tokens';

declare const store: HubStore;
declare const cookieUser: (req: Request) => Promise<{ id: string } | null>;
declare const unbindPush: (tokenId: string) => Promise<void>;

export const tokens = createAppTokens({
  store: memoryAppTokenStore(), // tests and one process; implement AppTokenStore on your database
  onRevoke: ({ tokenId }) => unbindPush(tokenId),
});

export const hub = createHub({
  publicUrl: 'https://app.example.com',
  store,
  getUser: async (req) => (await cookieUser(req)) ?? (await tokens.verify(req)),
});
```

- Access tokens last **15 minutes**, refresh tokens **30 days** (`accessTtlMs`, `refreshTtlMs`). Tokens are random 256-bit values and only their SHA-256 is stored.
- `refresh` rotates both. A refresh token presented a second time revokes the whole device login, so a stolen copy signs the thief and the device out together. The previous access token stays valid until it expires; `revoke` ends everything at once.
- `onRevoke` runs once when a device login ends, by `revoke` or by reuse: unbind its push tokens there.
- `AppTokenStore.rotate` must be atomic (one transaction): it moves the old row to rotated and inserts the new one only if the old one is unrotated and no row of the family is revoked.

Native requests carry no `Origin`, so the hub's cross-site check lets them through; a web page on another site still gets `403 forbidden_origin`. A browser extension that uses the site's cookie sends its own `Origin`: list it with `createHub({ trustedOrigins: ['chrome-extension://<id>'] })` (exact origins only; no wildcard, path or trailing slash; no CORS headers are added).

## Endpoints your site provides for the Expo app

`examples/connected-expo` signs in through your own routes; the contract is in [its README](https://github.com/ptmafia/uncage/blob/design/1.0/examples/connected-expo/README.md). Implement these next to the hub:

| Route | Request | Response |
| --- | --- | --- |
| `POST /api/app/sign-in` | Your own credentials, plus `device?` (a name) | `200 { accessToken, refreshToken, tokenId, expiresAt, user }` from `tokens.issue(user.id, { name: device })` |
| `POST /api/app/token/refresh` | `{ refreshToken }` | `200` with a new pair from `tokens.refresh`; `401` when revoked, expired or reused (the app signs out) |
| `POST /api/app/token/revoke` | `Authorization: Bearer <access>`, or `{ refreshToken }` when the access token has expired | `204`; `tokens.revoke(tokenId, { userId })`, or `tokens.revokeByRefreshToken(refreshToken)` |
| `POST /api/app/push-tokens` | Bearer; `{ token: 'ExponentPushToken[…]', platform: 'ios' \| 'android' }` | `204`; **upsert by token**: store it for this user and the login's `tokenId`, moving it away from any other user or login that had it |
| `DELETE /api/app/push-tokens/:token` | Bearer; the token URI-encoded in the path | `204`; remove it |

The app registers its push token once per device login and removes it on sign-out. A push token belongs to the device, not the user: if a sign-out never reached your site (the phone was offline) and someone else signs in on the same device, only an upsert by token keeps the previous user's attentions from going to the new one. Make the token unique in your table. Push and universal links need a development build (not Expo Go); iOS push needs a paid Apple Developer account. React Native and extension support is a preview in 1.0 and has not been verified on a device yet ([compatibility](https://github.com/ptmafia/uncage/blob/design/1.0/docs/compatibility.md)).
