---
title: "安全"
description: "在保留配对、认证和本机授权边界的前提下部署 hub。"
---

- 使用网站会话或应用 Bearer 令牌认证请求。Hub 通过 `getUser(req)` 将浏览器资源限制在已登录账号范围内。
- 在同一 origin 部署浏览器界面、配对页和 hub。登录后才能显示配对页，且禁止被嵌入。扩展应使用精确信任 origin。
- 仅请求工作流程所需的最小授权。注明每个额外的网络目标，并说明系统隔离较弱的场景。
- 使用 `onMachineConnected` 发送包含断开链接的通知。在每个网站工具处理函数中验证授权和资源归属。

让网站在用户电脑上运行工具前，参阅[信任模型](/docs/zh-cn/concepts/trust-model/)与[沙箱参考](/docs/zh-cn/reference/sandbox/)。
