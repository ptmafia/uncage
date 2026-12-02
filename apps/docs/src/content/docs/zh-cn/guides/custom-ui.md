---
title: "自定义对话界面"
description: "使用默认聊天界面，或基于同一个 store 构建自有界面。"
---

将客户端和平台适配器传给 `UncageProvider`，再渲染 `AgentChat`。自定义界面可以使用 [React hooks](/docs/zh-cn/reference/react/)读取会话和流式事件，并使用同一个 store 的操作。

参阅 [React UI](/docs/zh-cn/reference/react-ui/)的组件 API，或参阅[配对界面](/docs/zh-cn/reference/pairing-ui/)添加独立的电脑页面。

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
