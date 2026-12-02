---
title: "登录与配对批准"
description: "接入网站认证，并在登录后批准配对。"
---

在 `getUser(req)` 中验证会话，成功时返回 `{ id, label? }`，否则返回 `null`。为已登录账号显示配对页面，使用 `Content-Security-Policy: frame-ancestors 'none'` 等方式禁止被嵌入。

配对页面通过 `GET /uncage/api/pair` 读取信息，并向同源的 `POST /uncage/api/pair/approve` 发送 JSON 请求表示批准。Agent 验证回环响应，然后请电脑旁的用户确认网站授权。账号切换和登录跳转都应使用本站 origin。

参阅[配对](/docs/zh-cn/concepts/pairing/)与[配对界面](/docs/zh-cn/reference/pairing-ui/)。
