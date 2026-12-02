---
title: 本地模式
description: 用 uncage serve 在本机运行 Hub 和聊天。
---

在装有运行时的电脑上执行 `uncage serve --workspace /path/to/project`。它在 `http://127.0.0.1:7357` 启动嵌入式 Hub 和 Agent。浏览器通过一次性链接登录。加上 `--no-open` 可手动打开终端打印的链接。在终端按回车可生成新链接。

使用 `--max-permission read|write|grant`、`--shell none|workspace` 和可重复传入的 `--allow-host <host>` 限定运行权限。`--only-local` 让 Agent 只连接本地 Hub。用 `--data-dir` 更改数据库和令牌保存位置。启动前先停止前台 Agent，或运行 `uncage service stop`。

## 接入本地应用

先运行 `uncage serve --print-token --no-open`。在本地应用的服务端把 `/uncage/*` 转发到 `http://127.0.0.1:7357/uncage`，同时添加 `Authorization: Bearer <token>`。本地应用只监听回环地址，校验 Host 和 Origin，并让令牌留在服务端。可参考仓库的 `examples/nextjs-default-chat` 和 `examples/react-headless-chat`。
