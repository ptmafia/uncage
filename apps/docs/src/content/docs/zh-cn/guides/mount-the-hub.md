---
title: "挂载 hub"
description: "在同源网站中接入 hub，并持久化事件日志。"
---

使用公开站点 URL、`HubStore` 和 `getUser` 创建 hub。认证函数返回已登录账号的 ID 和可选显示名称。将处理函数挂载在与聊天和配对页相同的 origin 上，包括 `/.well-known/uncage`。

在 Node 中，`toNodeHandler` 适配 HTTP 处理函数，`attachWebSocket` 注册 agent 的 WebSocket 接入点。Fetch 平台调用 `hub.handle(request)`，返回 `null` 时交给其他路由处理。

- [Node 部署](/docs/zh-cn/deploy/node/)
- [其他 Fetch 平台](/docs/zh-cn/deploy/other-fetch-platforms/)
- [配对与网站路由](/docs/zh-cn/concepts/pairing/)
