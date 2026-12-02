---
title: Agent 协议（1.0）
description: "Uncage Agent 与 Hub 之间的 1.0 协议，包括 HTTP 端点、承载相同消息体的 WebSocket 帧、命令和报告游标、授权和吊销端点、配对交换、错误映射、关闭码及限制。"
---

> 导出类型与方法签名请参阅[自动生成的 API 参考](/docs/api/hub/)。

Agent 只发起出站请求，使用电脑令牌（`Authorization: Bearer <token>`）认证。两种传输方式使用相同的消息体。WebSocket 帧为 `{ v, t, id?, ...body }`，其中 `body` 与同一操作的 HTTP 请求或响应体完全一致。

## HTTP 端点

以下路径相对于 Hub 的基础路径（默认 `/uncage`）。

| 请求 | 请求体或查询参数 | 成功响应 |
| --- | --- | --- |
| `POST /agent/hello` | `{ protocol, agentVersion, name, os, runtimes, grant? }`。Hub 为 `agentVersion`、`name` 和 `os` 各保留最多 256 个字符。HTTP 请求体最多 64 KiB，WebSocket 使用帧大小限制。`grant` 是 Agent 的授权状态，见下文。 | `{ protocol, reportCursor, commandCursorHint, manifest? }`，其中 `manifest` 是 Hub 提供的 `{ version, hash }`。 |
| `GET /agent/commands?after=N` | `after` 仅用数字表示，为非负整数。 | `{ commands: Command[] }`，按 `seq` 升序返回 `seq > N` 的命令，每次最多 100 条。用新游标继续查询。长轮询会等待命令到达、Hub 配置的等待时间到期（此时返回 `[]`），或请求取消。 |
| `POST /agent/reports` | `{ from, reports }` | `{ cursor, skipped }` |
| `GET /agent/manifest` | 无 | `{ manifest, manifestHash }`，即 Hub 提供的清单及哈希。 |
| `POST /agent/grant` | 授权状态（最多 4 KiB） | `204` |
| `POST /agent/revoke` | 无 | `204`，该电脑主动断开连接。 |

`hello` 协商协议版本。Agent 与 Hub 没有共同支持的版本时，返回 `409 incompatible_protocol` 和 `details: { hub, agent }`。

## 授权与吊销

Agent 通过**授权状态** `{ state, version, hash }` 报告该站点的授权。`state` 可为 `none`（无授权）、`pending`（清单等待本地确认，`version` 和 `hash` 属于待确认清单）或 `accepted`。Agent 在 `hello.grant` 中发送此状态，确认或收到新的待确认清单后，通过 `POST /agent/grant` 上报变更。Hub 将状态记录到电脑数据中，仅供展示（`GET /api/machines` 以 `grant` 返回）。Hub 无法记录的状态（如未知的 `state` 或超过 128 个字符的 `hash`）会记入日志并忽略，仍正常处理 `hello` 或报告。客户端解析 `GET /api/machines` 时，将无法识别的 `state` 视作 `unknown`，并原样保留未知的 `connectedVia`。

