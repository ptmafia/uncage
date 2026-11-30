---
title: Local 模式快速上手
description: 在运行编程智能体的电脑上启动内置浏览器对话。
---

Local 模式在一台电脑上启动 Hub、代理和对话界面。你可以用它操作本地项目，也可以连接同一台电脑上的应用。

## 复制给你的 coding agent 的提示词

> 按 https://uncage-dev.vercel.app/docs/zh-cn/start/quickstart-local.md 为这个项目配置 Uncage 1.0 Local 模式。先使用内置对话。如果项目需要自己的对话页，参考仓库中的 Next.js 本地代理示例，把 bearer token 保留在服务器端。报告执行的命令、修改的文件和验证结果。

## 1. 前置条件

安装 Node.js 22.15 或更高版本，并在这台电脑上登录受支持的运行时。

## 2. 安装

安装 1.0 CLI，运行 `uncage doctor --sandbox` 检查运行时和沙箱。参阅 [在电脑上安装](/docs/zh-cn/start/install-on-your-computer/)。

## 3. 选择工作区

选一个项目目录，例如 `~/code/my-project`。运行时会在工作区内工作。请选择用户主目录下范围更小的文件夹。

## 4. 启动 Uncage 服务

先停止正在运行的前台代理。如果后台服务正在运行，执行 `uncage service stop`。然后在命令中指定项目目录。

```sh
uncage serve --workspace /path/to/project --only-local
```

CLI 在 `http://127.0.0.1:7357` 打开一次性登录链接。加上 `--no-open` 时，请手动打开打印的链接。按 Enter 获取新链接，按 Ctrl+C 退出。

选择可用的运行时，并发送一条关于工作区的提示词。回复会流式显示。运行时请求审批时，对话会暂停等待确认。使用对话期间请保持命令运行。

## 5. 运行你的应用

如果要连接自己的本地网页，启动 Hub 时打印访问令牌。

```sh
uncage serve --workspace /path/to/project --only-local --print-token --no-open
```

把打印的 `UNCAGE_TOKEN` 设为应用的服务器环境变量。将 `/uncage/*` 转发到 `http://127.0.0.1:7357/uncage`，由服务器在 `Authorization: Bearer` 请求头中附加令牌。应用只监听回环地址，校验 Host 和 Origin，请把令牌保留在服务器端。参考 [Next.js 代理示例](https://github.com/ptmafia/uncage/tree/main/examples/nextjs-default-chat) 或 [React 无界面组件示例](https://github.com/ptmafia/uncage/tree/main/examples/react-headless-chat)。

## 下一步

工作区和权限选项见 [Local 模式参考](/docs/zh-cn/reference/local-mode/)。如果网站用户各自连接自己的电脑，请看 [Connected 模式快速上手](/docs/zh-cn/start/quickstart-connected/)。
