---
title: エージェントプロトコル（1.0）
description: "Uncage エージェントと Hub の間の 1.0 プロトコルを説明します。HTTP エンドポイント、同じボディを運ぶ WebSocket フレーム、コマンドとレポートのカーソル、許可と取り消し、ペアリング交換、エラーの対応表、クローズコード、上限を扱います。"
---

> エクスポートされた型とシグネチャは[生成されたAPIリファレンス](/docs/api/hub/)を参照してください。

エージェントは外向きのリクエストだけを行い、コンピュータートークン（`Authorization: Bearer <token>`）で認証します。どちらのトランスポートも同じボディを運びます。WebSocket フレームは `{ v, t, id?, ...body }` で、`body` は同じ操作の HTTP ボディと一致します。

## HTTP エンドポイント

パスは Hub のベースパス（デフォルトは `/uncage`）からの相対パスです。

| リクエスト | ボディまたはクエリ | 成功レスポンス |
| --- | --- | --- |
| `POST /agent/hello` | `{ protocol, agentVersion, name, os, runtimes, grant? }`。Hub が保持する `agentVersion`、`name`、`os` は各 256 文字まで。HTTP ボディは最大 64 KiB、WebSocket ではフレームの上限が適用されます。`grant` は後述するエージェントの許可状態です。 | `{ protocol, reportCursor, commandCursorHint, manifest? }`。`manifest` は配信中の `{ version, hash }` です。 |
| `GET /agent/commands?after=N` | `after` は数字だけで表した非負整数。 | `{ commands: Command[] }`。`seq > N` のコマンドを昇順で最大 100 件返します。新しいカーソルで続けて取得できます。ロングポーリングはコマンドの追加、Hub の待機時間の経過（`[]` を返す）、またはリクエストのキャンセルまで待ちます。 |
| `POST /agent/reports` | `{ from, reports }` | `{ cursor, skipped }` |
| `GET /agent/manifest` | なし | `{ manifest, manifestHash }`。Hub が配信するマニフェストとハッシュ。 |
| `POST /agent/grant` | 許可状態（最大 4 KiB） | `204` |
| `POST /agent/revoke` | なし | `204`。コンピューターが自ら接続を解除します。 |

`hello` でプロトコルのバージョンをネゴシエートします。エージェントと Hub に共通の対応バージョンがなければ、`409 incompatible_protocol` と `details: { hub, agent }` を返します。

## 許可と取り消し

エージェントはサイトの**許可状態**を `{ state, version, hash }` で報告します。`state` は `none`（許可なし）、`pending`（マニフェストがコンピューターでの確認待ちで、`version` と `hash` は確認待ちのもの）、`accepted` のいずれかです。`hello.grant` で送信し、確認や新たなマニフェストの保留などで状態が変わると `POST /agent/grant` で送信します。Hub は表示用にコンピューターのレコードに保存します（`GET /api/machines` では `grant`）。判断には利用しません。Hub が記録できない状態（未知の `state` や 128 文字を超える `hash`）はログに記録して無視し、`hello` やレポートの処理は続けます。`GET /api/machines` を解析するクライアントは、未知の `state` を `unknown` として読み取り、未知の `connectedVia` をそのまま保持します。

