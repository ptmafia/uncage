---
title: "Push notifications"
description: "Send Expo push notifications for approvals and run outcomes, manage device registrations, and check delivery receipts."
---

The hub calls `onAttention` after it commits an approval request or a run that completed or failed. The event is an `Attention` value with kind `approval`, `run.completed`, or `run.failed`. It includes the user and session IDs, the relevant run or approval ID, and a deep link into the session.

The hub tracks this work in the background and logs failures. A failed notification does not fail the run or the approval. On a serverless platform, pass its `waitUntil` callback to `createHub`.

## Send with Expo Push

```ts title="hub.ts"
import { createHub, type HubOptions, type HubStore } from '@uncage/hub';
import { createExpoPusher } from '@uncage/hub/push-expo';

declare const site: HubOptions;
declare const store: HubStore;
declare const tokensFor: (userId: string) => Promise<string[]>;
declare const removeToken: (token: string) => Promise<void>;

const expo = createExpoPusher({ tokensFor, removeToken, store });
export const hub = createHub({ ...site, store, onAttention: expo.send });
export const pollPushReceipts = () => expo.pollReceipts();
```

`tokensFor` reads Expo tokens from your site's database. `removeToken` deletes a registration when Expo reports `DeviceNotRegistered`. Pass `accessToken` if enhanced push security is enabled for your Expo project. The default Android notification channel is `uncage`.

Schedule `pollPushReceipts` on a timer or cron. The pusher checks receipts once tickets are at least 15 minutes old. Passing the hub's store keeps tickets across restarts and lets several nodes share the receipt work. Use the optional `onError` callback to observe Expo send and receipt errors.

## Notification content

By default the notification shows a generic message and includes the event kind, session ID, and session deep link for navigation. Notifications for the same session replace one another where the platform supports it. If you opt in with `attentionContent: true`, session or approval text may appear in the push payload and on the lock screen.

## Register device tokens

After sign-in, the Expo app requests permission, calls `getExpoPushTokenAsync({ projectId })`, and registers the result with the site. In `examples/connected-demo`:

| Request | Behavior |
| --- | --- |
| `POST /api/app/push-tokens` with `{ token, platform }` | Binds the token to the authenticated app login. `platform` is `ios` or `android`. |
| `DELETE /api/app/push-tokens/:token` | Removes that login's registration. The token is URL-encoded. |
| `POST /api/app/token/revoke` | Ends the login and removes all push registrations for that login. Accepts `{ refreshToken }` when the access token is unavailable. |

Send the app access token in an `Authorization: Bearer` header for registration and removal. A registration belongs to one device login at a time. The demo polls Expo receipts from its Node timer and the secret-protected `/api/cron/sweep` route.

## Test delivery

Inject a test `fetch` when creating the pusher to verify the Expo payload and receipt handling. Remote push requires a development build and configured push credentials for the target platform. The Expo example has automated checks. Device delivery remains to be verified.

See [React Native apps](/docs/guides/react-native/) and [Authenticate apps](/docs/guides/authenticate-apps/).
