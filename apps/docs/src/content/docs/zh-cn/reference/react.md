---
title: React Hooks（1.0）
description: "Uncage 1.0 中的 @uncage/react 提供基于 @uncage/client 的无界面状态存储和 Hooks，以及 Web 与 React Native 平台适配器。"
---

> 本页适用于 Uncage **1.0**（`1.0.0-next`）。完整的字段列表见 [`@uncage/react` README](https://github.com/ptmafia/uncage/blob/main/packages/react/README.md)。

`@uncage/react` 把会话事件日志转换成 React 状态，包括按顺序排列的对话条目、消息编辑区、审批和连接。界面由 `@uncage/react-ui` 提供。`@uncage/react` 通过适配器处理平台差异，本身无需访问 `window`、`document` 或 React Native API。

```tsx nocheck
import { UncageProvider, useSession, useComposer, useApprovals } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';

<UncageProvider baseUrl="/uncage" adapters={webAdapters()}>
  <Chat sessionId={id} />
</UncageProvider>;

function Chat({ sessionId }: { sessionId: string }) {
  const { items, activeRun, connection } = useSession(sessionId);
  const composer = useComposer(sessionId); // draft, addFiles, permission, model, send(), stop()
  const { pending, decide } = useApprovals(sessionId);
  // …
}
```

## Hooks

| Hook | 返回内容 |
| --- | --- |
| `useMachines({ poll? })` | 用户的电脑，以及 `refresh()` 和 `revoke(id)` |
| `useSessions()` | 会话列表、所选会话（从存储中恢复）、`select` 和 `create` |
| `useSession(id)` | `session`、`runs`、`items`、`activeRun`、`connection`、`error`，组件挂载期间订阅事件日志 |
| `useComposer(id)` | 草稿（保存在存储中）、附件（添加时立即上传）、模型与推理力度（保存在会话中）、权限级别（受站点的 `maxPermission` 限制）、`send()`、`stop()` 和 `canSend` |
| `useApprovals(id)` | 待处理的审批与 `decide(id, 'allow' \| 'deny')` |
| `useConnection(id?)` | 流的状态（`live`、`polling`、`reconnecting`、`paused`、`offline`、`failed`）和 `reconnect()` |

`items` 包含按日志顺序排列的用户消息、助手消息、工具步骤与审批。流式文本按消息和分块索引拼接 `message.delta`（忽略重复块），最后由 `message.completed` 中的文本替代。Agent 把较大的字段写入文件时，条目保留预览并携带 `file`，可通过 `client.fileUrl(file.fileId)` 下载。包会忽略不认识的事件类型。

## 适配器

| 适配器 | Web（`@uncage/react/web`） | React Native（`@uncage/react/native`） |
| --- | --- | --- |
| 可见性 | `webVisibility()`：标签页隐藏时暂停流 | `appStateVisibility(AppState)`：进入后台时关闭流并停止轮询 |
| 存储（最近会话、草稿） | `webStorage()`：`localStorage` | `asyncStorage(AsyncStorage)` |
| 文件 | `webFiles()`：`File` 对象和图片预览 | `nativeFiles()`：Expo 选择器返回的资源 `{ uri, … }` |

应用重新可见时，每条流从上次的 `seq` 恢复，事件既无遗漏也无重复。没有适配器时，状态存储始终视应用为可见，在内存中保存数据，并直接上传收到的 `File` 对象或 `{ uri, name, type }`。

使用 React Native 时，请传入 `react-native` 的 `AppState` 和 AsyncStorage（包本身不依赖 React Native），并向客户端提供 `expo/fetch` 的 `fetch`，以便读取流式响应体。React Native 支持在 1.0 中为预览功能，尚未在实际设备上验证。
