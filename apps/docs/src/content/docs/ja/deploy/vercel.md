---
title: Vercel にデプロイする
description: Next.js と共有 PostgreSQL を使って HTTP Hub を提供する。
---

`createHub` に `postgresHubStore({ pool })`、サイトのオリジン、認証コールバックを指定します。Hub が使う HTTP メソッドをルートとして登録し、`hub.handle(req)` に渡します。エージェントのディスカバリー用に `/.well-known/uncage` も転送します。全インスタンスで同じデータベースを使い、`bus: 'poll'` または共有 Redis バスを設定します。

Vercel ではエージェントが HTTP で接続します。イベントストリームの接続時間を関数の制限内に収めます。クライアントは最後のカーソルから再開します。添付ファイルの上限はプラットフォームが受け付けるリクエストサイズに合わせます。

認証済みの定期実行ルートから `hub.sweep()` を呼び出し、期限切れのアップロードと未参照の外部オブジェクトを整理します。Connected Demo には `/api/cron/sweep` と Next.js ハンドラーがあります。FaaS では `UNCAGE_FAAS=1`、`DATABASE_URL`、32 バイト以上の `DEMO_SECRET` を設定します。本番では独自の認証を使ってください。
