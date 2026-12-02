---
title: Connected 模式快速上手
description: 运行 Next.js 参考网站、配对电脑，并在自己的应用中挂载 Hub。
---

在 Connected 模式下，网站运行 Hub，用户运行自己的编程智能体。先从 Next.js 参考应用开始。[部署方式对比](/docs/zh-cn/start/choose-deployment-mode/) 介绍 Node.js、Vercel 和 Cloudflare Workers 的部署方式。

## 复制给你的 coding agent 的提示词

> 为此项目添加 Uncage 1.0 Connected 模式，参考 https://github.com/ptmafia/uncage 中的 `examples/connected-demo`。先阅读 https://uncage-dev.vercel.app/docs/skills/uncage/SKILL.md 和此快速上手指南。将 `getUser` 接入现有登录，挂载 Hub 和发现路由，并添加需要登录的对话页与配对页。验证发现接口、电脑配对和本地授权确认，再发送一条提示词，检查回复能否流式显示。报告修改的文件，并说明哪些检查用了真实运行时。

## 开始之前

参考应用需要 Node.js 22.18 或更高版本与 pnpm。在要连接的电脑上安装 1.0 CLI 并登录受支持的运行时。参阅 [在电脑上安装](/docs/zh-cn/start/install-on-your-computer/)。

## 1. 安装

在 [Uncage 仓库](https://github.com/ptmafia/uncage) 的根目录运行以下命令。同时构建示例和 CLI，可以让两端使用同一版本。

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter='connected-demo...' --filter='@uncage/cli...'
pnpm --filter connected-demo start
```

打开 `http://127.0.0.1:3200`，输入演示用户名登录。任何能访问演示的人都能使用任意演示用户名。本教程在本机回环地址上运行演示。

## 2. 识别当前登录用户

在自己的应用中，让 `getUser(req)` 使用网站已有的登录逻辑。登录后返回稳定的账号 `id` 和可选的显示名称 `label`，未登录时返回 `null`。在配对页显示同一个账号，让用户确认这台电脑要连接到谁的账号。可参考演示的 [Hub 配置](https://github.com/ptmafia/uncage/blob/main/examples/connected-demo/lib/hub.ts)。

## 3. 定义一个工具

如果对话需要调用应用的后端操作，用 `defineTool` 定义工具并传给 `createHub`。按会话所有者限制访问范围，需要用户审阅的操作应请求确认。参阅 [定义网站工具](/docs/zh-cn/guides/define-tools/)。

## 4. 创建 hub

长时间运行的 Node.js 应用可以把 PGlite 存储放在持久磁盘上。1.0 候选版本在 npm 上可用后，一起安装这些软件包。

```sh
npm install @uncage/hub@next @uncage/client@next @uncage/react-ui@next @electric-sql/pglite ws
```

这个函数把 Hub 和应用挂在同一个 HTTP 服务器上。传入应用现有的认证回调和请求处理函数。

```ts title="server.ts"
import { createServer, type RequestListener } from 'node:http';
import { createHub } from '@uncage/hub';
import { attachWebSocket, pgliteHubStore, toNodeHandler } from '@uncage/hub/node';

export async function createSiteServer(
  publicUrl: string,
  getUser: (req: Request) => Promise<{ id: string; label?: string } | null>,
  app: RequestListener,
) {
  const store = await pgliteHubStore({ dataDir: './.uncage-hub' });
  const hub = createHub({ publicUrl, getUser, store });
  const handler = toNodeHandler(hub);
  const server = createServer((req, res) => handler(req, res, () => app(req, res)));
  const detach = await attachWebSocket(hub, server);
  return { server, hub, store, detach };
}
```

## 5. 自定义服务器

把用户实际访问的站点源设为 `publicUrl`，让服务器监听应用的端口。处理函数提供 `/.well-known/uncage` 发现接口和 `/uncage` 下的 Hub API。将它挂载在请求体解析器之前。关闭时依次分离代理 WebSocket、关闭 HTTP 服务器、关闭 Hub 和存储。[Next.js 自定义服务器](https://github.com/ptmafia/uncage/blob/main/examples/connected-demo/server.ts) 展示了路由、关闭流程和开发模式下的协议升级。

## 6. 对话页面

创建同源客户端，供对话页和配对页使用。

```tsx title="chat.tsx"
'use client';

import { createUncageClient } from '@uncage/client';
import { AgentChat, PairPage, type PairParams } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

const client = createUncageClient({ baseUrl: '/uncage' });

export function Chat() {
  return <AgentChat client={client} />;
}

export function Pairing({ params }: { params: PairParams }) {
  return <PairPage client={client} params={params} />;
}
```

给对话容器设置高度，留出显示消息和输入框的空间。通过应用自己的登录流程保护这个页面。

## 7. 审批页

在 `/uncage/pair` 渲染配对组件，要求用户登录。将 URL 里的 `challenge`、`callback` 和 `state` 作为 `params` 传入，登录前后保留完整配对 URL。该页面设置 `Content-Security-Policy: frame-ancestors 'none'`。用户批准时，`<PairPage>` 会调用 Hub 并跳转到返回的回环地址。参阅 [Next.js 配对页](https://github.com/ptmafia/uncage/blob/main/examples/connected-demo/app/uncage/pair/page.tsx) 和 [配对界面参考](/docs/zh-cn/reference/pairing-ui/)。

## 8. 启动网站

启动自己的应用后，打开对话页并登录。访问同源的 `/.well-known/uncage`，检查返回的 Hub 和配对 URL 是否正确。

## 9. 连接你的电脑（用户一侧）

在要运行编程智能体的电脑上执行以下命令。使用第 1 步的网站源，或换成你的站点源。

```sh
uncage connect http://127.0.0.1:3200
uncage agent
```

如果从源码构建，在仓库根目录用 `node packages/cli/dist/bin.js` 代替 `uncage`。先在浏览器批准配对，再在电脑上查看并确认授权，然后启动代理。后台服务已运行时，直接使用现有代理。没有浏览器的电脑可以在演示的 **Computers** 页面获取短期票据。参阅 [配对](/docs/zh-cn/concepts/pairing/)。

## 10. 发一个任务

回到对话，选择已连接的电脑和可用的运行时，发送「列出工作区中的文件」。确认回复逐步显示，并刷新页面查看对话历史。**Computers** 页面可以查看运行时状态并断开连接。

## 下一步

- [定义网站工具](/docs/zh-cn/guides/define-tools/)，让运行时调用应用后端。
- 部署到 [Node.js](/docs/zh-cn/deploy/node/)、[Vercel](/docs/zh-cn/deploy/vercel/) 或 [Cloudflare Workers](/docs/zh-cn/deploy/cloudflare-workers/)。
- [试用更小的 Node.js 和 React 参考应用](/docs/zh-cn/start/quickstart-web-chat/)。
