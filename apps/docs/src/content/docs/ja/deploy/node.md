---
title: Node.js にデプロイする
description: PostgreSQL と Redis または PostgreSQL LISTEN で Uncage Hub を動かす。
---

`@uncage/hub/node` の `toNodeHandler(hub)` を、リクエスト本文を解析するミドルウェアより前に登録します。Hub の HTTP、SSE、ディスカバリーはサイトと同じオリジンで提供されます。`await attachWebSocket(hub, server)` でエージェント用 WebSocket を同じ HTTP サーバーに接続し、それ以外の WebSocket パスはアプリ側で処理します。

ローカルの単一プロセスでは `pgliteHubStore({ dataDir })` を使えます。複数ノードには `postgresHubStore({ pool })` と次のバスのいずれかを使います。

| バス | 用途 |
| --- | --- |
| `@uncage/hub/node` の `await redisBus({ url })` | Redis Pub/Sub。Hub と一緒に `ioredis` をインストールします。 |
| `@uncage/hub` の `await postgresBus({ pool, listen })` | PostgreSQL LISTEN/NOTIFY。専用のリスナー接続を指定します。 |
| `bus: 'poll'` | 通知経路のない環境で共有データベースを定期的に読み取ります。 |

`publicUrl` には外部から到達できるサイトのオリジンを設定します。`getUser(req)` でログイン済みユーザーを識別し、`PairPage` でペアリング画面を表示します。ロードバランサーでは SSE と `/uncage/agent/ws` のアップグレードを有効にします。

リポジトリの Connected Demo には Next.js カスタムサーバー、PostgreSQL と Redis、Docker と Railway の例があります。Node アダプターは 1 時間ごとに `hub.sweep()` を実行します。添付ファイルは共有外部ストレージにも保存できます。
