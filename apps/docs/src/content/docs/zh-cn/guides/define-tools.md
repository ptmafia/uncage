---
title: "定义网站工具"
description: "在 hub 中运行工具，并使用会话所有者的身份。"
---

为每个工具指定唯一名称、Zod 输入 schema 和处理函数。把工具放入 `createHub({ tools })`，并在[能力清单](/docs/zh-cn/concepts/grants/)中列出工具名称。使用 `ctx.user.id` 检查资源所属用户。`requiresConfirmation` 要求用户批准该调用。

Hub 以 60 秒租期领取调用。租期失效后，调用可以再次被领取。带有副作用的处理函数应为幂等，并响应 `ctx.signal`。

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
