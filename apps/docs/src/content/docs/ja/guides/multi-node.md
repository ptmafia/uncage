---
title: "ハブを複数ノードで運用する"
description: "イベントログを共有し、待機中のリクエストをノード間で起こします。"
---

全ノードで同じPostgreSQLの `HubStore` を使います。永続LISTEN接続と `postgresBus` を組み合わせるか、`@uncage/hub/node` の `redisBus` を使います。バスは再読み込みを促す通知を送ります。通知を取りこぼしても、イベントはカーソルを使ってPostgreSQLから順番に読み出せます。

永続リスナーを維持できない関数では `bus: 'poll'` を選びます。リクエストを待機させながら共有ストアを一定間隔で確認します。公開URLと権限定義は全ノードで揃えます。

[Nodeへのデプロイ](/docs/ja/deploy/node/)と [Vercelへのデプロイ](/docs/ja/deploy/vercel/)に構成例があります。