報告されたハッシュが配信中のマニフェストのハッシュと異なる場合、Hub はコンピューターのコマンドログに `grantUpdate { version, hash }` を一つ追加します。コマンド ID は `grant:<hash>` で、配信ハッシュごとに 1 回だけです。次にエージェントは `GET /agent/manifest` でマニフェストを取得し、ハッシュを再計算します。一致しないマニフェストは無視します。一致したマニフェストを確認待ちとして保存し、`pending` を報告します。ユーザーがコンピューター上で承認します。[サイトの許可](/docs/concepts/grants/#upgrades-pending-manifests-and-acceptance)を参照してください。

接続の取り消しには 2 つの方法があります。

- `POST /agent/revoke` では、エージェント自身が接続を解除します（`uncage sites revoke` または初回確認での拒否）。コンピューターは取り消し済みになります。
- `POST /api/machines/:id/revoke` はサイトが所有者に代わって呼び出します。Hub は `revoke` コマンドを追加し、待機中のエージェントに直ちに配信します。コンピューターは取り消し済みになります。

どちらの場合も、そのトークンを使うすべてのリクエストはコード `machine_revoked` の `401` となり、開いている WebSocket は 4401 で閉じます。`revoke` コマンドや `401 machine_revoked` を受け取ると、エージェントは接続を終了し、トークン、許可、確認待ちのマニフェスト、登録情報を削除します。サイトのフォルダーは保持します。通常の `401 unauthorized` では接続を終了し、許可とトークンを保持します。

## ペアリング交換

次の 2 つのエンドポイントは認証なしでコンピューターにトークンを発行します。ブラウザー側の手順は[ペアリング](/docs/ja/concepts/pairing/)を参照してください。

| リクエスト | ボディ | 200 レスポンス |
| --- | --- | --- |
| `POST /agent/pair/exchange` | `{ code, verifier, name, os }`（ループバック。使い捨てコードと PKCE 検証子） | `{ machineId, token, origin, hubUrl, manifest, manifestHash }` |
| `POST /agent/pair/ticket` | `{ ticket, name, os }` | 同上 |

エラーは `400 pair_code_invalid`（コードが不明、使用済み、期限切れ、検証子が不正、またはチケットが不明）、`400 ticket_used`、`400 ticket_expired`、`429 rate_limited` です。最後のエラーには `retry-after` が付き、サイトが `clientIp` を渡す場合のみ IP ごとに 1 分あたり 10 回まで試行できます。ボディは最大 4 KiB です。サイトルートの `GET /.well-known/uncage` は `{ hub, pairPage }` を返します。

## WebSocket

`GET <base>/agent/ws` はトークンの確認後にアップグレードします。拒否時は通常の HTTP レスポンス（`401 unauthorized`、または Hub の終了中は `retry-after` 付きの `503`）を返します。WebSocket に対応しないサーバーは 404、405、426、501 のいずれかを返します。エージェントの `auto` トランスポートが HTTP に切り替わるのは、これらの応答が返った場合のみです。

エージェントから Hub に送る各フレームには、リクエストとレスポンスを対応付ける `id` が必須です。

| `t` | ボディ | 応答 |
| --- | --- | --- |
| `hello` | hello のリクエストボディ | `welcome`（hello のレスポンス） |
| `pull` | `{ after }` | コマンドがあれば `commands`（`{ commands }`、最大 100 件） |
| `reports` | `{ from, reports }` | `ack`（`{ cursor, skipped }`） |

Hub からエージェントに送るのは、リクエストの `id` を返す `welcome`、`commands`、`ack`、および `{ v, t: "error", id?, status, error }` 形式の `error` です。`status` は同じリクエストを HTTP で送った場合のステータスで、`error` は `{ code, message, details? }` です。リクエストの ID が不明なときは `id` を省略します。

最初のリクエストは `hello` が必須です。成功前に不正な JSON のフレーム、スキーマに適合しない既知の種類のフレーム、`hello` 以外の既知のフレームを受信したときは、`error` を返して 1008 でソケットを閉じます。`hello` 自体の失敗も同様です。未知の種類のフレームは `hello` の前後を問わずログに記録して無視し、応答せず接続は維持します。`hello` の直後に送信したフレームはその結果を待ちます。1 接続につき最大 16 件まで同時に処理できます（`pull` の待機中に `reports` を送るなど）。上限を超えたフレームには、ステータス 429、コード `rate_limited` の `error` を返し、接続は維持します。未知のフィールド、コマンド操作、イベントの種類やフィールドも受け付けます。受信側はそれらを理由に切断したり、バッチを拒否したりしません。

### クローズコード

| コード | 意味 |
| --- | --- |
| 1000 | 正常終了 |
| 1001 | Hub または Node アダプターが停止中。再接続が必要。 |
| 1008 | `hello` 前のリクエストが有効な `hello` ではないか、`hello` が失敗。 |
| 1009 | フレームが上限を超過。 |
| 4401 | 接続中にコンピュータートークンが取り消された。再接続不可。 |

### 接続の生存確認

Node アダプターは 30 秒ごとに ping を送り、pong が 2 回返らなければソケットを切断します。エージェントは 75 秒間フレーム、ping、pong のいずれも受信しなければ接続を終了します。エージェント自身も 25 秒ごとに ping を送ります。

## カーソル

**コマンドカーソル（Hub からエージェント）。** Hub はコンピューターごとにコマンドログを持ち、各コマンドに `seq` を割り当てます。エージェントは処理した最大の `seq`（`commandCursor`）を永続化し、`after` に指定して続きを取得します。`hello` はログの最後の `seq` として `commandCursorHint` を返します。コマンドの `op` は拡張可能な文字列です（`revoke` は接続終了、`grantUpdate` は新しいマニフェストの通知）。コマンド引数の ID（`sessionId`、`runId`、`approvalId`、`toolCallId`）は、英数字、`_`、`-` の 1～128 文字です（`ID_PATTERN`）。これに適合しない ID のコマンドには `commandResult { ok: false, error: { code: "invalid_request" } }` を返します。エージェントは直近の 4,096 件の処理済み ID を保持してそれらをスキップするため、再配信の影響はありません。エージェントの状態が失われて Hub にレポートが残っている場合や、`commandCursorHint` が手元のカーソルよりも小さい場合（Hub がログを失った場合）は、ログを読み直します。その `hello` の `commandCursorHint` 以下の `seq` の `startRun` には `commandResult { ok: false, error: { code: "invalid_request" } }` を返し、実行がまだキューにあれば Hub が失敗にします。コマンドを読んだ時点で実行が `queued` でなくなった `startRun` には、Hub が `stale: true` を付けます。エージェントはカーソルと監査ログに記録し、実行は開始しません。

**レポートカーソル（エージェントから Hub）。** エージェントが送るレポートには、1 以上の連続した `seq` が割り当てられます。Hub は適用した最大の `seq` をコンピューターごとに保存します（`hello` で返す `reportCursor`）。

- `from` はエージェントが最後に確認したカーソルです。Hub のカーソルより大きい場合は、欠番があります。
- カーソル以下の `seq` のレポートは適用済みなので、再送時は無視されます。
- 残りはカーソルの直後から連続する必要があります（`cursor + 1, cursor + 2, ...`）。欠番があれば何も適用せず、`409` と `details: { cursor }` を返します。エージェントはそのカーソルから再送します。
- 整数の `seq >= 1` がないレポートが含まれる場合、バッチ全体を `400 invalid_request` と `details: { index }` で拒否します。
- 種類が未知、形式が不正、別のコンピューターのセッションに属するなど、Hub が適用できないレポートでもカーソルを進めて `skipped` に加算し、バッチの処理は続けます。
- 同じコンピューターから同時に POST された場合、一方が先にカーソルを更新します。もう一方は新しいカーソルで 1 回再試行し、その後は適用せずに保存済みカーソルを返します。

## エラーの対応表

すべてのエラーのボディは `{ code, message, details? }` です。エージェントは両方のトランスポートで同じ方法でエラーを分類します。

| ステータス | ボディ | エージェントでの分類 | エージェントの動作 |
| --- | --- | --- | --- |
| 401 | `code: machine_revoked` | `unauthorized` | 接続を終了し（`revoked`）、サイトを削除する。再ペアリングが必要。 |
| 401 | `code: unauthorized` | `unauthorized` | 接続を終了する（`revoked`）。許可とトークンは保持する。 |
| 401 | その他（プロキシなど） | `unavailable` | バックオフして再試行。 |
| 409 | `code: incompatible_protocol` | `incompatible` | 接続を終了する。古い側のアップグレードが必要。 |
| 409 | `details.cursor` が非負整数 | `gap` | そのカーソルから再送。 |
| 408、429 | 任意 | `unavailable` | バックオフして再試行。 |
| その他の 4xx（400、404、413 など） | 任意 | `rejected` | リクエストを変更しなければ成功しない。 |
| 5xx、ネットワークエラー、タイムアウト、ソケットの切断、Hub 以外からの応答 | 任意 | `unavailable` | 指数バックオフで再接続（デフォルトは 250 ms～30 秒、フルジッター）。 |

## 上限

| 項目 | 値 |
| --- | --- |
| POST または `reports` フレームあたりのレポート数（`MAX_REPORTS`） | 1,000 件。超過時は `413 invalid_request`。 |
| レポートボディ（`MAX_REPORTS_BODY_BYTES`） | 4 MiB |
| WebSocket フレーム（`MAX_AGENT_FRAME_BYTES`） | レポートボディの上限に 64 KiB を加えた値。超過時は 1009 で閉じます。 |
| hello ボディ | HTTP では 64 KiB。WebSocket ではフレーム上限を適用します。 |
| レスポンスあたりのコマンド数 | 100 件 |
| WebSocket あたりの同時リクエスト | 16 件。超過時は `error` 429 `rate_limited`。 |
| 単一レポート | レポートボディの上限から 64 KiB を引いた値を超えるレポートは、エージェントが切り詰めます（`truncated: true`、`originalBytes`）。実行は `run.incomplete` で終了します。 |
| エージェントの送信待ちキュー | 破棄可能なイベントはデフォルトで 64 MiB、24 時間。超過すると未送信の `message.delta` と `tool.updated` イベントを破棄し、理由 `outbox_overflow` の `run.incomplete` で終了します。ほかのレポートは常に保持します。 |
