---
title: "その他のFetchプラットフォーム"
description: "FetchハンドラーからUncageハブを公開します。"
---

ハブのルートエクスポートはWeb APIを使います。`/.well-known/uncage` と `/uncage/*` のリクエストを `hub.handle(request)` に渡します。その他のルートには `null` が返ります。ペアリング画面と接続解除画面はアプリが用意します。

共有のPostgreSQLストアとバスを使います。リスナーを維持できない環境では `bus: 'poll'` を選べます。プラットフォームがリクエストの寿命を延長する機能を提供していれば `waitUntil` に渡してください。ハブとUIは同じオリジンに配置します。

[Cloudflare Workersのサンプル](/docs/ja/deploy/cloudflare-workers/)に環境設定とメンテナンスの実装があります。添付やロングポーリングを公開する前に、実行時間とボディサイズの上限を確認します。
