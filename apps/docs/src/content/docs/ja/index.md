---
title: Uncage
description: ウェブサイトを、ユーザーのコンピュータ上で動くコーディングエージェントにつなぎます。
template: splash
hero:
  tagline: チャットと承認はサイト上で行います。ユーザーは自分のコンピュータを接続し、サイトがコーディングエージェントに依頼できる操作を確認します。
  actions:
    - text: Connected モード クイックスタート
      link: /docs/ja/start/quickstart-connected/
      icon: right-arrow
    - text: Local モード クイックスタート
      link: /docs/ja/start/quickstart-local/
      variant: minimal
    - text: コーディングエージェント向け
      link: /docs/ja/start/for-coding-agents/
      variant: minimal
---

## Uncage とは

Uncage 1.0 は、ブラウザのチャットを Claude Code や Codex などのコーディングランタイムにつなぎます。応答やツールの実行手順を逐次表示し、承認リクエストの表示、実行の停止、再読み込み後の会話履歴の復元にも対応します。

| | Connected モード | Local モード |
| --- | --- | --- |
| ランタイムの実行場所 | 各ユーザーのコンピュータ上。各自のランタイムのアカウントを使用します | CLI を実行するコンピュータ上 |
| 始め方 | サイトに `@uncage/hub` を組み込みます。ユーザーは `uncage connect <site>` でペアリングし、エージェントを起動します | `uncage serve --workspace /path/to/project` で組み込みのチャットを開きます |
| 履歴の保存先 | サイトの Hub ストア | 組み込み Hub のローカルデータベース |

## サイトに組み込める機能

- `getUser(req)` で既存の認証を使い、`@uncage/react-ui` でチャット、ペアリング、コンピュータの管理画面を追加できます。
- `defineTool` でバックエンドの操作を公開します。ハンドラーはサインイン中のユーザーの ID を受け取り、確認が必要な操作には承認を求められます。
- ワークスペース、ネットワーク、シェルコマンド、ツールへのアクセスを定義したマニフェストを公開します。ユーザーは手元のコンピュータで許可を確認します。
- 同じブラウザ API を Node.js、Vercel、Cloudflare Workers で利用できます。

## はじめに

- [Connected モード クイックスタート](/docs/ja/start/quickstart-connected/) に沿って進めるか、[仕組み](/docs/ja/start/how-it-works/) を確認します。
- [Local モード クイックスタート](/docs/ja/start/quickstart-local/) に沿って組み込みチャットを起動します。
- [デモ](/docs/ja/start/try-the-demo/) でペアリングとチャットを試せます。
- コーディングエージェントには [Uncage スキル](/docs/skills/uncage/SKILL.md) または [テキスト版の目次](/docs/llms.txt) を渡します。

テスト済みのランタイムとプラットフォームは [互換性一覧](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate) に掲載しています。0.x をお使いの場合は [移行ガイド](/docs/ja/reference/migrate-from-0x/) と [旧バージョンのドキュメント](/docs/ja/archive/0x/) をご覧ください。