报告的哈希与 Hub 提供的清单哈希不一致时，Hub 向该电脑的命令日志追加一条 `grantUpdate { version, hash }`，命令 ID 为 `grant:<hash>`，每个哈希只追加一次。随后 Agent 通过 `GET /agent/manifest` 获取清单、重新计算哈希（哈希不一致时忽略）并将清单保存为待确认，同时报告 `pending`。用户在电脑上接受清单。详见[授权](/docs/concepts/grants/#upgrades-pending-manifests-and-acceptance)。

吊销连接有两种方式。

- `POST /agent/revoke` 让 Agent 主动断开连接（运行 `uncage sites revoke` 或拒绝首次确认）。Hub 将电脑标为已吊销。
- `POST /api/machines/:id/revoke` 由站点代表所有者调用。Hub 追加 `revoke` 命令并将电脑标为已吊销，正在等待的 Agent 会立即收到命令。

连接吊销后，使用该电脑令牌的请求均返回 `401`，错误码为 `machine_revoked`，打开的 WebSocket 以 4401 关闭。收到 `revoke` 命令或 `401 machine_revoked` 时，Agent 断开连接并删除站点的令牌、授权、待确认清单和注册表记录，保留站点文件夹。收到普通的 `401 unauthorized` 时，Agent 也会断开连接，并保留授权和令牌。

## 配对交换

以下两个端点不要求认证，用于向电脑签发令牌。浏览器侧流程见[配对](/docs/zh-cn/concepts/pairing/)。

| 请求 | 请求体 | 200 响应 |
| --- | --- | --- |
| `POST /agent/pair/exchange` | `{ code, verifier, name, os }`（回环配对，传入一次性配对码和 PKCE 验证器） | `{ machineId, token, origin, hubUrl, manifest, manifestHash }` |
| `POST /agent/pair/ticket` | `{ ticket, name, os }` | 同上 |

错误包括 `400 pair_code_invalid`（配对码未知、已使用或过期，验证器错误，或票据未知）、`400 ticket_used`、`400 ticket_expired` 和 `429 rate_limited`（带 `retry-after`，仅当站点提供 `clientIp` 时生效，每个 IP 每分钟最多尝试 10 次）。请求体最多 4 KiB。站点根路径的 `GET /.well-known/uncage` 返回 `{ hub, pairPage }`。

## WebSocket

`GET <base>/agent/ws` 在验证令牌后升级连接。升级被拒时返回普通 HTTP 响应（`401 unauthorized`，或 Hub 正在关闭时返回带 `retry-after` 的 `503`）。不提供 WebSocket 的服务器返回 404、405、426 或 501。Agent 的 `auto` 传输仅在收到这些状态码时回退到 HTTP。

Agent 发给 Hub 的帧均须包含用于关联请求和响应的 `id`。

| `t` | 消息体 | 响应 |
| --- | --- | --- |
| `hello` | 与 hello 请求体相同 | `welcome`（与 hello 响应相同） |
| `pull` | `{ after }` | 有可用命令时返回 `commands`（`{ commands }`，最多 100 条） |
| `reports` | `{ from, reports }` | `ack`（`{ cursor, skipped }`） |

Hub 发给 Agent 的帧包括 `welcome`、`commands`、`ack`（均带回请求 `id`），以及 `error`，其结构为 `{ v, t: "error", id?, status, error }`。`status` 是相同请求经 HTTP 发送时会得到的状态码，`error` 为 `{ code, message, details? }`。无法确定请求 ID 时省略 `id`。

首个请求必须是 `hello`。在 `hello` 成功前，如果帧不是有效 JSON、已知类型的帧不符合其结构，或收到 `hello` 以外的已知帧，Hub 会返回 `error` 并以 1008 关闭连接。`hello` 失败时同样处理。无论是否已完成 `hello`，未知类型的帧都会记录并忽略，连接保持打开且不回复。紧随 `hello` 发送的帧需等待其结果。每条连接最多可并行处理 16 个请求，例如在 `pull` 等待时提交 `reports`。超出限制时返回状态为 429、错误码为 `rate_limited` 的 `error`，连接保持打开。各处均容许未知字段、命令操作和事件类型。读取方不会因此断开连接或拒绝整个批次。

### 关闭码

| 代码 | 含义 |
| --- | --- |
| 1000 | 正常关闭 |
| 1001 | Hub 或 Node 适配器正在关闭，需重新连接 |
| 1008 | 协议要求未满足：`hello` 前收到的请求不是有效的 `hello`，或 `hello` 失败 |
| 1009 | 帧过大 |
| 4401 | 电脑令牌在连接期间被吊销，请勿重连 |

### 心跳

Node 适配器每 30 秒发送一次 ping，连续两次未收到 pong 就关闭连接。Agent 若 75 秒未收到任何帧、ping 或 pong，就终止连接。它也每 25 秒主动发送一次 ping。

## 游标

**命令游标（Hub 到 Agent）。** Hub 为每台电脑保留命令日志，每条命令都有 `seq`。Agent 持久化已处理的最大 `seq`（`commandCursor`），并用它作为 `after` 参数拉取命令。`hello` 返回 `commandCursorHint`，也就是日志中的最后一个 `seq`。命令的 `op` 为可扩展的字符串（`revoke` 断开连接，`grantUpdate` 通知有新清单）。命令参数中的 ID（`sessionId`、`runId`、`approvalId`、`toolCallId`）由 1 至 128 个字母、数字、`_` 或 `-` 组成（`ID_PATTERN`）。其他 ID 会导致命令返回 `commandResult { ok: false, error: { code: "invalid_request" } }`。Agent 记录最近 4096 个已处理的 ID，并跳过这些 ID，因此重复投递无影响。如果 Agent 丢失状态而 Hub 仍保存它的报告，或发现 `commandCursorHint` 小于本地游标（Hub 丢失日志），Agent 会重读日志。对于 `seq` 小于或等于此次 `hello` 的 `commandCursorHint` 的 `startRun`，Agent 返回 `commandResult { ok: false, error: { code: "invalid_request" } }`，Hub 将仍处于排队状态的运行标记为失败。读取 `startRun` 命令时，如果对应运行已不处于 `queued`，Hub 会将命令标为 `stale: true`。Agent 更新游标并写入审计日志，但不启动运行。

**报告游标（Agent 到 Hub）。** Agent 为每份报告依次分配连续的 `seq >= 1`。Hub 按电脑保存已应用的最大 `seq`（`reportCursor`，由 `hello` 返回）。

- `from` 是 Agent 上次收到确认的游标。超过 Hub 游标的 `from` 表示存在缺口。
- `seq` 小于或等于游标的报告已应用，因此重发时会被忽略。
- 剩余报告必须从游标连续递增（`cursor + 1, cursor + 2, ...`）。否则返回 `409` 和 `details: { cursor }`，不应用任何报告。Agent 从返回的游标重发。
- 如果某份报告没有整数 `seq >= 1`，整批返回 `400 invalid_request` 和 `details: { index }`。
- Hub 无法应用的报告（如类型未知、格式错误或属于另一台电脑的会话）仍推进游标并计入 `skipped`，该批报告继续处理。
- 同一台电脑并发发送 POST 时，先写入者推进游标。另一请求基于新游标重试一次，之后返回存储的游标，不应用报告。

## 错误映射

所有错误体均为 `{ code, message, details? }`。两种传输方式使用相同的失败分类。

| 状态 | 响应体 | Agent 错误分类 | Agent 行为 |
| --- | --- | --- | --- |
| 401 | `code: machine_revoked` | `unauthorized` | 断开连接（`revoked`）并清除站点记录。需重新配对。 |
| 401 | `code: unauthorized` | `unauthorized` | 断开连接（`revoked`），保留授权与令牌。 |
| 401 | 其他响应体（例如来自代理） | `unavailable` | 退避重试。 |
| 409 | `code: incompatible_protocol` | `incompatible` | 断开连接。请升级版本较旧的一端。 |
| 409 | `details.cursor` 是非负整数 | `gap` | 从该游标重发。 |
| 408、429 | 任意 | `unavailable` | 退避重试。 |
| 其他 4xx（400、404、413 等） | 任意 | `rejected` | 原样重试不会成功。 |
| 5xx、网络错误、超时、套接字关闭、非 Hub 响应 | 任意 | `unavailable` | 指数退避重连（默认 250 毫秒至 30 秒，使用全抖动）。 |

## 限制

| 限制项 | 上限 |
| --- | --- |
| 每次 POST 或每个 `reports` 帧的报告数（`MAX_REPORTS`） | 1000 份，超出时返回 `413 invalid_request`。 |
| 报告请求体（`MAX_REPORTS_BODY_BYTES`） | 4 MiB |
| WebSocket 帧（`MAX_AGENT_FRAME_BYTES`） | 报告请求体上限加 64 KiB。超出时以 1009 关闭。 |
| Hello 请求体 | HTTP 为 64 KiB，WebSocket 使用帧上限。 |
| 每次响应返回的命令 | 100 条 |
| 每条 WebSocket 上并行处理的请求 | 16 个，超出时返回 `error` 429 `rate_limited`。 |
| 单份报告 | 超过报告请求体上限减 64 KiB 时，Agent 截断报告（`truncated: true`、`originalBytes`），运行以 `run.incomplete` 结束。 |
| Agent 待发送队列 | 默认对可丢弃事件设 64 MiB 和 24 小时上限。超出任一限制时，尚未发送过的 `message.delta` 和 `tool.updated` 事件被丢弃，运行以 `run.incomplete` 结束，原因为 `outbox_overflow`。其他报告始终保留。 |
