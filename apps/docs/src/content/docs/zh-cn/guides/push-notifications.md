---
title: "推送通知"
description: "通过 Expo 发送审批和运行结果通知，管理设备登记并查询推送回执。"
---

Hub 在提交审批请求、运行完成或运行失败的记录后调用 `onAttention`。它接收一个 `Attention`，其类型为 `approval`、`run.completed` 或 `run.failed`，包含用户 ID、会话 ID、对应的运行或审批 ID，以及打开会话的深层链接。

Hub 在后台处理通知并记录失败。通知发送失败不会影响运行或审批。在无服务器平台上，将平台的 `waitUntil` 回调传给 `createHub`。

## 通过 Expo Push 发送

```ts title="hub.ts"
import { createHub, type HubOptions, type HubStore } from '@uncage/hub';
import { createExpoPusher } from '@uncage/hub/push-expo';

declare const site: HubOptions;
declare const store: HubStore;
declare const tokensFor: (userId: string) => Promise<string[]>;
declare const removeToken: (token: string) => Promise<void>;

const expo = createExpoPusher({ tokensFor, removeToken, store });
export const hub = createHub({ ...site, store, onAttention: expo.send });
export const pollPushReceipts = () => expo.pollReceipts();
```

`tokensFor` 从网站数据库读取用户的 Expo 令牌。Expo 返回 `DeviceNotRegistered` 时，由 `removeToken` 删除对应登记。如果 Expo 项目启用了增强推送安全机制，请设置 `accessToken`。Android 默认使用 `uncage` 通知频道。

通过定时器或 Cron 调用 `pollPushReceipts`。发送后至少等待 15 分钟再查询回执。传入 Hub 的 `store` 后，推送票据在重启后仍保留，多个节点也可以分担查询工作。可通过 `onError` 处理发送和回执错误。

## 通知内容

通知默认使用通用文案，并携带事件类型、会话 ID 和深层链接，方便打开对应会话。平台支持时，同一个会话的新通知会替换先前的通知。启用 `attentionContent: true` 后，会话或审批的文字可能发送给推送服务，并显示在锁屏上。

## 登记设备令牌

登录后，Expo 应用请求通知权限，调用 `getExpoPushTokenAsync({ projectId })`，并向网站登记取得的令牌。`examples/connected-demo` 提供以下路由。

| 请求 | 行为 |
| --- | --- |
| `POST /api/app/push-tokens`，请求体为 `{ token, platform }` | 将令牌绑定至已认证的应用登录。`platform` 为 `ios` 或 `android`。 |
| `DELETE /api/app/push-tokens/:token` | 移除当前登录的登记。路径中的令牌需进行 URL 编码。 |
| `POST /api/app/token/revoke` | 撤销应用登录，并删除该登录的所有推送登记。访问令牌不可用时可提交 `{ refreshToken }`。 |

登记和移除推送令牌时，通过 `Authorization: Bearer` 请求头发送应用访问令牌。同一个推送令牌同一时间只属于一次设备登录。演示站通过 Node 定时器和需要密钥的 `/api/cron/sweep` 路由查询 Expo 回执。

## 验证送达

创建推送发送器时，可以传入测试用的 `fetch`，检查发给 Expo 的内容及回执处理。远程推送需要开发构建，并为目标平台配置推送凭证。Expo 示例已通过自动化检查，真机送达仍待验证。

另见 [React Native 应用](/docs/zh-cn/guides/react-native/)和[应用认证](/docs/zh-cn/guides/authenticate-apps/)。
