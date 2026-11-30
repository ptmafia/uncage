---
title: Cloudflare Workers にデプロイする
description: Hyperdrive 経由で PostgreSQL に接続する HTTP Hub を Worker で提供する。
---

Web 標準に準拠する `@uncage/hub` のエントリーと共有 PostgreSQL を使用します。ドライバーに必要な Worker の互換性フラグを有効にして Hyperdrive をバインドします。`bus: 'poll'` を指定します。`getUser(req)` でサイトの認証を参照し、バックグラウンド処理用に実行コンテキストの `waitUntil` を渡します。

対象リクエストを `hub.handle(req)` に渡し、Hub が `null` を返す場合はサイトのページや静的ファイルを提供します。エージェントは HTTP で接続します。

`examples/connected-cloudflare` には Worker の fetch エントリーと `hub.sweep()` の定期実行処理があります。デプロイ先の `PUBLIC_URL` を設定し、Hyperdrive のバインディングを差し替え、先に `wrangler dev` とローカル PostgreSQL で確認します。
