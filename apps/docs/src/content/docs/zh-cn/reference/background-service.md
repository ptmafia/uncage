---
title: 后台服务
description: 让当前用户登录系统时启动 Uncage Agent。
---

将 CLI 安装到稳定路径并完成站点配对后，运行 `uncage service install`。服务使用 macOS launchd、Linux 的 systemd 用户单元或 Windows 任务计划程序。

通过 `uncage service status` 查看状态，日志在 `~/.uncage/logs`。开启本地模式前先运行 `uncage service stop`。变更运行时后执行 `uncage service restart`，卸载则使用 `uncage service uninstall`。Node 或 CLI 路径改变时，重新执行 `uncage service install`。
