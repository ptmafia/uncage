---
title: "ブラウザ拡張機能"
description: "Chromeのサイドパネルを同じUncageハブにつなぎます。"
---

[Chrome拡張機能のサンプル](https://github.com/ptmafia/uncage/tree/main/examples/connected-extension)は、Manifest V3のサイドパネルにチャットを表示します。`credentials: 'include'` でサイトのセッションCookieを送ります。`trustedOrigins` に正確な `chrome-extension://<id>` を登録し、拡張機能にハブのホスト権限を付与します。デプロイごとに安定した拡張機能IDを使ってください。

先にサイトでコンピュータをペアリングします。ビルドとチャットはChromiumで模擬ランタイムを使って確認済みです。[互換性の一覧](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate)を参照してください。
