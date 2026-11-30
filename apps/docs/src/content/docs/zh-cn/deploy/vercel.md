---
title: 在 Vercel 上部署
description: 通过 Next.js 和共享 PostgreSQL 提供 HTTP Hub。
---

使用 `createHub` 配置 `postgresHubStore({ pool })`、站点源和认证回调。将 Hub 支持的各个 HTTP 方法转发给 `hub.handle(req)`，并转发 `/.well-known/uncage` 供 Agent 发现端点。所有实例使用同一数据库，并设置 `bus: 'poll'` 或共享 Redis 总线。

Vercel 上的 Agent 使用 HTTP。将事件流时长设在平台请求期限内，客户端会用上一次事件游标续接。附件大小应符合函数请求体上限。

定期通过经过认证的路由调用 `hub.sweep()`，清理过期上传和无引用的外部对象。仓库中的 Connected Demo 提供 `/api/cron/sweep` 和 Next.js 路由。FaaS 模式需要 `UNCAGE_FAAS=1`、`DATABASE_URL` 和至少 32 字节的 `DEMO_SECRET`。生产环境应接入自己的登录系统。
