---
title: "信任模型"
description: "网站能力、本机授权与运行时隔离。"
---

连接网站时，用户先在网站登录并[配对电脑](/docs/zh-cn/concepts/pairing/)，再在本机批准[能力授权](/docs/zh-cn/concepts/grants/)。Agent 检查命令、工具调用和审批是否符合本机授权。网站保存收到的对话、操作事件和文件。

网站可在授权范围内发起操作。如果网站遭入侵，这些权限会持续有效，直到用户在电脑上撤销。查看 `uncage activity` 检查请求和审批，用 `uncage sites revoke <site>` 断开连接。

macOS 上的 Seatbelt 和 Linux 上的 bubblewrap 提供文件系统隔离。Landlock 的网络隔离范围有限。Windows 和缺少合适沙箱的 Linux 环境隔离较弱，运行时可能访问工作区以外的文件。本机模型访问令牌可能被可运行的 agent 使用或发送到已允许的网络目标。查看[沙箱与剩余风险](/docs/zh-cn/reference/sandbox/)。
