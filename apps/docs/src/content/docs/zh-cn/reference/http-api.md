---
title: "HTTP API"
description: "1.0 浏览器客户端路由、配对以及 agent 端点。"
---

以下路径相对于 hub 基础路径，默认是 `/uncage`。Local Mode 在回环地址提供同一 API。浏览器请求由应用的 `getUser` 验证。带有 `Origin` 的写请求仅接受网站 origin 和配置的精确信任 origin。除文件上传外，POST 使用 JSON。

## 浏览器 API

| 方法及路径 | 用途 |
| --- | --- |
| `GET /api/site` | 站点 origin、清单和工具元数据 |
| `GET /api/machines` | 列出登录用户的电脑 |
| `POST /api/machines/:id/revoke` | 断开电脑 |
| `GET /api/sessions`, `POST /api/sessions` | 列出会话，或在指定电脑和运行时上创建会话 |
| `DELETE /api/sessions/:id` | 删除没有活动运行的会话 |
| `POST /api/sessions/:id/runs` | 启动运行 |
| `POST /api/sessions/:id/settings` | 更新会话设置 |
| `POST /api/runs/:id/cancel` | 取消运行 |
| `POST /api/approvals/:id/decision` | 允许或拒绝审批请求 |
| `GET /api/sessions/:id/events` | 订阅或回放有序事件 |
| `POST /api/sessions/:id/files` | 上传附件 |
| `GET /api/files/:id`, `DELETE /api/files/:id` | 读取或删除文件 |

使用 `Accept: text/event-stream` 订阅，使用 `Last-Event-ID` 恢复。客户端也可使用 `?after=<seq>&wait=25` 获取 JSON。重连与文件限制请参阅[浏览器客户端](/docs/zh-cn/reference/client/)和[附件](/docs/zh-cn/reference/attachments/)。

[配对](/docs/zh-cn/concepts/pairing/)介绍发现与账号绑定，[Agent 协议](/docs/zh-cn/reference/agent-protocol/)介绍 agent 请求，[错误参考](/docs/zh-cn/reference/errors/)介绍响应体。
