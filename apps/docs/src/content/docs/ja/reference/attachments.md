---
title: 添付ファイルと大きな出力（1.0）
description: "Uncage 1.0 のファイル機能を説明します。ブラウザーから実行への添付、エージェントがファイルに保存したツール出力、25 MiB の上限と実行あたり 20 個の添付、安全なダウンロード、S3 や R2 での保存を扱います。"
---

> このページは Uncage **1.0**（`1.0.0-next`）を対象としています。ルートと上限は [`@uncage/hub` の README](https://github.com/ptmafia/uncage/blob/main/packages/hub/README.md#files-and-attachments) を参照してください。

Uncage のファイルは必ず**セッション**に属し、そのセッションの利用者が所有します。ブラウザーは自分のセッションのファイルだけを読み取れます。エージェントが読み取れるのは、自分のコンピューター上のセッションで実行に添付されたファイルだけです。それ以外は、存在しないファイルと同じ `404` が返ります。

ファイルの作成元は 2 種類です。

| 作成元 | 作成する側 | 用途 |
| --- | --- | --- |
| `upload` | ユーザーのブラウザーやアプリ | プロンプトへの添付 |
| `agent` | コンピューター | イベントログに収まらないツール入力や出力 |

## 実行にファイルを添付する

```ts
import { createUncageClient } from '@uncage/client';

const client = createUncageClient({ baseUrl: '/uncage' });

export async function sendWithFiles(sessionId: string, prompt: string, picked: File[]): Promise<void> {
  const files = await Promise.all(picked.map((f) => client.uploadFile(sessionId, f)));
  await client.startRun(sessionId, { prompt, attachments: files.map((f) => f.id) });
}
```

`@uncage/react` では `useComposer(id).addFiles(files)` で追加と同時にアップロードし、`send()` で実行に添付します。`<AgentChat>` でも、**+** ボタン、ドラッグ＆ドロップ、貼り付けで同じ操作ができます。

| 制限 | 値 |
| --- | --- |
| ファイルあたり | 25 MiB（26 214 400 バイト）。超過時は `413 file_too_large`。0 バイトのファイルにも対応し、上限は `createHub({ maxFileBytes })` で変更できます。 |
| 実行あたり | 同じセッションのアップロード済みファイルを重複なしで 20 個まで。それ以外は `400`。 |
| ファイル名 | パスの最後の要素を使い、制御文字と双方向テキストの上書き文字を除去し、UTF-8 で最大 255 バイトを保存します。 |

リクエストボディは受信しながらサイズを計測するため、`content-length` が実際のサイズと一致しなくても上限が適用されます。`uploadFile` は冪等性キーを送り、リクエストが失われた場合は同じキーで再試行するため、ファイルは一度だけ保存されます。React Native では `File` の代わりに `{ uri, name, type }` を渡します。

開始前にコンピューターが添付ファイルを実行専用のフォルダーにダウンロードし、ランタイムにフォルダーを渡します。実行はこのファイルだけを確認なしで読み取れます。その他のパスには引き続きサイトの許可が適用されます。どのような添付ファイル名でも、指定のフォルダーの外には配置できません。

## 大きなツール出力

イベントの文字列フィールド（ツール呼び出しの入出力またはアシスタント応答の最終テキスト）が 256 KiB を超えると、エージェントは値全体をファイルとしてアップロードし、イベントには先頭 64 KiB のプレビューとファイルへの参照を送信します。これによりイベントログを小さく保ちつつ、全文を残せます。

`@uncage/react` の項目はプレビューと `file` を保持します。`<AgentChat>` は、ツールステップや応答の下に **出力全体（サイズ）** を表示します。リンクを自分で作る場合は以下のようにします。

```ts
import { createUncageClient } from '@uncage/client';

const client = createUncageClient({ baseUrl: '/uncage' });
export const fullOutputUrl = (fileId: string): string => client.fileUrl(fileId);
```

エージェントは 1 MiB のチャンクでアップロードし、`(fileId, chunkIndex)` をキーにします。同一チャンクの再送信は無視され、到着順序は問いません。Hub が全チャンク、サイズ、SHA-256 を確認すると読み取り可能になります。ハッシュが一致しなければ `invalid_request` になり、ファイルは読み取れません。古い Hub などでファイルが拒否された場合、エージェントはイベントに収まる分を送信します。

## ダウンロード

`client.fileUrl(id)` は `<baseUrl>/api/files/<id>` を指します。レスポンスには `content-disposition: attachment`、`x-content-type-options: nosniff`、`content-security-policy: sandbox` が付くため、モデルやユーザーが作成したファイルがサイトのページとして実行されることを防ぎます。`fileUrl(id, { inline: true })` では PNG、JPEG、GIF、WebP をインライン表示し、他の形式はダウンロードします。

## ファイルの保存先

ファイルのバイト列はコンテンツアドレス方式の `BlobStore` に保存されます。キーは小文字の 16 進表記の SHA-256 で、`put`、`get`、`has`、`delete` が使えます。デフォルトでは Hub のデータベースにある `bytea` テーブルに保存し、ファイルレコードと同じトランザクションで書き込むため、追加のサービスは不要です。容量が多い場合は S3、R2、MinIO を使用できます。

```ts
import { createHub } from '@uncage/hub';
import { createS3BlobStore } from '@uncage/hub/s3';
import type { HubStore } from '@uncage/hub';

declare const store: HubStore;

export const hub = createHub({
  publicUrl: 'https://app.example.com',
  getUser: async () => ({ id: 'u1' }),
  store,
  blobs: createS3BlobStore({
    endpoint: 'https://<account>.r2.cloudflarestorage.com', // or https://s3.eu-west-1.amazonaws.com
    bucket: 'uncage-files',
    region: 'auto', // the AWS region for S3
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
  }),
});
```

`@uncage/hub/s3` は `fetch` と Web Crypto のみを使うため、Workers でも動作します。ファイルのメタデータはデータベースに残ります。メタデータのトランザクションより先に Blob を書き込み、そのハッシュを孤立候補として登録するため、トランザクションに失敗した場合もバイト列は後で削除されます。`has` が利用するため、認証情報には `s3:ListBucket` が必要です。

ハッシュが同じ Blob は、ファイルやユーザーをまたいで共有されます。デフォルトのテーブルでは、ファイルやチャンクの参照がなくなったときだけ Blob を削除します。確認時には Blob の行をロックし、同じバイト列をアップロードする際にも同じ行をロックします。これにより、同じデータを同時にアップロードしても、削除済みデータを参照することはありません。バケットでは同様のロックができないため、Hub は S3 や R2 の未使用 Blob を記録し、猶予期間（デフォルトは 24 時間）後に `hub.sweep()` で削除します。レコードをロックしてファイルやチャンクからの参照がないことを再確認します。未完了のアップロードもこの処理で削除します。`toNodeHandler` は 1 時間ごとに実行します。サーバーレス環境では、1 時間ごとの cron ルートから `await hub.sweep()` を呼び出します。

## サイト側で設定する制限

- Hub にユーザーごとのファイル保存量の上限はありません。エッジで `POST /api/sessions/:id/files` と `/agent/files` の各ルートにレート制限や割り当てを設定します。ファイルは所有者が削除するまで残ります（`DELETE /api/files/:id`、204）。
- アップロードはファイル全体をメモリーに保持します。エージェントのアップロード完了時には分割したチャンクと結合したバイト列の両方を保持するため、ファイルサイズの約 2 倍を使います。Cloudflare Workers はアイソレートあたり 128 MB なので、`maxFileBytes` は 8 MiB 以下に設定します。
