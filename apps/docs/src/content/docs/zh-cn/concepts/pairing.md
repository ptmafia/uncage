---
title: "配对电脑"
description: "在运行 agent 的电脑上完成浏览器配对，或使用一次性票据。"
---

## 发现 hub

`uncage connect https://app.example.com` 读取站点的 `/.well-known/uncage`。Hub 必须与站点同源。除本机回环连接外，连接使用 HTTPS。

```json
{ "hub": "https://app.example.com/uncage", "pairPage": "https://app.example.com/uncage/pair" }
```

## 浏览器配对

Agent 在 `127.0.0.1` 启动一次性回调，随后打开网站的配对页面。用户登录网站并批准后，浏览器将配对码发送回该电脑。Agent 使用 PKCE 验证值交换机器令牌，并要求用户确认[能力授权](/docs/zh-cn/concepts/grants/)。

## 无浏览器的电脑

登录网站后创建一次性票据，在目标电脑上执行 `uncage connect <site> --ticket <ticket>`。票据十分钟过期，只能使用一次。切勿把该命令发给他人。没有交互终端时，可通过 `--accept-grant <manifestHash>` 预先确认精确的清单哈希，否则授权保持待处理。

## 网站配置

由网站提供已登录用户可访问的配对页面，阻止该页面被嵌入，并使用同源 JSON POST 批准配对。`onMachineConnected` 可用来通知用户新增设备。

```ts nocheck
createHub({
  publicUrl: 'https://app.example.com',
  store,
  getUser,
  capabilities: { version: 1, files: 'workspace', network: { allow: [] }, shell: 'none', tools: [], skills: [], maxPermission: 'write' },
  pairPageUrl: 'https://app.example.com/uncage/pair', // the default
  onMachineConnected: async (e) => notifyUser(e.userId, e.machine, e.disconnectUrl),
  clientIp: (req) => req.headers.get('x-real-ip'), // only if your proxy sets it
});
```

[英文版包含完整流程、路由和安全要求](/docs/concepts/pairing/)
