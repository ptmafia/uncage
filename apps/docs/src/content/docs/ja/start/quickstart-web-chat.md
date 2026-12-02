---
title: ウェブチャットのサンプルアプリ
description: Uncage 1.0 の Node.js と React のサンプルを起動し、コンピュータを接続します。
---

[`web-chat` サンプル](https://github.com/ptmafia/uncage/tree/main/examples/web-chat) は、Vite と React の UI と Hub を 1 つの Node.js サーバーで配信します。チャット、ペアリング、コンピュータ管理のページは同じブラウザクライアントを使います。

## 起動する

Node.js 22.18 以降と pnpm を使い、リポジトリのルートで実行します。

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter='web-chat...' --filter='@uncage/cli...'
pnpm --filter web-chat start
```

開発用のサインインに `http://127.0.0.1:3000/login?user=ada&label=ada@example.com` を開きます。別のターミナルでリポジトリのルートから実行します。

```sh
node packages/cli/dist/bin.js connect http://127.0.0.1:3000
node packages/cli/dist/bin.js agent
```

ブラウザで承認してコンピュータ上で許可内容を確認し、チャットに戻ります。プロンプトを送る前に、対応ランタイムをインストールしてサインインします。

## 自分のサイトに組み込む部分

- [`server.ts`](https://github.com/ptmafia/uncage/blob/main/examples/web-chat/server.ts) は、Hub の検出ルート、Hub API、エージェント用 WebSocket を組み込みます。開発用サインインはアプリの認証に置き換えます。
- [`src/App.tsx`](https://github.com/ptmafia/uncage/blob/main/examples/web-chat/src/App.tsx) は `AgentChat`、`PairPage`、`MachineList`、`ConnectHeadless` を表示します。
- Next.js に組み込む場合は [Connected モード クイックスタート](/docs/ja/start/quickstart-connected/) をご覧ください。
