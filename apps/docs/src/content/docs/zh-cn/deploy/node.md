---
title: 在 Node.js 上部署
description: 用 PostgreSQL、Redis 或 PostgreSQL LISTEN 运行 Uncage Hub。
---

在 Node.js 服务里，把 `@uncage/hub/node` 的 `toNodeHandler(hub)` 放在请求体解析中间件之前。它负责同源的 Hub HTTP、SSE 和发现端点。用 `await attachWebSocket(hub, server)` 把 Agent WebSocket 接入同一个 HTTP 服务，应用的其他 WebSocket 路径单独分流。

单进程本地环境可以使用 `pgliteHubStore({ dataDir })`。多实例使用 `postgresHubStore({ pool })` 和以下总线之一。

| 总线 | 用途 |
| --- | --- |
| `@uncage/hub/node` 的 `await redisBus({ url })` | Redis 发布订阅。同 Hub 一起安装 `ioredis`。 |
| `@uncage/hub` 的 `await postgresBus({ pool, listen })` | PostgreSQL LISTEN/NOTIFY，配置专用监听连接。 |
| `bus: 'poll'` | 平台没有通知通道时，定期轮询共享数据库。 |

将 `publicUrl` 设置为公开站点的源。通过 `getUser(req)` 识别浏览器请求所属账号，用 `PairPage` 渲染已登录用户的配对页。配置负载均衡器透传 SSE 和 `/uncage/agent/ws` 的升级请求。

仓库里的 Connected Demo 展示了 Next.js 自定义服务、PostgreSQL、Redis 和 Docker/Railway 配置。Node 适配器每小时运行一次 `hub.sweep()`。附件字节也可存放在共享外部对象存储。
