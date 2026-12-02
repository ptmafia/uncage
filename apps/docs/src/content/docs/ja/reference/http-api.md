---
title: "HTTP API"
description: "1.0のブラウザクライアント用ルートと、ペアリングおよびエージェントのエンドポイント。"
---

以下のパスはハブのベースパス（既定は `/uncage`）からの相対パスです。ローカルモードは同じAPIをループバックで公開します。ブラウザリクエストはアプリの `getUser` で認証します。`Origin` がある書き込みリクエストはサイトのオリジンか、明示した信頼済みオリジンからのみ受け付けます。ファイル以外のPOSTにはJSONを使います。

## ブラウザAPI

| メソッドとパス | 用途 |
| --- | --- |
| `GET /api/site` | サイトのオリジン、権限定義とツールの情報 |
| `GET /api/machines` | サインイン中のユーザーのコンピュータを一覧表示 |
| `POST /api/machines/:id/revoke` | コンピュータを切断 |
| `GET /api/sessions`, `POST /api/sessions` | セッションの一覧、指定のコンピュータとランタイムでの作成 |
| `DELETE /api/sessions/:id` | 実行中のランがないセッションを削除 |
| `POST /api/sessions/:id/runs` | ランを開始 |
| `POST /api/sessions/:id/settings` | セッション設定を更新 |
| `POST /api/runs/:id/cancel` | ランをキャンセル |
| `POST /api/approvals/:id/decision` | 操作を承認または拒否 |
| `GET /api/sessions/:id/events` | 順序付きイベントの購読または再生 |
| `POST /api/sessions/:id/files` | 添付ファイルをアップロード |
| `GET /api/files/:id`, `DELETE /api/files/:id` | ファイルを取得または削除 |

`Accept: text/event-stream` で購読し、`Last-Event-ID` から再開できます。`?after=<seq>&wait=25` でJSONとして取得することもできます。再接続は[ブラウザクライアント](/docs/ja/reference/client/)、ファイルの上限は[添付ファイル](/docs/ja/reference/attachments/)を参照してください。

[ペアリング](/docs/ja/concepts/pairing/)では検出とアカウントのひも付け、[エージェントプロトコル](/docs/ja/reference/agent-protocol/)ではエージェント側のリクエスト、[エラー](/docs/ja/reference/errors/)ではレスポンスの形式を説明しています。
