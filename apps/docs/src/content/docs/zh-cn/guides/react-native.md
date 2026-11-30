---
title: "React Native 应用"
description: "使用 Bearer 登录将原生应用连接到 hub。"
---

[Expo 示例](https://github.com/ptmafia/uncage/tree/main/examples/connected-expo)使用 `@uncage/client` 和 `@uncage/react/native`。设置网站 URL，实现[应用令牌路由](/docs/zh-cn/reference/push-and-app-tokens/)，然后使用开发构建运行应用。先通过网站配对电脑。

切到后台时应用暂停订阅，返回前台后从游标继续。使用 `expo/fetch` 支持 SSE。流式传输不可用时，客户端回退到长轮询。设备设置请参阅[推送通知](/docs/zh-cn/guides/push-notifications/)。Expo 支持处于预览阶段，仍需真机验证。
