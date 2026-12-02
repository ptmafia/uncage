---
title: 推送通知与应用令牌（1.0）
description: "在 Uncage 1.0 中，运行需要用户操作或结束时如何发送通知，以及原生应用和扩展如何在没有 Cookie 的情况下登录。涵盖 onAttention、Expo 推送、应用访问和刷新令牌，以及 Expo 示例所需的站点端点。"
---

> API 位于 `@uncage/hub/push-expo` 和 `@uncage/hub/app-tokens`。两者均使用 Web 标准 API，可在 Workers 上运行。

## 需要用户处理时调用 `onAttention`

每次产生审批请求，或运行以 `completed` 或 `failed` 结束时，Hub 都在保存变更后在后台调用一次 `createHub({ onAttention })` 中的回调。回调失败会写入日志，Agent 的上报仍会成功。

`Attention` 的结构是 `{ kind, userId, sessionId, runId?, approvalId?, deepLink }`，其中 `deepLink` 为 `/sessions/<id>`。**默认不包含内容**，包括提示词、会话文本、工具输入和文件名。可设置 `attentionContent: true` 加入 `content: { title?, text? }`。只有在你接受文本会被发送给推送提供商时才启用。

## Expo 推送

```ts
import { createHub } from '@uncage/hub';
import type { HubStore } from '@uncage/hub';
import { createExpoPusher } from '@uncage/hub/push-expo';

declare const store: HubStore;
declare const db: {
  pushTokens(userId: string): Promise<string[]>;
  removePushToken(token: string): Promise<void>;
};

export const pusher = createExpoPusher({
  tokensFor: (userId) => db.pushTokens(userId),
  removeToken: (token) => db.removePushToken(token),
  accessToken: process.env.EXPO_ACCESS_TOKEN, // optional
  store, // tickets survive a restart; any node may poll receipts
});

export const hub = createHub({
  publicUrl: 'https://app.example.com',
  getUser: async () => ({ id: 'u1' }),
  store,
  onAttention: pusher.send,
});

// Every few minutes (a cron): reads Expo's receipts and removes tokens it reports DeviceNotRegistered.
export const checkReceipts = (): Promise<void> => pusher.pollReceipts();
```

通知默认使用标题 **Uncage**。正文为**需要你处理**（审批）、**运行已完成**或**运行失败**，并携带 `data: { deepLink, sessionId, kind }`。Android 的 `channelId` 为 `uncage`，可用 `channelId` 选项更改。`collapseId` 和 `tag` 都使用会话 ID，因此每个会话仅保留一条通知。消息按 100 条一批发送。在 `receiptDelayMs`（默认 15 分钟）后获取回执。传入 Hub 的 `store` 后，推送票据会保存在数据库中，进程重启后或在任一节点上仍能获取回执，并移除 `DeviceNotRegistered` 对应的令牌。未传入时，票据保存在进程内，最多 10 000 张，需在发送推送的实例上调用 `pollReceipts`。除 `DeviceNotRegistered` 外，所有 Expo 失败都会传给 `onError`。即使 `onError` 抛出异常，其他批次也会继续。

## 应用令牌

浏览器使用站点的会话 Cookie。React Native 应用使用 Bearer 令牌。扩展可在配置 `trustedOrigins` 后使用 Cookie，也可使用自己的 Bearer 令牌。`@uncage/hub/app-tokens` 提供令牌签发参考：

```ts
import { createHub } from '@uncage/hub';
import type { HubStore } from '@uncage/hub';
import { createAppTokens, memoryAppTokenStore } from '@uncage/hub/app-tokens';

declare const store: HubStore;
declare const cookieUser: (req: Request) => Promise<{ id: string } | null>;
declare const unbindPush: (tokenId: string) => Promise<void>;

export const tokens = createAppTokens({
  store: memoryAppTokenStore(), // tests and one process; implement AppTokenStore on your database
  onRevoke: ({ tokenId }) => unbindPush(tokenId),
});

export const hub = createHub({
  publicUrl: 'https://app.example.com',
  store,
  getUser: async (req) => (await cookieUser(req)) ?? (await tokens.verify(req)),
});
```

- 访问令牌有效期为 **15 分钟**，刷新令牌有效期为 **30 天**（`accessTtlMs`、`refreshTtlMs`）。令牌是随机的 256 位值，只存储 SHA-256 哈希。
- `refresh` 会轮换两种令牌。刷新令牌被再次出示时，整个设备登录会被吊销，令牌窃取者和设备都会退出。上一个访问令牌在过期前仍然有效。`revoke` 会立即终止该次登录及其全部令牌。
- 设备登录因 `revoke` 或刷新令牌重用而结束时，`onRevoke` 会运行一次。在此处解绑该登录的推送令牌。
- `AppTokenStore.rotate` 必须以单一事务原子执行。只有在旧记录尚未轮换且该令牌族没有任何记录被吊销时，才能把旧记录标为已轮换并插入新记录。

原生请求不携带 `Origin`，因此通过 Hub 的跨站检查。来自其他站点的网页仍会收到 `403 forbidden_origin`。使用站点 Cookie 的浏览器扩展会发送自己的 `Origin`，可通过 `createHub({ trustedOrigins: ['chrome-extension://<id>'] })` 将其加入允许列表。只允许精确的源，不支持通配符、路径或尾部斜杠。Hub 不会因此添加 CORS 响应头。

## 站点为 Expo 应用提供的端点

`examples/connected-expo` 通过站点自己的路由登录，协议见[示例 README](https://github.com/ptmafia/uncage/blob/main/examples/connected-expo/README.md)。在 Hub 之外实现这些路由。

| 路由 | 请求 | 响应 |
| --- | --- | --- |
| `POST /api/app/sign-in` | 站点的凭据，以及可选的设备名称 `device?` | 调用 `tokens.issue(user.id, { name: device })`，返回 `200 { accessToken, refreshToken, tokenId, expiresAt, user }` |
| `POST /api/app/token/refresh` | `{ refreshToken }` | 调用 `tokens.refresh` 成功后返回 `200` 和新的一对令牌。令牌被吊销、过期或重用时返回 `401`，应用退出登录 |
| `POST /api/app/token/revoke` | `Authorization: Bearer <access>`，或在访问令牌过期时传入 `{ refreshToken }` | 调用 `tokens.revoke(tokenId, { userId })` 或 `tokens.revokeByRefreshToken(refreshToken)`，返回 `204` |
| `POST /api/app/push-tokens` | Bearer 令牌和 `{ token: 'ExponentPushToken[…]', platform: 'ios' \| 'android' }` | 返回 `204`。**按令牌插入或更新**，归属改为该用户和此次登录的 `tokenId`，移除原有的用户或登录关联 |
| `DELETE /api/app/push-tokens/:token` | Bearer 令牌，路径中的令牌经过 URI 编码 | 删除后返回 `204` |

应用每次在设备上登录时注册一次推送令牌，退出时移除。推送令牌属于设备。手机离线时，退出请求可能没有到达站点。如果另一人在同一设备上登录，按令牌插入或更新可以防止新用户收到上一位用户的通知。请在表中对令牌设置唯一约束。推送和通用链接需要开发构建版本，Expo Go 无法使用。iOS 推送需要付费 Apple Developer 账户。React Native 仍处于预览阶段，尚待真机验证。Chrome 扩展已在 Chromium 中使用模拟运行时验证。参阅[兼容性矩阵](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate)。
