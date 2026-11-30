---
title: "ACPエージェントを追加する"
description: "インストール済みのAgent Client Protocolランタイムを接続サイトで使えるようにします。"
---

登録されたエージェントは `uncage runtimes list --all` で探せます。目的のバイナリをインストールし、`uncage runtimes add <id>` でサイトに提供することを確認します。登録外のエージェントを追加する場合は `uncage runtimes add --command "<command line>"` を使います。

`uncage runtimes` で利用状況と、ログインやサンドボックスの要件を確認できます。サイトの権限設定で選べるランタイムが制限される場合があります。[ランタイム](/docs/ja/reference/runtimes/)を参照してください。

## ACPプリセット

| プリセット | ランタイム | 実行コマンド | 追加 |
| --- | --- | --- | --- |
| `claude` | Claude Code (ACP) | `claude-agent-acp` | `uncage runtimes add acp-claude` |
| `gemini` | Gemini CLI (ACP) | `gemini --acp` | `uncage runtimes add gemini` |
| `opencode` | OpenCode (ACP) | `opencode acp` | `uncage runtimes add opencode` |

スキル、ファイル、ターミナル、セッション再開の対応はランタイムごとに異なります。アダプターは `not_installed` や `auth_required` を返すことがあります。
