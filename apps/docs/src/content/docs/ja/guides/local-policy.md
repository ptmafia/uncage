---
title: "ローカルの権限付与"
description: "エージェントを実行するコンピュータで、サイトのアクセスを確認または取り消します。"
---

サイトはファイル、シェル、ネットワーク、ツール、ランタイムへの要求を宣言します。エージェントはユーザーの判断をローカルに記録します。設定を変更する場合はコンピュータ上での承認が必要です。

接続済みサイトは `uncage sites list` で確認できます。保留中の変更は `uncage sites accept <site>` で確認し、`uncage sites revoke <site>` で接続を解除します。過去の判断は `uncage activity` で確認できます。[権限付与](/docs/ja/concepts/grants/)と[サンドボックス](/docs/ja/reference/sandbox/)の連携も参照してください。
