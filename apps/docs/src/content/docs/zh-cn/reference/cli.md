---
title: CLI
description: 用 Uncage 1.0 命令行配对、运行 Agent 和启动本地模式。
---

使用 Node.js 22.15 或更高版本，并在这台电脑登录受支持的运行时。通过 `uncage <command> --help` 查看全部参数和退出码。

| 命令 | 用途 |
| --- | --- |
| `uncage connect <site>` | 在浏览器完成配对，再在电脑上审阅站点授权。 |
| `uncage connect <site> --ticket -` | 从标准输入读取一次性票据。 |
| `uncage agent` | 在前台运行 Agent。 |
| `uncage sites [list] [--json]` | 查看已配对站点和状态。 |
| `uncage sites accept <site>` | 审阅并接受变更后的授权。 |
| `uncage sites revoke <site> [--yes]` | 断开站点连接，撤销绑定。 |
| `uncage activity [<site>] [--limit <n>] [--json]` | 读取本地审计记录。 |
| `uncage runtimes [list] [--all] [--refresh]` | 查看运行时和 ACP 注册表。 |
| `uncage runtimes add <id>`、`uncage runtimes remove <id>` | 增删运行时，重启 Agent 后生效。 |
| `uncage doctor [--sandbox]` | 检查运行时、钥匙串和沙箱。 |
| `uncage dashboard` | 打开本地管理页面。 |
| `uncage serve [--workspace <dir>]` | 开启嵌入式 Hub、Agent 和本地聊天。 |
| `uncage service install`、`status`、`start`、`stop`、`restart`、`uninstall` | 管理当前用户的后台 Agent。 |
| `uncage version` | 显示 CLI 和协议版本。 |

配对和授权以站点展示的能力清单哈希为准。需要进行无人值守的接受时，先核对哈希，再传入 `--accept-grant <hash>`。`uncage connect --no-browser` 会打印浏览器确认地址。通过 `UNCAGE_HOME` 指定 Agent 主目录，运行时配置位于 `~/.uncage/config.json`。
