---
title: 在 Cloudflare Workers 上部署
description: 通过 Hyperdrive 连接 PostgreSQL，在 Worker 上提供 HTTP Hub。
---

使用符合 Web 标准的 `@uncage/hub` 入口及共享 PostgreSQL。启用数据库驱动需要的 Worker 兼容标记，然后绑定 Hyperdrive。使用 `bus: 'poll'`。通过 `getUser(req)` 读取站点登录信息，并将执行上下文的 `waitUntil` 用于后台任务。

把相关请求转发给 `hub.handle(req)`。当 Hub 返回 `null` 时，由站点处理页面和静态文件。Agent 通过 HTTP 连接。

`examples/connected-cloudflare` 包含 Worker 的 fetch 入口和调用 `hub.sweep()` 的定时处理。设置部署的 `PUBLIC_URL`，替换 Hyperdrive 占位绑定，并在正式部署前用 `wrangler dev` 和本地 PostgreSQL 验证。
