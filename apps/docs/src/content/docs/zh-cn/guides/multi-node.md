---
title: "多个 hub 节点"
description: "共享持久化事件日志，并跨节点唤醒等待中的请求。"
---

所有节点使用同一个 PostgreSQL `HubStore`。使用有长期 LISTEN 连接的 `postgresBus`，或使用 `@uncage/hub/node` 提供的 `redisBus`。总线只传递唤醒通知。读取方按游标从 PostgreSQL 顺序取回事件，错过通知也可以恢复。

无法维持长期监听的函数可用 `bus: 'poll'`。它在请求等待期间定期查询共享存储。所有节点须使用同一公开 URL 和能力清单。

参考 [Node 部署](/docs/zh-cn/deploy/node/)与 [Vercel 部署](/docs/zh-cn/deploy/vercel/)的配置。
