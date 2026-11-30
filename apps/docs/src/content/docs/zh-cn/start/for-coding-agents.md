---
title: 给编程智能体
description: 把 Uncage 1.0 技能、纯文本文档和集成提示词交给编程智能体。
---

## 交给 agent 什么

| 资源 | 用途 |
| --- | --- |
| [Uncage 技能](/docs/skills/uncage/SKILL.md) | 选择模式、接入项目登录并验证集成 |
| [纯文本目录](/docs/llms.txt) | 查找每一页的 Markdown 地址 |
| [纯文本指南合集](/docs/llms-full.txt) | 按顺序阅读当前指南 |

在指南 URL 后加上 `.md` 可获取 Markdown 版本，也可点击页面顶部的 **View as Markdown**。

### 安装技能

在项目里为 Claude Code 安装技能：

```sh
mkdir -p .claude/skills/uncage
curl -fsSL https://uncage-dev.vercel.app/docs/skills/uncage/SKILL.md -o .claude/skills/uncage/SKILL.md
```

## 提示词

### 为这个项目选择集成方式

> 阅读 <https://uncage-dev.vercel.app/docs/skills/uncage/SKILL.md>。判断项目需要在一台电脑上运行的 Local 模式，还是供用户连接各自电脑的 Connected 模式。Connected 模式按项目现有的托管平台选择部署指南，把 `getUser` 接入项目认证，并验证浏览器配对和对话。Local 模式先用 `uncage serve` 启动内置对话。报告执行的命令和通过的检查。

### 给 Next.js 应用加上 Connected 模式

使用 [Connected 模式快速上手](/docs/zh-cn/start/quickstart-connected/#复制给你的-coding-agent-的提示词) 的提示词。部署到 Vercel 时，请一并提供 [Vercel 部署指南](/docs/zh-cn/deploy/vercel/)，以使用 Fetch 处理函数、共享存储和定时清理路由。

### 给 Next.js 应用加上 Local 模式

使用 [Local 模式快速上手](/docs/zh-cn/start/quickstart-local/) 和其中的 Next.js 回环代理示例。把 bearer token 保留在服务器环境变量中。

### 把我们的某个功能开放为网站工具

> 阅读 <https://uncage-dev.vercel.app/docs/zh-cn/guides/define-tools.md>。用 `defineTool` 封装应用函数，验证输入，并使用 `ctx.user.id` 授权读写。需要用户审阅的变更应请求确认。使用支持网站工具的运行时测试。

### 从 Uncage 0.2 升级

使用 [1.0 迁移指南](/docs/zh-cn/reference/migrate-from-0x/) 更换旧版代理、保存需要的 0.x 部署数据，并与新 Hub 重新配对。
