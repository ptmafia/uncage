---
title: 聊天界面（1.0）
description: "Uncage 1.0 中 @uncage/react-ui 提供的 Kumi 风格默认聊天界面及各项控件的用法。"
---

> 本页适用于 Uncage **1.0**（`1.0.0-next`）。所有属性见 [`@uncage/react-ui` README](https://github.com/ptmafia/uncage/blob/main/packages/react-ui/README.md)。

> 运行 `uncage connect` 前，请安装 [1.0 CLI](/docs/zh-cn/start/install-on-your-computer/)。

`@uncage/react-ui` 提供开箱即用的聊天界面，包括会话侧栏、对话区和 Claude Code 风格的消息编辑区。界面采用纸色背景、墨色按钮、无边框的工具步骤和琥珀色的审批卡片。它基于 [`@uncage/react`](/docs/zh-cn/reference/react/)，显示的内容来自会话事件日志，用户操作发送给 Hub。

```tsx nocheck
import { createUncageClient } from '@uncage/client';
import { AgentChat } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';

const client = createUncageClient({ baseUrl: '/uncage' });

<div style={{ height: '100vh' }}>
  <AgentChat client={client} />
</div>;
```

## 消息编辑区

| 控件 | 行为 |
| --- | --- |
| 模型、推理力度 | 显示运行时报告的选项，选择「默认」可清除设置。通过 `updateSettings` 保存到会话，从下一次运行起生效。运行时未报告选项时隐藏。 |
| 权限 | 只读、编辑文件（默认）、完全访问，以站点的 `maxPermission` 为上限。「近似」表示该级别通过更严格或近似的运行时原生模式实现。选择完全访问时会先询问确认。从下一次运行起生效。 |
| +（附件）、拖放、粘贴 | 立即上传到会话（Hub 默认每个文件最多 25 MiB，每条消息最多 20 个）。运行时不接受附件时禁用控件并显示原因，仅支持图片的运行时只接受图片。 |
| 发送／停止 | 用消息文本、文件和权限级别启动运行。点击停止会取消运行。 |

没有打开会话时，首次发送会在所选电脑和运行时上创建会话，再用事先选好的设置发送消息。电脑确认会话之前，对话显示「正在等待 &lt;电脑&gt; 启动会话……」。如果电脑拒绝，或者一分钟内未确认（`sessionStartTimeoutMs`），对话会提示消息未发送，并提供**重试**。重试会发送同一提示词、文件、模型、推理力度和权限级别。如果电脑拒绝了首次创建，则改在新会话中重试。电脑确认会话后，所选模型和推理力度即保存到会话中。

## 对话区

- 助手消息以 Markdown 流式显示。原始 HTML 不会执行，不安全的链接会被移除。
- 工具步骤显示在答复之间，如「N 个步骤 · 12 秒」。输出过大、无法内嵌的步骤提供**完整输出（大小）**链接。
- 审批用琥珀色卡片显示命令或路径。选择「仅允许一次」或「拒绝」后，卡片收起为一行。
- 事件流断开时，横幅显示「正在重新连接……」。停止时会提供**重试**。

## 电脑和运行时状态

- 电脑上不可用的运行时会禁用，并显示原因和解决方法。
- 缺少完整操作系统沙箱的电脑显示**此电脑的隔离较弱**。
- Agent 未报告运行时时，电脑显示**运行时状态未知**。
- 电脑离线时，消息编辑区禁用，直到电脑恢复在线。

## 连接电脑

用户在站点登录后发起配对，并在电脑上完成。尚无电脑连接时，聊天界面显示**连接你的电脑**，提供在该电脑上运行的 `uncage connect <your site>` 命令、实时更新的「正在等待你的电脑……」状态，以及无浏览器的配对流程。可向 `<AgentChat>` 传入 `install={{ install, windows?, connectUrl? }}`，同时显示安装程序。配对页面、带有警告的无浏览器票据页面、连接成功提示、**断开连接**和电脑列表（`<PairPage>`、`<ConnectHeadless>`、`<MachineList>`、`<RuntimeAvailability>`）见[配对界面](/docs/zh-cn/reference/pairing-ui/)。
