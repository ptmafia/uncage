---
title: "浏览器扩展"
description: "将 Chrome 侧边栏连接到同一个 Uncage hub。"
---

[Chrome 扩展示例](https://github.com/ptmafia/uncage/tree/main/examples/connected-extension)在 Manifest V3 侧边栏显示聊天界面。它使用 `credentials: 'include'` 发送网站的会话 Cookie。将扩展的精确 `chrome-extension://<id>` 加入 `trustedOrigins`，并授予扩展访问 hub 的主机权限。各部署应使用稳定的扩展 ID。

首先通过网站配对电脑。扩展已在 Chromium 中使用模拟运行时完成构建与聊天验证。参阅[兼容性矩阵](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate)。
