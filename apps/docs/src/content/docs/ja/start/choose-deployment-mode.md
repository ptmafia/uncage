---
title: デプロイ方式を選ぶ
description: 常駐 Node.js サーバーと Fetch プラットフォーム上の HTTP Hub のどちらを使うか選びます。
---

Hub はウェブサイトのバックエンドで動きます。サイトの実行環境に合わせて組み込み方を選びます。ブラウザとユーザーのコンピュータは、サイトと同じオリジンで Hub に接続します。

## 比較

| | 常駐 Node.js サーバー | サーバーレスまたは Fetch プラットフォーム |
| --- | --- | --- |
| 組み込み方 | `toNodeHandler(hub)` と `await attachWebSocket(hub, server)` | API と検出リクエストを `hub.handle(req)` に渡す |
| エージェントの通信 | `/uncage/agent/ws` の WebSocket。HTTP も利用可能 | コマンドは HTTP ロングポーリング、レポートは POST |
| ストレージ | 1 プロセスなら永続ディスク上の PGlite。共有 PostgreSQL も利用可能 | 共有 PostgreSQL |
| インスタンス間の通知 | PostgreSQL の LISTEN 接続、Redis、またはポーリング | ポーリングまたは環境に対応した共有バス |
| クリーンアップ | Node アダプターが `hub.sweep()` を定期実行 | スケジュールジョブから `hub.sweep()` を呼ぶ |

## 選び方

- 常駐する Node.js プロセスやコンテナでは [Node.js へのデプロイ](/docs/ja/deploy/node/) をご覧ください。
- Vercel 上の Next.js では [Vercel へのデプロイ](/docs/ja/deploy/vercel/) をご覧ください。
- Cloudflare Workers では [Cloudflare Workers へのデプロイ](/docs/ja/deploy/cloudflare-workers/) をご覧ください。
- その他の Fetch ランタイムでは [その他の Fetch プラットフォーム](/docs/ja/deploy/other-fetch-platforms/) をご覧ください。

## FaaS モードのコスト

オンラインのエージェントは、コマンドを取得するために HTTP ロングポーリングを繰り返します。Hub もブラウザへのイベント配信やコマンド配信のためにストアを読み取ります。リクエストの保持、データベースのクエリ、実行時間やボディサイズの上限を見積もってください。Hub の待機時間とファイルサイズの上限は、デプロイ先に合わせて設定します。

### 従来モードへの切り替えやRedisの追加を検討すべきとき

多数のコンピュータが長時間オンラインになる場合、常駐 Node.js サービスでエージェント用 WebSocket を使うと、HTTP ポーリングを減らせます。共有 PostgreSQL や Redis のバスを使えば、メッセージの保存後に各インスタンスへ速やかに通知できます。実行環境に対応したバスを選んでください。

## 両モードで共通のこと

いずれも同じ `createHub` の認証コールバック、ケイパビリティマニフェスト、Hub クライアントを使います。サイトは `/uncage/pair` でサインインが必要なペアリングページを、`/.well-known/uncage` で検出情報を配信します。

## 後から切り替える

公開オリジンと共有 Hub データベースを引き継ぐと、ペアリングと履歴を保持できます。空のストアに移る場合は再ペアリングが必要です。共有 PostgreSQL では対応するバスを設定し、すべての Hub インスタンスで同じ設定を使います。
