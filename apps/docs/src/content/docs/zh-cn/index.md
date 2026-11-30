---
title: Uncage
description: 让你的网站连接运行在用户电脑上的编程智能体。
template: splash
hero:
  tagline: 你的网站负责对话和审批。用户连接自己的电脑，并确认网站可以请求编程智能体执行哪些操作。
  actions:
    - text: Connected 模式快速上手
      link: /docs/zh-cn/start/quickstart-connected/
      icon: right-arrow
    - text: Local 模式快速上手
      link: /docs/zh-cn/start/quickstart-local/
      variant: minimal
    - text: 给编程智能体
      link: /docs/zh-cn/start/for-coding-agents/
      variant: minimal
---

## Uncage 是什么

Uncage 1.0 把浏览器中的对话界面接到 Claude Code、Codex 等编程运行时。界面实时显示回复和工具步骤，提示用户审批，支持停止任务，并在页面刷新后恢复对话历史。

| | Connected 模式 | Local 模式 |
| --- | --- | --- |
| 运行时在哪里执行 | 在每位用户自己的电脑上，使用各自的运行时账号 | 在运行 CLI 的电脑上 |
| 如何开始 | 在网站挂载 `@uncage/hub`。用户执行 `uncage connect <site>` 配对并启动代理。 | 执行 `uncage serve --workspace /path/to/project` 打开内置对话。 |
| 历史存在哪里 | 网站的 Hub 存储 | 内置 Hub 的本地数据库 |

## 网站可以做什么

- 用 `getUser(req)` 接入现有登录，用 `@uncage/react-ui` 添加对话、配对和电脑管理。
- 用 `defineTool` 提供后端操作。工具处理函数会获得当前用户的 ID，也可以要求用户确认。
- 发布能力清单，描述工作区、网络、命令和工具的权限。用户在自己的电脑上确认授权。
- 在 Node.js、Vercel 或 Cloudflare Workers 上部署同一套浏览器 API。

## 从哪里开始

- 按 [Connected 模式快速上手](/docs/zh-cn/start/quickstart-connected/) 操作，或先了解 [工作原理](/docs/zh-cn/start/how-it-works/)。
- 按 [Local 模式快速上手](/docs/zh-cn/start/quickstart-local/) 启动内置对话。
- 在 [演示](/docs/zh-cn/start/try-the-demo/) 中体验配对和对话。
- 把 [Uncage 技能](/docs/skills/uncage/SKILL.md) 或 [纯文本目录](/docs/llms.txt) 交给编程智能体。

[兼容性矩阵](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate) 记录了已测试的运行时和平台。现有 0.x 部署请参阅 [迁移指南](/docs/zh-cn/reference/migrate-from-0x/) 和 [归档文档](/docs/zh-cn/archive/0x/)。
