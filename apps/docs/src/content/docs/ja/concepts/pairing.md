---
title: "コンピュータをペアリングする"
description: "エージェントを動かすコンピュータでブラウザまたは使い捨てチケットを使います。"
---

## ハブを見つける

`uncage connect https://app.example.com` はサイトの `/.well-known/uncage` を読みます。ハブとサイトのオリジンを揃えます。ループバックを除き、接続にはHTTPSを使います。

```json
{ "hub": "https://app.example.com/uncage", "pairPage": "https://app.example.com/uncage/pair" }
```

## ブラウザでペアリング

エージェントは `127.0.0.1` で一回限りのコールバックを待ち受け、サイトのペアリング画面を開きます。サインインして承認すると、ブラウザがコードをそのコンピュータに返します。エージェントはPKCE検証値を使ってコンピュータ用トークンを受け取り、[権限付与](/docs/ja/concepts/grants/)の確認を求めます。

## ブラウザのないコンピュータ

サイトにサインインして使い捨てチケットを作り、対象のコンピュータで `uncage connect <site> --ticket <ticket>` を実行します。有効期間は10分間で、一度だけ使えます。コマンドは他の人に渡さないでください。対話できる端末がなければ、`--accept-grant <manifestHash>` で正確なハッシュを指定した場合のみ承認されます。それ以外は保留になります。

## サイト側の設定

サインイン済みユーザーにペアリング画面を提供し、フレーム埋め込みを禁止してください。承認は同一オリジンのJSON POSTで行います。新しいコンピュータへの接続を `onMachineConnected` で通知できます。

```ts nocheck
createHub({
  publicUrl: 'https://app.example.com',
  store,
  getUser,
  capabilities: { version: 1, files: 'workspace', network: { allow: [] }, shell: 'none', tools: [], skills: [], maxPermission: 'write' },
  pairPageUrl: 'https://app.example.com/uncage/pair', // the default
  onMachineConnected: async (e) => notifyUser(e.userId, e.machine, e.disconnectUrl),
  clientIp: (req) => req.headers.get('x-real-ip'), // only if your proxy sets it
});
```

[詳細な手順、ルート、セキュリティ要件（英語）](/docs/concepts/pairing/)
