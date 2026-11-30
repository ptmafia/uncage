---
title: "ハブをマウントする"
description: "同じオリジンにハブを組み込み、イベントログを永続化します。"
---

サイトの公開URL、`HubStore`、`getUser` を指定してハブを作成します。認証関数はサインイン済みアカウントのIDと任意の表示名を返します。チャットとペアリング画面と同じオリジンに `/.well-known/uncage` を含めて公開します。

Nodeでは `toNodeHandler` がHTTPハンドラーを変換し、`attachWebSocket` がエージェントのWebSocketを登録します。Fetch環境では `hub.handle(request)` を呼び、`null` が返ったらサイト側のルーティングに渡します。

- [Nodeへのデプロイ](/docs/ja/deploy/node/)
- [その他のFetchプラットフォーム](/docs/ja/deploy/other-fetch-platforms/)
- [ペアリングとサイト側のルート](/docs/ja/concepts/pairing/)
