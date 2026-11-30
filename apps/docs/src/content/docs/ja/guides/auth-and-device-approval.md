---
title: "サインインとペアリング承認"
description: "サイトの認証を使い、サインイン後の画面でペアリングを承認します。"
---

`getUser(req)` はセッションを検証し、成功時に `{ id, label? }` を返します。認証できなければ `null` を返します。ペアリング画面をサインイン中のアカウントに表示し、`Content-Security-Policy: frame-ancestors 'none'` などでフレーム埋め込みを禁止します。

ペアリング画面は `GET /uncage/api/pair` で情報を取得し、同一オリジンの `POST /uncage/api/pair/approve` へJSONを送ります。エージェントはループバックの応答を検証し、手元でサイトに権限を付与するようユーザーに求めます。アカウント切り替えとサインインの遷移先は同じオリジンに制限します。

[ペアリング](/docs/ja/concepts/pairing/)と[ペアリングUI](/docs/ja/reference/pairing-ui/)を参照してください。
