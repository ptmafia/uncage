---
title: "本机授权"
description: "在运行 agent 的电脑上检查和撤销网站访问权限。"
---

网站声明所需的文件、Shell、网络、工具和运行时权限。Agent 将决策记录到本机授权中。任何变更都需要在该电脑上确认。

使用 `uncage sites list` 查看已连接网站。通过 `uncage sites accept <site>` 检查待确认的变更，用 `uncage sites revoke <site>` 断开连接。通过 `uncage activity` 查看以往决定。参阅[授权](/docs/zh-cn/concepts/grants/)与[沙箱](/docs/zh-cn/reference/sandbox/)的协作方式。
