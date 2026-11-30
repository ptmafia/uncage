---
title: 浏览器客户端（1.0）
description: "在网页、React Native 应用或扩展中使用 @uncage/client 调用 Hub 的浏览器 API，以及会话事件流如何恢复、切换到长轮询和停止。"
---

> 本页适用于 Uncage **1.0**（`1.0.0-next`）。完整的方法列表见 [`@uncage/client` README](https://github.com/ptmafia/uncage/blob/main/packages/client/README.md)。

`@uncage/client` 为界面提供统一的传输层。它调用挂载在 Hub 下的浏览器 API（`<baseUrl>/api/...`），并订阅会话事件日志。它只使用 Web 标准 API，可在浏览器、React Native（Hermes）和浏览器扩展中运行。

```ts nocheck
import { createUncageClient } from '@uncage/client';

const client = createUncageClient({ baseUrl: '/uncage' }); // createHub({ basePath: '/uncage' })

const [computer] = await client.machines();
const session = await client.createSession({ machineId: computer.id, runtime: 'claude' });
const sub = client.subscribe(session.id, {
  onEvent: (e) => render(e),
  onState: (s) => setConnection(s),
  onError: (err) => err.terminal && showRetry(() => sub.reconnect()),
});
const file = await client.uploadFile(session.id, picked); // a File, or { uri, name, type } in React Native
await client.startRun(session.id, { prompt: 'Summarise this', attachments: [file.id] });
```

## 用户身份

Hub 调用站点的 `getUser(req)`。浏览器通常使用会话 Cookie，同源请求默认携带 Cookie（如 Hub 位于其他源，传入 `credentials: 'include'`）。React Native 应用和扩展通过 `headers: async () => ({ authorization: 'Bearer …' })` 传递 Bearer 应用令牌。客户端在每次请求及每次尝试建立事件流前等待这个回调，因此它可以刷新令牌。

## 可调用的方法

| 功能 | 方法 |
| --- | --- |
| 电脑 | `machines()`、`revokeMachine(id)` |
| 会话与运行 | `listSessions()`、`createSession()`、`updateSettings()`（模型与推理力度，用 `null` 清除）、`startRun()`、`cancelRun()`、`decide(approvalId, 'allow' \| 'deny')` |
| 文件 | `uploadFile()`（默认每个文件上限 25 MiB，每次运行最多 20 个）、`fileUrl(id, { inline? })` |
| 配对 | 配对页面使用 `pairInfo()` 和 `approvePair()`，没有浏览器的电脑使用 `issueTicket()`，站点信息使用 `siteInfo()` |

`startRun` 和 `uploadFile` 都发送幂等键（未传入时自动生成），请求丢失时用同一个键重试。这样，网络不稳定也不会重复启动运行或存储文件。所有失败均返回 `UncageClientError`，内含 Hub 的 `code`、HTTP `status` 和 `terminal`（原样重试无效时为 true）。

## 事件流行为

事件从指定游标（`{ after }`，默认为 0）之后按 `seq` 的顺序逐条交付。客户端也会交付它不认识类型的事件。

| 情况 | 客户端行为 | 状态 |
| --- | --- | --- |
| 正常 | 通过 `fetch` 建立 SSE 并附带 `Last-Event-ID` | `live` |
| Hub 定时结束流（`streamMaxMs`，默认 4 分钟） | 立即从当前游标重新打开 | `live` |
| 响应体不支持流式读取（旧版 React Native 或会缓冲的代理），或 SSE 连续失败两次 | 使用 `?after=<seq>&wait=25` 对同一端点发起长轮询 | `polling` |
| 网络错误、5xx、429，或事件流 45 秒无响应 | 从游标重试，退避从 0.5 秒逐次翻倍至 30 秒，并加入随机抖动 | `reconnecting` |
| 连续失败 10 次 | 停止，并以错误码 `offline` 调用 `onError` | `offline` |
| 401、403 或 404 | 立即停止，并以 Hub 的错误码调用 `onError` | `failed` |
| `pause()`（应用退到后台） | 关闭事件流或停止轮询，`resume()` 从当前游标继续 | `paused` |

客户端在 `offline` 或 `failed` 时保持停止，直到调用 `reconnect()`，再从当前游标尝试 SSE。按 `seq` 恢复可在答复途中断开连接后继续接收事件，既无遗漏也无重复。从 `message.delta` 事件重建的文本与 `message.completed` 中的文本一致。

## React Native

传入 `expo/fetch` 的 `fetch`，让客户端读取流式响应体（否则使用长轮询）。应用进入后台时暂停订阅，返回前台时恢复。选中的文件 `{ uri, name, type }` 通过全局 `fetch(uri)` 读取。支持 `file://`，对于 `content://` URI，先将文件复制到缓存中。1.0 中的 React Native 和扩展支持为预览功能，尚未在实际设备上验证。
