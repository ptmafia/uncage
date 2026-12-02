---
title: 配对界面（1.0）
description: "站点为 Uncage 1.0 的电脑连接提供的界面，包括回环配对页、带警告的无浏览器票据页、连接通知和断开连接链接，以及显示运行时状态的电脑列表。"
---

> 本页适用于 Uncage **1.0**（`1.0.0-next`）。配对的原理和安全机制见[配对](/docs/zh-cn/concepts/pairing/)。界面组件来自 `@uncage/react-ui`，全部组件的接入方式见 [`examples/web-chat`](https://github.com/ptmafia/uncage/blob/main/examples/web-chat/src/App.tsx)。

> 运行 `uncage connect` 前，请安装 [1.0 CLI](/docs/zh-cn/start/install-on-your-computer/)。

**用户登录站点后开始配对，在电脑上完成。** Hub 提供 API，站点在自己的源上为登录用户提供三个页面：`<basePath>/pair`、`<basePath>/machines/<id>/disconnect` 和电脑列表页。为每个页面设置 `Content-Security-Policy: frame-ancestors 'none'`。

```tsx
import { createUncageClient } from '@uncage/client';
import { ConnectHeadless, MachineList, PairPage } from '@uncage/react-ui';

const client = createUncageClient({ baseUrl: '/uncage' });

// <basePath>/pair: the page `uncage connect <site>` opens in the computer's browser.
export const Pair = () => (
  <PairPage client={client} params={Object.fromEntries(new URLSearchParams(location.search))} switchAccountHref="/logout" />
);

// Settings → Computers, also the target of "Not you? Disconnect".
export const Computers = ({ highlight }: { highlight?: string }) => (
  <div className="uc-root">
    <MachineList client={client} {...(highlight ? { highlight } : {})} />
    <ConnectHeadless client={client} />
  </div>
);
```

## 有浏览器的电脑配对页

`uncage connect <site>` 在电脑的浏览器中打开 `<site>/uncage/pair?challenge=…&callback=http://127.0.0.1:<port>/cb&state=…`。`<PairPage>` 显示以下内容。

- **已登录为**，显示 `getUser` 返回的 `label`（未提供则显示 ID），并提供**切换账户**链接（`switchAccountHref`），方便用户在连接前发现登录了错误的账户。
- 站点的源和站点可向电脑请求的权限，包括文件（该站点自己的工作区文件夹）、网络允许列表、Shell、站点工具、技能和最高权限级别。
- **连接此电脑**。点击后批准配对，Hub 将浏览器重定向至电脑的一次性回环地址并携带配对码。运行任何任务前，电脑会请用户确认同一份权限列表。

Hub 只接受 `http://127.0.0.1:<port>/cb` 作为回调地址。如果回调使用 `localhost`、IPv6 或远程地址，或者 challenge 格式不正确，页面会显示 Hub 的错误并隐藏连接按钮。

## 没有浏览器的电脑（票据）

尚无电脑连接时，聊天界面显示**连接你的电脑**，提供 `uncage connect <your site>` 命令，以及打开票据流程的**那台电脑没有浏览器（SSH 服务器、CI、WSL）？**入口。也可在电脑列表页渲染 `<ConnectHeadless>`。

点击**连接无浏览器的电脑**会创建一张票据。票据绑定当前登录的用户，仅可使用一次，10 分钟后到期。页面显示以下命令。

```sh
uncage connect https://app.example.com --ticket uct_…
```

页面同时显示复制按钮、完整的 10 分钟倒计时和**请勿将此命令发送给任何人，包括支持人员**的警告。在命令使用或到期前，任何拿到命令的人都能把自己的电脑连接到该账户。倒计时结束后，页面仍会继续检查 30 秒，以显示在最后一刻兑换票据的电脑。之后才会显示命令已过期、没有电脑连接。

## 电脑连接后

电脑使用票据后，命令会被替换为**「&lt;名称&gt;」（&lt;操作系统&gt; · &lt;IP&gt;）刚刚连接。是别人连接的吗？断开连接**。电脑自行指定名称，因此名称与 Hub 看到的操作系统和 IP 分开显示。点击**断开连接**会立即吊销该电脑的连接。

站点应在页面外通知用户。`createHub({ onMachineConnected })` 在每次配对后调用回调，并传入电脑、连接方式（`browser` 或 `ticket`）和 `disconnectUrl`。通过邮件或推送通知用户，链接指向渲染 `<MachineList highlight={id} />` 的断开连接页。可传入 `?disconnect=<id>`，也可从 `/uncage/machines/<id>/disconnect` 读取 ID。如果电脑已经移除，列表会给出提示。

## 你的电脑

`<MachineList>` 为每台电脑显示以下信息。

| 显示内容 | 含义 |
| --- | --- |
| 在线，或「离线 · 上次在线时间……」 | Agent 是否连接到 Hub |
| **尚未连接** | 已配对，但 Agent 尚未到达站点。连接后会显示运行时。 |
| 操作系统、IP、连接方式、添加日期 | 「通过该电脑的浏览器连接」或「通过票据连接」 |
| 已确认访问权限／等待确认 | 电脑上的用户是否接受了当前清单。等待时显示 `uncage sites accept <site>`。 |
| 运行时 | **就绪**、**需要登录**，或**不可用**，并显示原因与解决办法。 |
| **此电脑的隔离较弱** | 电脑的操作系统沙箱为 `weak` 或 `none`。 |
| **运行时状态未知** | Agent 版本过旧，无法报告运行时。 |

不可用的运行时会禁用，并保留在列表中。`<RuntimeAvailability runtimes={machine.runtimes} />` 可单独显示运行时列表。创建会话时，`<RuntimeSelector>` 也会禁用不可用的运行时，并显示相同原因。点击**断开连接**时先询问确认，再吊销电脑连接。此后使用该电脑的令牌会收到 `machine_revoked`。
