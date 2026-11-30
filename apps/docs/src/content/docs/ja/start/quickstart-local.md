---
title: Local モード クイックスタート
description: コーディングエージェントを動かすコンピュータで、組み込みのブラウザチャットを起動します。
---

Local モードは、同じコンピュータ上で Hub、エージェント、チャットを動かします。ローカルのプロジェクトを操作したり、同じコンピュータ上のアプリと連携したりできます。

## コーディングエージェント用のプロンプトをコピーする

> https://uncage-dev.vercel.app/docs/ja/start/quickstart-local.md に沿って、このプロジェクトに Uncage 1.0 の Local モードを設定してください。まず組み込みのチャットを使ってください。独自のチャット画面が必要な場合は、リポジトリの Next.js ローカルプロキシの例に沿って、Bearer トークンをサーバー側で管理してください。実行したコマンド、変更したファイル、検証結果を報告してください。

## 1. 前提条件

Node.js 22.15 以降をインストールし、このコンピュータで対応ランタイムにサインインします。

## 2. インストールする

1.0 の CLI を導入し、`uncage doctor --sandbox` でランタイムとサンドボックスを確認します。[コンピュータにインストールする](/docs/ja/start/install-on-your-computer/)。

## 3. ワークスペースを選ぶ

`~/code/my-project` のようなプロジェクトフォルダーを選びます。ランタイムはこのワークスペースで作業します。ホームディレクトリ配下の、対象プロジェクトに絞ったフォルダーを指定してください。

## 4. デーモンを起動する

実行中のフォアグラウンドエージェントを停止します。バックグラウンドサービスが動いている場合は `uncage service stop` を実行します。次に、作業対象のプロジェクトフォルダーを指定して起動します。

```sh
uncage serve --workspace /path/to/project --only-local
```

CLI が `http://127.0.0.1:7357` の一度限りのサインインリンクを開きます。`--no-open` を指定した場合は、表示されたリンクを開きます。Enter で新しいリンクを発行し、Ctrl+C で終了します。

利用可能なランタイムを選び、ワークスペースについて質問します。応答は逐次表示されます。ランタイムが承認を求めたときは、回答まで処理が止まります。チャット中はコマンドを実行したままにします。

## 5. アプリを起動する

ローカルのウェブアプリを接続する場合は、トークンを表示するオプションを付けて Hub を起動します。

```sh
uncage serve --workspace /path/to/project --only-local --print-token --no-open
```

表示された `UNCAGE_TOKEN` をアプリのサーバー側の環境変数に設定します。`/uncage/*` を `http://127.0.0.1:7357/uncage` に転送し、サーバーで `Authorization: Bearer` ヘッダーにトークンを付けます。アプリはループバックアドレスのみで待ち受け、Host と Origin を検証し、トークンはサーバー側に保持します。[Next.js のプロキシ例](https://github.com/ptmafia/uncage/tree/main/examples/nextjs-default-chat) または [React のヘッドレス構成の例](https://github.com/ptmafia/uncage/tree/main/examples/react-headless-chat) を参照してください。

## 次のステップ

ワークスペースや権限のオプションは [Local モードのリファレンス](/docs/ja/reference/local-mode/) をご覧ください。各ユーザーが自分のコンピュータを接続するサイトには、[Connected モード クイックスタート](/docs/ja/start/quickstart-connected/) を使います。
