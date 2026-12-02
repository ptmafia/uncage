---
title: 选择部署方式
description: 在长时间运行的 Node.js 服务和 Fetch 平台上的 HTTP Hub 之间选择。
---

Hub 运行在网站后端。按网站的托管方式选择挂载方案。浏览器和用户电脑都通过网站的源访问 Hub。

## 对比

| | 长时间运行的 Node.js 服务 | 无服务器或 Fetch 平台 |
| --- | --- | --- |
| 挂载 | `toNodeHandler(hub)` 和 `await attachWebSocket(hub, server)` | 将 API 和发现请求交给 `hub.handle(req)` |
| 代理传输 | `/uncage/agent/ws` 上的 WebSocket，也支持 HTTP | 通过 HTTP 长轮询获取命令，通过 POST 提交报告 |
| 存储 | 单进程用持久磁盘上的 PGlite，也可以用共享 PostgreSQL | 共享 PostgreSQL |
| 跨实例唤醒 | PostgreSQL LISTEN 连接、Redis 或轮询 | 轮询或兼容的共享总线 |
| 清理 | Node 适配器定期运行 `hub.sweep()` | 在定时任务中运行 `hub.sweep()` |

## 决策

- 应用运行在常驻的 Node.js 进程或容器中，请看 [部署到 Node.js](/docs/zh-cn/deploy/node/)。
- 使用 Vercel 上的 Next.js，请看 [部署到 Vercel](/docs/zh-cn/deploy/vercel/)。
- 使用 Cloudflare Workers，请看 [部署到 Cloudflare Workers](/docs/zh-cn/deploy/cloudflare-workers/)。
- 其他 Fetch 运行时请看 [其他 Fetch 平台](/docs/zh-cn/deploy/other-fetch-platforms/)。

## FaaS 模式的成本

在线代理会不断发起新的 HTTP 长轮询请求来获取命令。Hub 也会读取存储，为浏览器提供事件并向代理投递命令。估算时请计入打开的请求、数据库查询以及平台对请求时长和请求体大小的限制。按照部署环境设置 Hub 的等待时间和文件大小上限。

### 什么时候改用传统模式或加上 Redis

当许多电脑长时间保持在线时，常驻 Node.js 服务的代理 WebSocket 可以减少 HTTP 轮询。共享 PostgreSQL 或 Redis 总线可以在消息提交后及时唤醒订阅方。请使用托管平台支持的总线。

## 两种模式相同的部分

两种部署都使用同样的 `createHub` 认证回调、能力清单和 Hub 客户端。网站在 `/uncage/pair` 提供需要登录的配对页，并在 `/.well-known/uncage` 提供发现接口。

## 以后切换

保留公共站点源和共享 Hub 数据库可保留配对和历史记录。迁移到空数据库后需要重新配对。使用共享 PostgreSQL 时，配置受支持的总线，并让所有 Hub 实例使用同一套选项。
