---
title: コーディングエージェント向け
description: Uncage 1.0 のスキル、テキスト版のドキュメント、組み込み用プロンプトを渡す方法です。
---

## エージェントに渡すもの

| 資料 | 用途 |
| --- | --- |
| [Uncage スキル](/docs/skills/uncage/SKILL.md) | モードを選び、プロジェクトの認証につないで動作を確認する |
| [テキスト版の目次](/docs/llms.txt) | 各ページの Markdown URL を探す |
| [ガイドのテキスト版](/docs/llms-full.txt) | 現行のガイドを順番に読む |

ガイドの URL の末尾に `.md` を付けると Markdown 版を取得できます。ページ上部の **View as Markdown** からも開けます。

### スキルをインストールする

Claude Code 用のスキルをプロジェクトに追加します。

```sh
mkdir -p .claude/skills/uncage
curl -fsSL https://uncage-dev.vercel.app/docs/skills/uncage/SKILL.md -o .claude/skills/uncage/SKILL.md
```

## プロンプト

### このプロジェクトに合った組み込み方を選ぶ

> https://uncage-dev.vercel.app/docs/skills/uncage/SKILL.md を読んでください。このプロジェクトには、1 台のコンピュータで動く Local モードと、各ユーザーが自分のコンピュータを接続する Connected モードのどちらが必要か判断してください。Connected モードでは既存のホストに合うデプロイガイドを使い、`getUser` を既存の認証と連携させ、ブラウザでペアリングとチャットを確認してください。Local モードでは `uncage serve` で組み込みチャットを起動してください。実行したコマンドと確認できた項目を報告してください。

### Next.jsアプリにConnected モードを追加する

[Connected モード クイックスタート](/docs/ja/start/quickstart-connected/#コーディングエージェント用のプロンプトをコピーする) のプロンプトを使います。Vercel の場合は、Fetch ハンドラー、共有ストア、クリーンアップ用ルートを使うため、[Vercel のデプロイガイド](/docs/ja/deploy/vercel/) も渡してください。

### Next.jsアプリにLocal モードを追加する

[Local モード クイックスタート](/docs/ja/start/quickstart-local/) と、そこに掲載されている Next.js のループバックプロキシの例を使います。Bearer トークンはサーバー側の環境変数で管理します。

### 自社の機能をサイトツールとして公開する

> https://uncage-dev.vercel.app/docs/ja/guides/define-tools.md を読んでください。アプリの関数を `defineTool` でラップし、入力を検証してから `ctx.user.id` に基づいて読み書きを許可してください。ユーザーの確認が必要な変更では承認を求め、サイトツールに対応したランタイムでテストしてください。

### Uncage 0.2からアップグレードする

[1.0 への移行ガイド](/docs/ja/reference/migrate-from-0x/) に沿って、旧エージェントを置き換え、必要な 0.x のデータを保管し、新しい Hub とペアリングし直します。
