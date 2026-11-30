---
title: "プッシュ通知"
description: "承認の要求や実行結果を Expo で通知し、デバイス登録を管理して配信結果を確認する方法。"
---

ハブは、承認要求、Run の完了、または Run の失敗を記録した後に `onAttention` を呼び出します。渡される `Attention` の種別は `approval`、`run.completed`、`run.failed` のいずれかです。ユーザー ID、セッション ID、対象の Run または承認の ID、セッションへのディープリンクが含まれます。

ハブは通知をバックグラウンドで処理し、失敗をログに記録します。通知に失敗しても、Run や承認処理には影響しません。サーバーレス環境では、プラットフォームの `waitUntil` コールバックを `createHub` に渡します。

## Expo Push で送信する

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

`tokensFor` はサイトのデータベースからユーザーの Expo トークンを取得します。Expo が `DeviceNotRegistered` を返した場合は、`removeToken` で登録を削除します。Expo プロジェクトでプッシュセキュリティを強化している場合は `accessToken` を設定します。Android の既定の通知チャンネルは `uncage` です。

タイマーや Cron で `pollPushReceipts` を定期実行します。送信から 15 分以上経過したチケットが照会対象です。ハブの `store` を渡すと、再起動後もチケットが残り、複数ノードで照会処理を分担できます。送信や配信確認のエラーは `onError` で受け取れます。

## 通知の内容

既定では汎用メッセージを表示し、セッションを開くためのイベント種別、セッション ID、ディープリンクを送ります。プラットフォームが対応していれば、同じセッションの新しい通知が以前の通知を置き換えます。`attentionContent: true` を指定すると、セッションや承認のテキストがプッシュサービスに送られ、ロック画面に表示される場合があります。

## デバイストークンを登録する

サインイン後、Expo アプリは通知の許可を求め、`getExpoPushTokenAsync({ projectId })` を呼び出し、受け取ったトークンをサイトに登録します。`examples/connected-demo` には以下のルートがあります。

| リクエスト | 動作 |
| --- | --- |
| `POST /api/app/push-tokens` に `{ token, platform }` を送信 | トークンを認証済みのアプリログインに紐付けます。`platform` は `ios` または `android` です。 |
| `DELETE /api/app/push-tokens/:token` | そのログインの登録を削除します。パス内のトークンは URL エンコードします。 |
| `POST /api/app/token/revoke` | アプリログインを失効させ、紐付くすべてのプッシュ登録を削除します。アクセストークンが使えない場合は `{ refreshToken }` を送信できます。 |

登録と登録解除では、`Authorization: Bearer` ヘッダーにアプリのアクセストークンを指定します。プッシュトークンの紐付け先は一度に一つのデバイスログインです。デモでは Node のタイマーとシークレットで保護された `/api/cron/sweep` ルートで Expo の配信結果を確認します。

## 配信をテストする

プッシュ送信処理を作成するときにテスト用の `fetch` を渡すと、Expo への送信内容と配信結果の処理を確認できます。リモートプッシュには開発ビルドと対象プラットフォームのプッシュ認証情報が必要です。Expo のサンプルは自動チェック済みで、実機への配信は未確認です。

[React Native アプリ](/docs/ja/guides/react-native/)と[アプリの認証](/docs/ja/guides/authenticate-apps/)も参照してください。
