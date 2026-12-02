---
title: "其他 Fetch 平台"
description: "通过 Fetch 请求处理函数托管 Uncage hub。"
---

Hub 的根导出使用 Web API。将 `/.well-known/uncage` 和 `/uncage/*` 的请求交给 `hub.handle(request)`。其他请求返回 `null`，包括由应用提供的配对和断开连接页面。

使用共享 PostgreSQL 存储和消息总线。平台无法维持监听连接时可选用 `bus: 'poll'`。如平台提供延长请求生命周期的函数，将其传入 `waitUntil`。Hub 和界面使用同一 origin。

参考 [Cloudflare Workers 示例](/docs/zh-cn/deploy/cloudflare-workers/)配置环境绑定和维护任务。上线文件上传或长轮询前，检查平台的请求时长和大小限制。
