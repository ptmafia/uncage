---
title: "添加 ACP agent"
description: "向已连接的网站提供已安装的 Agent Client Protocol 运行时。"
---

使用 `uncage runtimes list --all` 查看注册表。安装选定的可执行文件，然后用 `uncage runtimes add <id>` 确认可向网站提供该运行时。若已安装的 agent 不在注册表中，可用 `uncage runtimes add --command "<command line>"`。

运行 `uncage runtimes` 查看可用性，以及如何处理未登录或缺少沙箱的问题。网站授权可以限制显示的运行时。参阅[运行时](/docs/zh-cn/reference/runtimes/)。

## ACP 预设

| 预设 | 运行时 | 可执行命令 | 添加 |
| --- | --- | --- | --- |
| `claude` | Claude Code (ACP) | `claude-agent-acp` | `uncage runtimes add acp-claude` |
| `gemini` | Gemini CLI (ACP) | `gemini --acp` | `uncage runtimes add gemini` |
| `opencode` | OpenCode (ACP) | `opencode acp` | `uncage runtimes add opencode` |

技能加载、文件、终端与会话恢复能力因运行时而异。适配器可返回 `not_installed` 或 `auth_required`。
