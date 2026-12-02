---
title: "トラブルシューティング"
description: "インストール、ペアリング、ランタイム、接続の問題を診断します。"
---

- **CLIが見つからない。** Node.jsとnpmがインストールされ、npmのグローバル実行ファイルのディレクトリがPATHに含まれているか確認します。
- **コンピュータがオフライン。** バックグラウンドサービスは `uncage service status` で確認します。ターミナルなら `uncage agent` を実行したままにします。`uncage sites list` で、サイトURLがブラウザのURLと一致することも確認してください。
- **ペアリングが保留中。** コンピュータで `uncage sites accept <site>` を実行し、要求された権限を確認します。
- **ランタイムを利用できない。** `uncage doctor --sandbox` と `uncage runtimes` を実行します。サインインとサイトごとの認証要件も確認します。
- **イベントやエージェントの接続が切れる。** プロキシの接続アップグレード、バッファリング、タイムアウトを確認し、[デプロイガイド](/docs/ja/start/choose-deployment-mode/)の設定と比較します。
- **ローカルモードのサインイン画面が期限切れ。** `uncage serve` を再起動し、ターミナルに出力された新しい一回限りのURLを開きます。[ローカルモード](/docs/ja/reference/local-mode/)を参照してください。
