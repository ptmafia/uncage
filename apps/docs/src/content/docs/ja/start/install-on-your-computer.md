---
title: コンピュータにインストールする
description: macOS、Linux、Windows に Uncage 1.0 CLI をインストールし、サイトに接続します。
---

Node.js 22.15 以降、npm、対応するコーディングランタイムを用意します。ランタイムは、実行するコンピュータにインストールしてサインインします。テスト済みのプラットフォームとランタイムは [互換性一覧](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate) をご覧ください。

## 手動インストール

1.0 のリリース候補が npm で利用可能になったら、`next` タグから CLI をインストールします。

```sh
npm install -g @uncage/cli@next
uncage version
uncage doctor --sandbox
```

ソースからビルドする場合は、Uncage リポジトリのルートで次を実行します。

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter='@uncage/cli...'
node packages/cli/dist/bin.js version
```

以降のコマンドをリポジトリのルートで実行する場合は、`uncage` を `node packages/cli/dist/bin.js` に置き換えられます。Windows で PowerShell がグローバルインストールされた npm のスクリプトをブロックする場合は、`uncage.cmd` を使います。

## サイトに接続する

```sh
uncage connect https://your.site
uncage agent
```

ブラウザでペアリングを承認し、このコンピュータでサイトに与える許可を確認してからエージェントを起動します。サイトを使っている間は実行したままにします。ブラウザのないコンピュータでは [チケットでペアリング](/docs/ja/concepts/pairing/) できます。

## バックグラウンドサービス

ログイン時にエージェントを起動するには `uncage service install` を実行します。`uncage service status` で状態を確認し、`uncage service uninstall` でサービスを解除できます。macOS は launchd、Linux は systemd のユーザーユニット、Windows はタスクスケジューラを使います。[バックグラウンドサービス](/docs/ja/reference/background-service/)。

## Local モードとアップグレード

`uncage serve --workspace /path/to/project` で [Local モード](/docs/ja/start/quickstart-local/) を起動します。古いエージェントの置き換えは [0.x からの移行](/docs/ja/reference/migrate-from-0x/) をご覧ください。

サイト、許可、ランタイムを管理するコマンドは [CLI リファレンス](/docs/ja/reference/cli/) にあります。
