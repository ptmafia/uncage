---
title: 从 0.x 迁移
description: 更换 0.x Agent，用 Uncage 1.0 重新配对。
---

Uncage 1.0 使用全新的协议，需要重新安装。需要保留旧会话时，请保留原来的 0.x 部署及备份。Hub 和客户端应一起安装 1.0。

1. 使用 0.x CLI 运行 `uncage service uninstall`。
2. 运行 `npm uninstall -g @uncage/cli`。
3. 安装 1.0 CLI。对每个已升级的站点执行 `uncage connect <site>` 并确认新的授权。通过 `uncage agent` 启动 Agent，或安装当前用户的后台服务。

本地模式使用 `uncage serve` 和嵌入式 Hub。1.0 工作区已停用 `@uncage/core` 和 `@uncage/server`。
