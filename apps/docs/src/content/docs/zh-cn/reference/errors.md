---
title: "错误"
description: "读取 hub 错误响应，使用错误码诊断问题。"
---

Hub 以 JSON 返回 `code`、`message` 和可选的 `details`。客户端遇到未知错误码时仍应显示返回的消息。

- `unauthorized` 和 `not_found`：请登录或检查账号是否拥有所请求的资源。
- `grant_pending` 和 `grant_denied`：在电脑上检查网站授权后重试。
- `runtime_unavailable` 和 `auth_required`：检查 `uncage runtimes`、运行时登录与沙箱。
- `session_busy` 和 `approval_already_decided`：会话或审批状态已变化。刷新后再试。
- `incompatible_protocol`：统一 hub 与 agent 版本。参阅[从 0.x 迁移](/docs/zh-cn/reference/migrate-from-0x/)。
- `ticket_expired` 和 `ticket_used`：登录网站并重新签发票据。参阅[配对](/docs/zh-cn/concepts/pairing/)。
- `file_too_large`：缩小附件或检查网站的[文件限制](/docs/zh-cn/reference/attachments/)。
