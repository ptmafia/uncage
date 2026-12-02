---
title: "チャットをカスタマイズする"
description: "既定のチャットを使うか、同じストアで独自のUIを構築します。"
---

クライアントとプラットフォームアダプターを `UncageProvider` に渡します。既定のチャットは `AgentChat` で表示します。独自UIでは [React hooks](/docs/ja/reference/react/) でセッションとストリーミングイベントを読み、同じストアの操作を使えます。

コンポーネントAPIは [React UI](/docs/ja/reference/react-ui/)、専用のコンピュータ画面は[ペアリングUI](/docs/ja/reference/pairing-ui/)を参照してください。

```tsx
import { createUncageClient } from '@uncage/client';
import { UncageProvider } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';
import { AgentChat } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

const client = createUncageClient({ baseUrl: '/uncage' });
const adapters = webAdapters();

export function Chat() {
  return (
    <UncageProvider client={client} adapters={adapters}>
      <AgentChat starterPrompts={['Summarize this workspace']} />
    </UncageProvider>
  );
}
```
