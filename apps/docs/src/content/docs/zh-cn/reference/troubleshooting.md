---
title: "故障排查"
description: "诊断安装、配对、运行时和连接问题。"
---

- **找不到 CLI。** 检查 Node.js 与 npm 是否安装，并确认 npm 的全局可执行文件目录已加入 PATH。
- **电脑离线。** 运行 `uncage service status` 检查后台服务，或在终端保持 `uncage agent` 运行。用 `uncage sites list` 核对网站 URL 与浏览器一致。
- **配对等待确认。** 在电脑上运行 `uncage sites accept <site>`，检查并确认请求的授权。
- **运行时不可用。** 运行 `uncage doctor --sandbox` 和 `uncage runtimes`。检查登录状态与运行时对站点凭据的要求。
- **事件流或 agent 请求断开。** 检查代理的连接升级、缓冲和请求超时规则。参阅[部署指南](/docs/zh-cn/start/choose-deployment-mode/)。
- **Local Mode 登录页面过期。** 重新运行 `uncage serve` 并打开终端打印的新一次性地址。参阅 [Local Mode](/docs/zh-cn/reference/local-mode/)。
