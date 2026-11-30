---
title: CLI
description: Uncage 1.0 のコマンドでペアリング、エージェントの実行、ローカルモードを操作する。
---

Node.js 22.15 以降を使い、このコンピューターで対応ランタイムにログインしてください。フラグと終了コードは `uncage <command> --help` で確認できます。

| コマンド | 用途 |
| --- | --- |
| `uncage connect <site>` | ブラウザーでペアリングし、コンピューターでサイトの許可内容を確認します。 |
| `uncage connect <site> --ticket -` | 標準入力から使い捨てチケットを読み取ります。 |
| `uncage agent` | エージェントをフォアグラウンドで実行します。 |
| `uncage sites [list] [--json]` | 接続済みサイトと状態を表示します。 |
| `uncage sites accept <site>` | 変更された許可内容を確認して承認します。 |
| `uncage sites revoke <site> [--yes]` | サイトとの接続を解除します。 |
| `uncage activity [<site>] [--limit <n>] [--json]` | ローカルの監査ログを表示します。 |
| `uncage runtimes [list] [--all] [--refresh]` | ランタイムと ACP レジストリーの項目を確認します。 |
| `uncage runtimes add <id>`、`uncage runtimes remove <id>` | ランタイムを変更します。適用にはエージェントの再起動が必要です。 |
| `uncage doctor [--sandbox]` | ランタイム、キーチェーン、サンドボックスを診断します。 |
| `uncage dashboard` | ローカル管理画面を開きます。 |
| `uncage serve [--workspace <dir>]` | 組み込み Hub とエージェントを使うチャットを開きます。 |
| `uncage service install`、`status`、`start`、`stop`、`restart`、`uninstall` | ユーザー単位のバックグラウンドサービスを管理します。 |
| `uncage version` | CLI とプロトコルのバージョンを表示します。 |

ペアリングと承認では、サイトが提示したマニフェストのハッシュを使います。ハッシュを別途確認済みで自動承認が必要な場合は `--accept-grant <hash>` を使います。`uncage connect --no-browser` はブラウザー用の URL を表示します。`UNCAGE_HOME` でエージェントのホームを変更でき、ランタイムの設定は `~/.uncage/config.json` に保存されます。
