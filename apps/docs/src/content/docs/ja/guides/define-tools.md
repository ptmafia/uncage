---
title: "サイトツールを定義する"
description: "セッション所有者のIDを使って、ハブで実行するツールを公開します。"
---

各ツールに一意の名前、Zodの入力スキーマ、ハンドラーを定義します。`createHub({ tools })` にツールを登録し、[権限定義](/docs/ja/concepts/grants/)に名前を含めます。リソースの所有者は `ctx.user.id` で確認します。`requiresConfirmation` を指定すると呼び出しにユーザー承認が必要になります。

ハブは60秒のリースで呼び出しを引き受けます。期限切れ後には別の処理が引き受けることがあります。副作用のあるハンドラーは冪等に実装し、`ctx.signal` に従ってください。

```ts
import { defineTool } from '@uncage/hub';
import { z } from 'zod';

export const formatLabel = defineTool({
  name: 'format_label',
  description: 'Format a label for the current user.',
  input: z.object({ label: z.string().max(80) }),
  requiresConfirmation: true,
  async handler({ label }, { user }) {
    return { label: label.trim(), owner: user.id };
  },
});
```
