---
title: 0.x から移行する
description: 0.x のエージェントを交換し、Uncage 1.0 でペアリングし直す。
---

Uncage 1.0 は新しいプロトコルを使うため、新規インストールが必要です。0.x の会話が必要なら既存のデプロイとバックアップを保管してください。Hub とクライアントは同時に 1.0 をインストールします。

1. 0.x の CLI で `uncage service uninstall` を実行します。
2. `npm uninstall -g @uncage/cli` を実行します。
3. 1.0 の CLI をインストールし、アップグレード済みのサイトごとに `uncage connect <site>` でペアリングします。新しい許可内容を確認して、`uncage agent` またはユーザー単位のサービスを起動します。

ローカルモードでは `uncage serve` と組み込み Hub を使います。1.0 のワークスペースでは `@uncage/core` と `@uncage/server` の提供を終了しました。
