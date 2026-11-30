---
title: Connected モード クイックスタート
description: Next.js のサンプルサイトを動かし、コンピュータをペアリングして、自分のアプリに Hub を組み込みます。
---

Connected モードでは、サイトが Hub を動かし、各ユーザーが自分のコーディングエージェントを実行します。まずは Next.js のサンプルアプリを動かします。Node.js、Vercel、Cloudflare Workers の違いは [デプロイ方式の比較](/docs/ja/start/choose-deployment-mode/) をご覧ください。

## コーディングエージェント用のプロンプトをコピーする

> https://github.com/ptmafia/uncage の `examples/connected-demo` を参考に、このプロジェクトに Uncage 1.0 の Connected モードを追加してください。まず https://uncage-dev.vercel.app/docs/skills/uncage/SKILL.md とこのクイックスタートを読んでください。`getUser` にアプリの既存の認証を連携し、Hub と検出用ルートを組み込んで、サインインが必要なチャットページとペアリングページを追加してください。Hub の検出、ペアリング、コンピュータ上での許可の確認、チャットへの応答の逐次表示を検証してください。変更したファイルと、実際のランタイムを使って確認できた項目を報告してください。

## 始める前に

サンプルアプリには Node.js 22.18 以降と pnpm が必要です。接続するコンピュータに 1.0 の CLI を導入し、対応ランタイムにサインインします。[コンピュータにインストールする](/docs/ja/start/install-on-your-computer/)。

## 1. インストールする

[Uncage リポジトリ](https://github.com/ptmafia/uncage) のルートで実行します。サンプルと CLI を一緒にビルドすると、両方で同じバージョンを使えます。

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter='connected-demo...' --filter='@uncage/cli...'
pnpm --filter connected-demo start
```

`http://127.0.0.1:3200` を開き、デモ用のユーザー名でサインインします。デモにアクセスできる人は任意のデモ用ユーザー名でサインインできます。この手順ではループバックアドレスで動かします。

## 2. サインイン中のユーザーを返す

`getUser(req)` にアプリの既存の認証を使います。サインイン済みならユーザー固有の `id` と任意の表示名 `label`、未サインインなら `null` を返します。ペアリングページでも同じアカウントを表示し、ユーザーがどのアカウントにつながるか確認できるようにします。[サンプルの Hub 設定](https://github.com/ptmafia/uncage/blob/main/examples/connected-demo/lib/hub.ts) を参照できます。

## 3. ツールを定義する

チャットからアプリのバックエンドを呼び出す場合は、`defineTool` でツールを定義して `createHub` に渡します。アクセスをセッションの所有者に限定し、確認が必要な操作では承認を求めます。[サイトツールの定義](/docs/ja/guides/define-tools/)。

## 4. ハブを作成する

常駐する Node.js アプリでは、永続ディスク上の PGlite ストアを使えます。1.0 のリリース候補が npm で利用可能になったら、各パッケージをまとめてインストールします。

```sh
npm install @uncage/hub@next @uncage/client@next @uncage/react-ui@next @electric-sql/pglite ws
```

この関数は、同じ HTTP サーバーに Hub とアプリを組み込みます。既存の認証コールバックとアプリのリクエストハンドラーを渡します。

```ts title="server.ts"
import { createServer, type RequestListener } from 'node:http';
import { createHub } from '@uncage/hub';
import { attachWebSocket, pgliteHubStore, toNodeHandler } from '@uncage/hub/node';

export async function createSiteServer(
  publicUrl: string,
  getUser: (req: Request) => Promise<{ id: string; label?: string } | null>,
  app: RequestListener,
) {
  const store = await pgliteHubStore({ dataDir: './.uncage-hub' });
  const hub = createHub({ publicUrl, getUser, store });
  const handler = toNodeHandler(hub);
  const server = createServer((req, res) => handler(req, res, () => app(req, res)));
  const detach = await attachWebSocket(hub, server);
  return { server, hub, store, detach };
}
```

## 5. カスタムサーバー

ユーザーが開くオリジンを `publicUrl` に設定し、アプリのポートで待ち受けます。ハンドラーは `/.well-known/uncage` で検出用の情報を、`/uncage` 配下で Hub API を配信します。リクエストボディのパーサーより前に組み込んでください。終了時はエージェント用 WebSocket を切り離し、HTTP サーバー、Hub、ストアを閉じます。[Next.js のカスタムサーバー](https://github.com/ptmafia/uncage/blob/main/examples/connected-demo/server.ts) に、ルーティング、終了処理、開発時のプロトコルアップグレードの例があります。

## 6. チャットページ

同一オリジン用のクライアントを作り、チャットページとペアリングページで使います。

```tsx title="chat.tsx"
'use client';

import { createUncageClient } from '@uncage/client';
import { AgentChat, PairPage, type PairParams } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

const client = createUncageClient({ baseUrl: '/uncage' });

export function Chat() {
  return <AgentChat client={client} />;
}

export function Pairing({ params }: { params: PairParams }) {
  return <PairPage client={client} params={params} />;
}
```

会話と入力欄を表示できるよう、チャットのコンテナに高さを設定します。ページはアプリの認証で保護します。

## 7. 承認ページ

`/uncage/pair` にサインインが必要なペアリングページを設けます。URL の `challenge`、`callback`、`state` を `params` として渡し、サインイン前後でペアリング URL 全体を保持します。このページに `Content-Security-Policy: frame-ancestors 'none'` を設定します。承認されたら `<PairPage>` が Hub を呼び出し、返されたループバック URL に移動します。[Next.js のペアリングページ](https://github.com/ptmafia/uncage/blob/main/examples/connected-demo/app/uncage/pair/page.tsx) と [ペアリング UI リファレンス](/docs/ja/reference/pairing-ui/) を参照できます。

## 8. ウェブサイトを起動する

自分のアプリを起動したら、チャットページを開いてサインインします。同一オリジンの `/.well-known/uncage` にアクセスし、Hub とペアリングページの URL が正しいことを確認します。

## 9. コンピュータを接続する（ユーザー側）

コーディングエージェントを動かすコンピュータで実行します。手順 1 のオリジンを使うか、自分のアプリのオリジンに置き換えます。

```sh
uncage connect http://127.0.0.1:3200
uncage agent
```

ソースからビルドした場合は、リポジトリのルートで `uncage` を `node packages/cli/dist/bin.js` に置き換えます。ブラウザでペアリングを承認し、コンピュータ上で許可の内容を確認してからエージェントを起動します。バックグラウンドサービスが動いていれば、そのエージェントを使います。ブラウザのないコンピュータには、デモの **Computers** ページで短時間だけ有効なチケットを発行できます。[ペアリング](/docs/ja/concepts/pairing/)。

## 10. タスクを送る

チャットに戻り、接続したコンピュータと利用可能なランタイムを選び、「ワークスペースのファイル一覧を表示して」と送ります。応答の逐次表示を確認し、再読み込みして履歴を確認します。**Computers** ページではランタイムの状態を確認し、接続を解除できます。

## 次のステップ

- [サイトツールを定義する](/docs/ja/guides/define-tools/) と、ランタイムからアプリのバックエンドを呼び出せます。
- [Node.js](/docs/ja/deploy/node/)、[Vercel](/docs/ja/deploy/vercel/)、[Cloudflare Workers](/docs/ja/deploy/cloudflare-workers/) にデプロイします。
- [Node.js と React の小さなサンプルアプリ](/docs/ja/start/quickstart-web-chat/) を試せます。
