---
title: Web 对话参考应用
description: 运行 Uncage 1.0 的 Node.js 和 React 示例并连接一台电脑。
---

[`web-chat` 示例](https://github.com/ptmafia/uncage/tree/main/examples/web-chat) 在同一台 Node.js 服务器上运行 Vite 和 React 界面与 Hub。对话、配对和电脑管理页共用一个浏览器客户端。

## 运行示例

使用 Node.js 22.18 或更高版本和 pnpm，在仓库根目录运行：

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter='web-chat...' --filter='@uncage/cli...'
pnpm --filter web-chat start
```

打开 `http://127.0.0.1:3000/login?user=ada&label=ada@example.com` 进行开发登录。在仓库根目录另开一个终端，执行：

```sh
node packages/cli/dist/bin.js connect http://127.0.0.1:3000
node packages/cli/dist/bin.js agent
```

在浏览器中批准配对，在本机确认能力授权，然后回到对话。发送提示词前，请先安装并登录受支持的运行时。

## 如何复用到自己的网站

- [`server.ts`](https://github.com/ptmafia/uncage/blob/main/examples/web-chat/server.ts) 挂载发现接口、Hub API 和代理 WebSocket。把开发登录换成应用自己的认证方式。
- [`src/App.tsx`](https://github.com/ptmafia/uncage/blob/main/examples/web-chat/src/App.tsx) 渲染 `AgentChat`、`PairPage`、`MachineList` 和 `ConnectHeadless`。
- Next.js 集成示例请看 [Connected 模式快速上手](/docs/zh-cn/start/quickstart-connected/)。
