---
title: プッシュ通知とアプリトークン（1.0）
description: "Uncage 1.0 で、実行に対応が必要なときや実行が終了したときの通知と、ネイティブアプリや拡張機能が Cookie なしでサインインする方法を説明します。onAttention、Expo プッシュ、アプリトークンの有効期限、Expo サンプルに必要なサイト側のエンドポイントを扱います。"
---

> APIは `@uncage/hub/push-expo` と `@uncage/hub/app-tokens` からエクスポートされます。どちらもWeb標準APIを使い、Workersで動作します。

## ユーザーに対応が必要なときの `onAttention`

Hub は承認リクエストごとに 1 回、また実行が `completed` または `failed` で終わるたびに 1 回、変更の保存後に `createHub({ onAttention })` のコールバックをバックグラウンドで呼び出します。フックの失敗はログに記録され、エージェントからの報告は成功します。

`Attention` は `{ kind, userId, sessionId, runId?, approvalId?, deepLink }` で、`deepLink` は `/sessions/<id>` です。**デフォルトでは内容を含みません**。プロンプト、セッションのテキスト、ツール入力、ファイル名は送信しません。`attentionContent: true` を設定すると `content: { title?, text? }` を追加します。このテキストがプッシュ配信サービスへ送られることを了承した場合のみ設定します。

## Expo プッシュ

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

通知のデフォルトのタイトルは **Uncage** です。本文は承認の場合は **対応が必要です**、実行終了時は **実行完了** または **実行失敗** で、`data: { deepLink, sessionId, kind }` が付きます。Android の `channelId` は `uncage` です（`channelId` で変更できます）。`collapseId` と `tag` はセッション ID で、通知はセッションごとに 1 件になります。メッセージは 100 件ずつ送信します。`receiptDelayMs`（デフォルト 15 分）後に配信結果を取得します。Hub の `store` を渡すと、プッシュチケットをデータベースに保存し、再起動後も、どのノードからでも配信結果を取得し、`DeviceNotRegistered` のトークンを削除できます。`store` を渡さない場合はプロセス内に最大 10,000 件保存するため、送信したインスタンスで `pollReceipts` を呼び出します。`DeviceNotRegistered` を除くすべての Expo エラーは `onError` に渡されます。`onError` が例外を投げても、他のバッチの処理は続きます。

## アプリトークン

ブラウザはサイトのセッションCookieを使い、React NativeアプリはBearerトークンを使います。拡張機能は `trustedOrigins` を設定してCookieを使うか、専用のBearerトークンを使います。発行方法は `@uncage/hub/app-tokens` の実装を参照してください。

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

- アクセストークンの有効期限は **15 分**、リフレッシュトークンは **30 日** です（`accessTtlMs`、`refreshTtlMs`）。トークンはランダムな 256 ビット値で、SHA-256 のハッシュのみを保存します。
- `refresh` は両方のトークンをローテーションします。同じリフレッシュトークンが再度提示されると、そのデバイスのログイン全体を失効させるため、盗んだ側とデバイスが同時にサインアウトします。以前のアクセストークンは期限まで有効です。`revoke` はそのログインと関連トークンをすべて直ちに失効させます。
- `revoke` またはリフレッシュトークンの再利用によってデバイスのログインが終了すると、`onRevoke` が 1 回実行されます。ここで、そのログインにひも付くプッシュトークンを解除します。
- `AppTokenStore.rotate` は 1 トランザクションでアトミックに実行する必要があります。古い行が未ローテーションで、同じトークン系列の行が一つも失効していない場合に限り、古い行をローテーション済みにして新しい行を挿入します。

ネイティブアプリのリクエストには `Origin` がないため、Hub のクロスサイトチェックを通過します。別サイトのウェブページには引き続き `403 forbidden_origin` を返します。サイトの Cookie を使うブラウザー拡張機能は独自の `Origin` を送るため、`createHub({ trustedOrigins: ['chrome-extension://<id>'] })` で指定します。完全一致するオリジンのみ指定でき、ワイルドカード、パス、末尾のスラッシュは使えません。CORS ヘッダーは追加されません。

## Expo アプリ向けにサイトが提供するエンドポイント

`examples/connected-expo` はサイト固有のルートでサインインします。仕様は[サンプルの README](https://github.com/ptmafia/uncage/blob/main/examples/connected-expo/README.md) にあります。サイトに以下のルートを実装します。

| ルート | リクエスト | レスポンス |
| --- | --- | --- |
| `POST /api/app/sign-in` | サイト固有の認証情報と、任意でデバイス名 `device?` | `tokens.issue(user.id, { name: device })` により `200 { accessToken, refreshToken, tokenId, expiresAt, user }` を返す |
| `POST /api/app/token/refresh` | `{ refreshToken }` | `tokens.refresh` により `200` と新しいトークンの組を返す。失効、期限切れ、再利用の場合は `401` になり、アプリはサインアウトする |
| `POST /api/app/token/revoke` | `Authorization: Bearer <access>`、またはアクセストークンが期限切れなら `{ refreshToken }` | `tokens.revoke(tokenId, { userId })` または `tokens.revokeByRefreshToken(refreshToken)` を呼び、`204` を返す |
| `POST /api/app/push-tokens` | Bearer トークンと `{ token: 'ExponentPushToken[…]', platform: 'ios' \| 'android' }` | `204`。**トークンをキーに挿入または更新**し、このユーザーとログインの `tokenId` にひも付け、以前のユーザーやログインとのひも付けを解除する |
| `DELETE /api/app/push-tokens/:token` | Bearer トークンと、パス内の URI エンコード済みトークン | 削除後に `204` を返す |

アプリはデバイスのログインごとに 1 回プッシュトークンを登録し、サインアウト時に削除します。プッシュトークンはデバイスに属します。端末がオフラインでサインアウトがサイトに届かず、同じデバイスで別のユーザーがサインインした場合、トークンをキーに挿入または更新することで前のユーザーの通知が新しいユーザーに届くのを防ぎます。テーブルでトークンに一意制約を設けてください。プッシュ通知とユニバーサルリンクには開発ビルドが必要で、Expo Go では使えません。iOS のプッシュ通知には有料の Apple Developer アカウントが必要です。React Nativeは実機検証前のプレビューです。Chrome拡張機能はChromiumで模擬ランタイムを使って確認済みです。[互換性の一覧](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate)を参照してください。
