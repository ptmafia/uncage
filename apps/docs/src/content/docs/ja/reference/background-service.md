---
title: バックグラウンドサービス
description: 現在のユーザーがログインしたときに Uncage エージェントを起動する。
---

CLI を固定のパスにインストールし、サイトをペアリングしたあとで `uncage service install` を実行します。macOS では launchd、Linux では systemd のユーザーユニット、Windows ではタスクスケジューラを使用します。

`uncage service status` で状態を確認できます。ログは `~/.uncage/logs` にあります。ローカルモードの前に `uncage service stop`、ランタイム変更後は `uncage service restart`、削除するには `uncage service uninstall` を実行します。Node や CLI のパスが変わった場合は `uncage service install` を再実行します。
