---
title: "エラー"
description: "ハブのエラーレスポンスを読み、コードから原因を確認します。"
---

ハブはJSONで `code`、`message`、任意の `details` を返します。未知のコードでも、返されたメッセージを表示できるようにします。

- `unauthorized` と `not_found`：サインインし、要求したリソースをそのアカウントが所有しているか確認します。
- `grant_pending` と `grant_denied`：手元のコンピュータでサイトに付与した権限を確認して再試行します。
- `runtime_unavailable` と `auth_required`：`uncage runtimes`、ランタイムのログイン、サンドボックスを確認します。
- `session_busy` と `approval_already_decided`：セッションや承認状態が更新されています。状態を再取得してから操作してください。
- `incompatible_protocol`：ハブとエージェントのバージョンを揃えます。[0.xからの移行](/docs/ja/reference/migrate-from-0x/)を参照してください。
- `ticket_expired` と `ticket_used`：サイトにサインインしてチケットを発行し直します。[ペアリング](/docs/ja/concepts/pairing/)を参照してください。
- `file_too_large`：添付を小さくするか、サイトの[ファイル上限](/docs/ja/reference/attachments/)を確認します。
