---
title: "概念"
description: "了解 hub、agent 和能力授权如何协作。"
---

## 网站与 hub

网站在相同 origin 托管 hub 和浏览器界面。Hub 认证用户、保存会话和事件并传递指令。Agent 在用户电脑上执行任务，并执行本机授权。参阅[部署模式](/docs/zh-cn/start/choose-deployment-mode/)。

## 电脑与 agent

每台电脑配对到一个已登录的网站账号。Agent 主动建立连接，可连接多个网站，每个网站有自己的工作区和授权。参阅[配对](/docs/zh-cn/concepts/pairing/)和[授权](/docs/zh-cn/concepts/grants/)。

## 会话、运行与事件

会话是一台电脑上的一次对话，运行是一条提示语及其处理过程。Hub 顺序追加 `run.started` 和 `message.delta` 等事件。客户端可刷新页面，或从上次的游标继续。Agent 保留待发送队列，直到 hub 确认收到。

## 审批与权限级别

操作需要审批时，用户可单独授权。Agent 检查每个决定是否符合本机授权。`read`、`write` 和 `grant` 限制运行所请求的操作。参阅[信任模型](/docs/zh-cn/concepts/trust-model/)和[运行时能力](/docs/zh-cn/reference/runtimes/)。
