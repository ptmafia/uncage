---
title: ブラウザークライアント（1.0）
description: "ウェブページ、React Native アプリ、拡張機能から @uncage/client で Hub のブラウザー API を呼び出す方法と、セッションのイベントストリームの再開、ロングポーリングへの切り替え、停止について説明します。"
---

> このページは Uncage **1.0**（`1.0.0-next`）を対象としています。メソッドの一覧は [`@uncage/client` の README](https://github.com/ptmafia/uncage/blob/main/packages/client/README.md) を参照してください。

`@uncage/client` は UI の通信を担います。Hub のマウント先にあるブラウザー API（`<baseUrl>/api/...`）を呼び出し、セッションのイベントログを購読します。ウェブ標準 API のみを使うため、ブラウザー、React Native（Hermes）、ブラウザー拡張機能で同じパッケージが動作します。

```ts nocheck
import { createUncageClient } from '@uncage/client';

const client = createUncageClient({ baseUrl: '/uncage' }); // createHub({ basePath: '/uncage' })

const [computer] = await client.machines();
const session = await client.createSession({ machineId: computer.id, runtime: 'claude' });
const sub = client.subscribe(session.id, {
  onEvent: (e) => render(e),
  onState: (s) => setConnection(s),
  onError: (err) => err.terminal && showRetry(() => sub.reconnect()),
});
const file = await client.uploadFile(session.id, picked); // a File, or { uri, name, type } in React Native
await client.startRun(session.id, { prompt: 'Summarise this', attachments: [file.id] });
```

## ユーザーの特定

Hub はサイトの `getUser(req)` を呼び出します。ブラウザーでは通常、セッション Cookie を使います。同一オリジンにはデフォルトで Cookie が送られます（別オリジンの Hub には `credentials: 'include'` を指定します）。React Native アプリや拡張機能は、`headers: async () => ({ authorization: 'Bearer …' })` で Bearer アプリトークンを渡します。各リクエストとストリーム接続の試行前にコールバックの完了を待つため、そこでトークンを更新できます。

## メソッド

| 対象 | メソッド |
| --- | --- |
| コンピューター | `machines()`、`revokeMachine(id)` |
| セッションと実行 | `listSessions()`、`createSession()`、`updateSettings()`（モデルと推論の強度。解除は `null`）、`startRun()`、`cancelRun()`、`decide(approvalId, 'allow' \| 'deny')` |
| ファイル | `uploadFile()`（デフォルトで 1 ファイルあたり 25 MiB、1 実行あたり最大 20 個）、`fileUrl(id, { inline? })` |
| ペアリング | ペアリングページでは `pairInfo()` と `approvePair()`、ブラウザーのないコンピューターでは `issueTicket()`、サイト情報の取得には `siteInfo()` |

`startRun` と `uploadFile` は冪等性キーを送信します。指定されなければキーを生成し、リクエストが失われた場合も同じキーで再試行します。通信が不安定でも、同じ実行を二重に開始したり、同じファイルを二重に保存したりしません。失敗時は常に `UncageClientError` が返り、Hub の `code`、HTTP `status`、`terminal`（同じリクエストを再試行しても解決しない場合は true）が入ります。

## イベントストリームの動作

イベントは指定されたカーソル（`{ after }`、デフォルトは 0）の直後から、`seq` の順に 1 回ずつ配信されます。クライアントが認識できないタイプのイベントも配信されます。

| 状況 | クライアントの動作 | 状態 |
| --- | --- | --- |
| 通常時 | `Last-Event-ID` を付け、`fetch` で SSE に接続 | `live` |
| Hub が設定時間でストリームを終了（`streamMaxMs`、デフォルト 4 分） | 直ちにカーソルから再開 | `live` |
| ストリーミング対応のレスポンスボディがない（古い React Native やバッファリングするプロキシ）、または SSE が連続 2 回失敗 | 同じエンドポイントを `?after=<seq>&wait=25` でロングポーリング | `polling` |
| ネットワークエラー、5xx、429、またはストリームの無応答が 45 秒 | カーソルから再試行。待機時間は 0.5 秒から最大 30 秒まで倍増し、ジッターを加える | `reconnecting` |
| 10 回連続で失敗 | 停止し、コード `offline` で `onError` を呼ぶ | `offline` |
| 401、403、404 | 直ちに停止し、Hub のコードで `onError` を呼ぶ | `failed` |
| `pause()`（アプリのバックグラウンド移行） | ストリームまたはポーリングを閉じる。`resume()` でカーソルから再開 | `paused` |

`offline` と `failed` では停止したままとなり、`reconnect()` を呼ぶとカーソルから SSE 接続を再試行します。`seq` を基準に再開するため、応答の途中で切断しても欠落や重複はありません。`message.delta` イベントから組み立てたテキストは `message.completed` のテキストと一致します。

## React Native

`expo/fetch` の `fetch` を渡すと、ストリームのボディを読み取れます（指定しない場合はロングポーリングになります）。バックグラウンドに移ったら購読を一時停止し、フォアグラウンドで再開します。選択したファイル `{ uri, name, type }` はグローバルの `fetch(uri)` で読み取ります。`file://` はそのまま利用でき、`content://` URI のファイルは先にキャッシュへコピーします。React Native と拡張機能のサポートは 1.0 ではプレビューで、実機では未検証です。
