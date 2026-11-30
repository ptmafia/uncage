---
title: 在电脑上安装
description: 在 macOS、Linux 或 Windows 上安装 Uncage 1.0 CLI 并连接网站。
---

准备 Node.js 22.15 或更高版本、npm 和受支持的编程运行时。在要运行任务的电脑上安装并登录运行时。已测试的平台和运行时见 [兼容性矩阵](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate)。

## 手动安装

1.0 候选版本在 npm 上可用后，从 `next` 标签安装 CLI。

```sh
npm install -g @uncage/cli@next
uncage version
uncage doctor --sandbox
```

如果使用源码构建，在 Uncage 仓库的根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter='@uncage/cli...'
node packages/cli/dist/bin.js version
```

在仓库根目录运行后续命令时，可以用 `node packages/cli/dist/bin.js` 代替 `uncage`。在 Windows 上，如果 PowerShell 阻止执行全局安装的 npm 脚本，请使用 `uncage.cmd`。

## 连接网站

```sh
uncage connect https://your.site
uncage agent
```

先在浏览器批准配对，再在这台电脑上确认网站授权，然后启动代理。使用网站期间请保持代理运行。没有浏览器的电脑可使用 [票据配对](/docs/zh-cn/concepts/pairing/)。

## 后台服务

想让代理在登录时自动启动，请运行 `uncage service install`。使用 `uncage service status` 查看运行状态，用 `uncage service uninstall` 移除服务。macOS 使用 launchd，Linux 使用 systemd 用户服务，Windows 使用任务计划程序。参阅 [后台服务](/docs/zh-cn/reference/background-service/)。

## Local 模式和升级

运行 `uncage serve --workspace /path/to/project` 启动 [Local 模式](/docs/zh-cn/start/quickstart-local/)。要更换旧版代理，请按 [从 0.x 迁移](/docs/zh-cn/reference/migrate-from-0x/) 操作。

管理网站、授权和运行时的命令见 [CLI 参考](/docs/zh-cn/reference/cli/)。
