---
title: "应用认证"
description: "通过网站认证让原生应用与扩展登录。"
---

浏览器使用网站现有会话 Cookie。原生应用需要短期 Bearer 访问令牌和轮换的刷新令牌。客户端将访问令牌加入动态请求头。`getUser(req)` 负责验证两套凭据。

`@uncage/hub/app-tokens` 提供签发、验证、刷新和撤销函数。生产环境应持久保存令牌记录。将推送注册绑定到令牌族，并在撤销时解绑。

参阅[应用令牌 API 与路由](/docs/zh-cn/reference/push-and-app-tokens/)及 [Expo 示例](/docs/zh-cn/guides/react-native/)。
