---
title: 运行时（1.0）
description: "Uncage Agent 与编码 Agent（Claude Code、Codex 或任意 ACP Agent）之间的 1.0 运行时契约，包括事件映射、能力和执行标志、各运行时的权限级别、站点独立状态、Shell 限制及实测状态。"
---

> 本页适用于 Uncage **1.0**（`1.0.0-next`）。0.x 运行时适配器使用其他契约。类型定义见 `@uncage/protocol` 的 `runtime.ts` 和[生成的 API 参考](/docs/api/protocol/)。

**运行时**是安装在用户电脑上的编码 Agent。Uncage Agent 通过统一契约驱动运行时，Hub、网站和授权逻辑无需调用运行时专用 API。三个包实现了这一契约。

| 包 | 运行时 ID | 后端 |
| --- | --- | --- |
| `@uncage/runtime-claude` | `claude` | 通过 Claude Agent SDK 使用 Claude Code |
| `@uncage/runtime-codex` | `codex` | 通过 stdio JSON-RPC 使用 `codex app-server` |
| `@uncage/runtime-acp` | `acp-<name>` | 通过 stdio 使用任意 Agent Client Protocol（v1）Agent，预设包括 `claude`、`gemini`、`opencode` |

Agent 不直接依赖这几个包，而是通过 `importRuntime(id, specifier, { options })` 按需加载。调用方负责解析模块标识符（如 `import.meta.resolve('@uncage/runtime-claude')` 或文件 URL）。某运行时未能加载、探测或提供自身描述时，会标记为不可用并给出原因，其他运行时继续工作。各包的 README 介绍其完整行为。

## 契约

```ts nocheck
interface Runtime {
  readonly meta: RuntimeMeta;
  probe(): Promise<RuntimeProbe>;
  capabilities(): Promise<RuntimeCapabilities>;
  run(input: RunInput, ctx: RunContext): AsyncIterable<RuntimeEvent>;
}
```

- **`meta`** 包含 `id`、`displayName` 以及运行环境所需的信息。`stateEnv` 是用于变更原生状态目录的环境变量，如 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`。`credentialEnv` 是在隔离状态目录下可用的登录凭据变量。`requiredEnv` 是要透传的提供商变量。`modelHosts` 是代理必须允许的模型 API 主机。
- **`probe()`** 返回 `{ available, version?, login: 'ok' | 'missing' | 'unknown', reason?, hint? }`。运行时不存在或未登录时返回状态和操作提示，不抛出异常。
- **`run(input, ctx)`** 执行一次运行。`input` 包含提示词、附件、站点工具（`siteTools.tools`，MCP 运行时另带 `siteTools.mcp`）、站点技能、权限级别、`settings`（`model`、`effort`）、用于恢复的 `nativeRef` 和下述 `exec`。`ctx` 提供取消用的 `signal`、`requestApproval(req)` 和 `callSiteTool(name, input)`。两个方法都经 Agent 宿主进行授权检查并记录审计（I4）。`signal` 触发后，这两个方法都会拒绝，适配器按拒绝授权处理。

Agent 为每次运行准备 `RunExec`。

| 字段 | 含义 |
| --- | --- |
| `workspace` | 后端的当前工作目录 |
| `scratchDir` | 每次运行的专用临时目录，存放适配器自己的文件（技能、插件、MCP 配置），位于工作区之外 |
| `stateDir` | 原生状态目录（通过 `meta.stateEnv` 设置）。使用用户自己的状态时为 `null` |
| `env` | 子进程环境。后端只收到此处的变量和适配器明确添加的变量，无权继承 Agent 的 `process.env` |
| `shell` | `none` 或 `workspace` |
| `network`、`proxy` | 站点网络允许列表与该次运行的出站代理 |
| `innerSandbox` | 运行时自己的沙箱是否启用 |
| `wrap` | 设置后，使用操作系统沙箱包装每次后端启动 |

每个适配器为**每次运行启动一个后端进程**，并在运行结束时关闭它。取消时先中断后端，3 秒后若仍在运行则强制结束，待后端退出才结束运行。发送终止事件后 10 秒仍在运行的后端也会被强制终止。在 macOS 和 Linux 上，后端在自己的进程组内运行。后端自行退出或被强制终止后，组内遗留的进程（如后台 Shell 命令或开发服务器）会收到 SIGTERM，3 秒后收到 SIGKILL。Windows 使用 `taskkill /T /F`，只能在后端运行时终止其整棵进程树。后端自行退出前留下的进程不会被清理。Agent 宿主等待每次运行的运行时退出（最多 5 秒），随后清理运行的临时目录，`Agent.stop()` 在此之后才完成。

## 事件

适配器只产生以下固定事件。没有对应字段的原生数据存放在事件的 `extensions` 中（JSON，最多 16 KiB）。超限数据会丢弃，并发出一条 `system.warning`。宿主将运行时事件映射到 Hub 事件。

| 运行时事件 | Hub 事件 |
| --- | --- |
| `message.started { messageId }` | `message.started`，带 `role: 'assistant'` |
| `message.delta { messageId, text }` | `message.delta`，带该消息的 `chunkIndex` |
| `message.completed { messageId, text }` | `message.completed` |
| `tool.started { toolId, name, kind, title?, input? }` | `tool.started` |
| `tool.updated { toolId, output? }` | `tool.updated` |
| `tool.completed { toolId, output?, durationMs? }` | `tool.completed` |
| `tool.failed { toolId, error, declined? }` | `tool.failed` |
| `warning { code, message }` | `system.warning` |
| `session.ref { ref }` | 在 Agent 的 `state.json` 中保存为会话的原生引用，无需上报 |
| `run.ended { outcome: 'completed' }` | `run.completed`，带 `durationMs` |
| `run.ended { outcome: 'failed', error }` | `run.failed` |

`run.ended` 只会在最后出现一次。`kind` 为 `read`、`edit`、`shell`、`network`、`site`、`mcp` 或 `other`，读取方将未知值视为 `other`。未知或无效的事件会丢弃。运行时未发出 `run.ended` 就结束，或抛出异常时，运行以 `runtime_error` 失败。取消的运行始终报告为 `run.cancelled`。

适配器使用以下错误码。

- `runtime_unavailable`：未找到运行时。
- `auth_required`：未登录，30 秒内返回，不会一直等待。
- `native_session_lost`：后端报告要恢复的会话不存在。Agent 清除原生引用，下一次运行从头开始。恢复超时或因其他原因失败时返回 `runtime_error`，并保留引用。
- `runtime_disconnected`：后端在运行途中退出。
- `invalid_request`：运行时不支持所提供的附件、站点工具或技能。
- `policy_denied`：ACP Agent 将使用比当前级别更宽松的模式。
- `runtime_error`：运行时错误。

## 能力

| 字段 | 值 |
| --- | --- |
| `siteTools` | `in-process`（Claude）、`mcp-http`（Codex、ACP，使用 Agent 为每次运行启动的 MCP 服务器）、`none` |
| `approvals`、`resume`、`cancel` | 布尔值 |
| `skills` | `native`（Claude，在临时目录中安装插件）、`prompt`（Codex、ACP，使用前置提示词及临时目录中的文件）、`none` |
| `attachments` | `{ images, files, maxBytes }` |
| `models`、`modelsAuthoritative`、`efforts` | `settings.model` 和 `settings.effort` 接受的值 |
| `permissions` | 每个级别的 `{ native, exact }`，见下文 |
| `enforcement` | `{ shellNone, innerSandbox, settingsInjectionSafe, proxyEnv }`，见下文 |
| `unsupported` | 对未启用的 1.0 必备能力（`siteTools`、`approvals`、`resume`、`cancel`）逐项给出原因。缺少原因时验证失败。 |

### 执行标志

| 标志 | 含义 | `claude` | `codex` | ACP |
| --- | --- | --- | --- | --- |
| `shellNone` | 运行时能拒绝所有 Shell 命令（站点的 Shell 为 `none`） | `true` | `false` | `false` |
| `innerSandbox` | 运行时自己的沙箱：`nests`（可在操作系统沙箱内运行）、`standalone-only`（只能单独运行）、`none` | `standalone-only` | `standalone-only` | `none` |
| `settingsInjectionSafe` | 不加载工作区设置（`.claude/settings.json` 中的钩子、`CLAUDE.md`、`.codex/config.toml` 等） | `true` | `false` | `false` |
| `proxyEnv` | 后端流量遵循 `exec.env` 中的代理变量 | `true` | `true` | `false` |

测试证明前，标志保守地设为 `false`。使用 `claude` 预设实测 claude-agent-acp 时，植入的钩子没有生效，但 Codex 和 ACP 仍声明 `settingsInjectionSafe: false`。

## 权限级别

站点在用户授权范围内为每次运行选择一个级别。

- **`read`**：仅可查看。适配器拒绝编辑与命令，或请求审批。
- **`write`**：可以编辑工作区。仍需审批的操作因运行时而异，见下表。
- **`grant`**：与 `write` 相同，但通过授权检查后，宿主直接以 `allow` 答复每个审批请求（审计记录 `approval.auto`），无需询问站点。

适配器将各级别映射到原生模式，通过 `capabilities().permissions[tier] = { native, exact }` 报告。`exact: false` 表示使用了更严格的原生模式，或后端自身的规则允许某些操作绕过审批，因而由操作系统沙箱保证权限边界。详见[沙箱](/docs/zh-cn/reference/sandbox/)。适配器不会发送 `bypassPermissions`、`danger-full-access` 或 `dangerFullAccess`。

### Claude Code（`claude`）

| 级别 | `native` | 工具 | 需要审批 | `exact` |
| --- | --- | --- | --- | --- |
| `read` | `default` | `Read`、`Glob`、`Grep`、`WebFetch`、`WebSearch`、`TodoWrite`、`Skill` | Web 工具 | 是 |
| `write` | `acceptEdits` | 另加 `Write`、`Edit` 和 `NotebookEdit`。Shell 非 `none` 时另加 `Bash`（Windows 为 `PowerShell`）。 | Shell 与 Web 工具 | 是 |
| `grant` | `acceptEdits` | 同 `write` | 同 `write`，由宿主答复 | 是 |

审批通过覆盖整个工具的 `permissions.ask` 规则执行。运行不加载工作区和用户设置（`settingSources: []`），并禁用用户的 claude.ai 连接器和 Claude Code 内置技能。

### Codex（`codex`）

| 级别 | `native`（`sandbox/approvalPolicy`） | 启用内层沙箱 | 关闭内层沙箱 | `exact` |
| --- | --- | --- | --- | --- |
| `read` | `read-only/on-request` | `readOnly`，无网络 | `externalSandbox` | 否 |
| `write` | `workspace-write/on-request` | 工作区使用 `workspaceWrite`，仅在站点允许主机时启用网络 | `externalSandbox` | 否 |
| `grant` | `workspace-write/never` | 同 `write` | 同 `write` | 否 |

Codex 的各级别均为 `exact: false`。共享 `CODEX_HOME` 时（默认值，见下文），Codex 加载用户自己的配置，因此用户的 MCP 服务器和执行策略规则可以在不询问 Uncage 的情况下操作（`capabilities().extensions.permissionsNote` 会说明）。使用 `on-request` 时，只有超出自身沙箱的请求才会发起审批。在 `read` 下，命令提升请求（在只读沙箱外执行命令）、文件变更和写权限请求会直接拒绝，只有网络请求需要审批。在 `grant`（`never`）下，Codex 不发起审批。**Codex 沙箱内的操作不会由授权守卫逐项检查**。操作由 Codex 自身沙箱（无操作系统沙箱时启用）、操作系统沙箱与代理限制。所有审批都发给客户端（`approvalsReviewer: 'user'`），Codex 的 Web 搜索已禁用。

### ACP Agent（`acp-*`）

| 级别 | 会话模式（若有） | Uncage 自行答复 | `exact` |
| --- | --- | --- | --- |
| `read` | 优先 `plan`，否则 `default` | 拒绝编辑、删除、移动、执行命令和退出计划模式 | 仅在 `plan` 模式且预设固定权限规则时为真 |
| `write` | 优先 `acceptEdits`，否则 `default` | 允许编辑、删除和移动工作区内的普通路径 | 仅在 `acceptEdits` 模式且预设固定权限规则时为真 |
| `grant` | 同 `write` | 同 `write`，其他操作由宿主批准 | 同 `write` |

其他操作需要审批。只有 `claude` 预设会通过会话的 `_meta` 固定 Agent 自身的权限规则，因此只有它可以精确映射。Agent 如果保留或切换到比当前级别更宽松的模式，运行以 `policy_denied` 失败。在 `read` 下，claude-agent-acp 退出计划模式的请求会被拒绝，运行以计划作为答复完成，并发出 `warning` `acp_plan_exit_declined`。计划模式可以将计划写到 Claude Code 自己的状态目录 `~/.claude/plans/`。

## 站点状态与隔离

运行的原生状态有两种模式：**隔离**（通过 `meta.stateEnv` 使用站点专属目录 `<home>/.uncage/runtime-state/<siteKey>/<runtimeId>`）和**共享**（使用用户自己的状态，多个站点均可看到会话和设置）。`hello.runtimes` 中的 `isolation` 表示各运行时的模式。每次运行的实际模式记录在 `run.started` 审计条目中。

具体模式取决于[沙箱](/docs/reference/sandbox/#per-site-runtime-state-and-logins)。

- **使用操作系统沙箱时**（`seatbelt`、`bwrap`、`landlock`），每次运行都隔离。运行时必须能迁移其状态，并能在该目录下登录。Agent 环境中至少要有一个非空的 `credentialEnv` 变量，或者使用凭据代理登录。在 macOS 上，Agent 在沙箱外从钥匙串读取 Claude Code 的短期访问令牌，然后通过 `CLAUDE_CODE_OAUTH_TOKEN` 传入。刷新令牌始终留在钥匙串里。若无法登录，运行时对该站点不可用，并显示原因及提示（`claude setup-token` 或需设置的变量）。这种情况下也不会使用共享状态。
- **在 `weak` 下**（无操作系统沙箱），运行时能迁移状态且已设置一个 `credentialEnv` 变量时，运行采用隔离状态。否则使用共享状态，授权确认界面会提示该运行时与用户的其他站点共享一份对话历史。

| 运行时 | `stateEnv` | `credentialEnv` | 在实际沙箱下 |
| --- | --- | --- | --- |
| `claude`、`acp-claude` | `CLAUDE_CONFIG_DIR` | `CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_API_KEY` | 设置任一变量即可。macOS 也可使用钥匙串凭据代理。 |
| `codex` | `CODEX_HOME` | `CODEX_API_KEY`、`OPENAI_API_KEY` | 需要 API 密钥变量。 |
| `acp-gemini` | 无 | `GEMINI_API_KEY`、`GOOGLE_API_KEY` | 不可用，无法按站点保存状态。 |
| 其他 ACP Agent | 无 | 无 | 不可用。 |

共享状态只出现在 `weak` 下。共享的 `CODEX_HOME` 会加载用户自己的 Codex 配置及 MCP 服务器。用户的 MCP 服务器若也叫 `uncage_site`，会与站点服务器冲突。运行时使用用户自己的凭据文件和状态目录（`credentialPaths`、`sharedStatePaths`）。隔离运行通过环境变量登录，不读取用户的登录文件。

子进程环境只包含允许列表中的操作系统、区域设置、代理和 CA 变量、运行时的 `requiredEnv` 和 `credentialEnv`，以及适配器明确添加的变量。

## Shell `none`

Shell 为 `none` 的站点只能使用强制执行该限制的运行时（`enforcement.shellNone`）。其他运行时对该站点显示为不可用，创建会话或运行时返回 `runtime_unavailable`。目前只有 Claude Code 符合要求，它会移除运行中的 Shell 工具并直接拒绝调用。

## 站点工具

Claude Code 在进程内提供站点工具。对于 Codex 和 ACP Agent，Uncage Agent 为每次运行启动一个回环 MCP 服务器（Streamable HTTP，`http://127.0.0.1:<port>/mcp`，使用每次运行专属的 Bearer 令牌）。适配器以 `uncage_site` 将它注册到后端，不支持 HTTP MCP 的 ACP Agent 使用 stdio 桥接。进程内调用和 MCP 调用都经过宿主的 `callSiteTool`，执行授权检查、`requiresConfirmation` 审批与审计。运行结束或取消时，待完成的调用返回 `run_ended`，服务器随即关闭。

## 外层与内层沙箱

Agent 的默认 `RunEnvironment` 为 `sandboxedRunEnvironment`，授权守卫为 `createGrantGuard`。每次运行时，`prepare` 根据站点已获接受的授权构建操作系统沙箱，返回包含以下字段的 `PreparedExec`。

- `wrap` 是**外层沙箱**的启动包装器（macOS 使用带有本次运行 Seatbelt 配置的 `sandbox-exec`，Linux 使用 bubblewrap 或 `landrun`），用于每次后端启动。`weak` 下为 `null`。
- `outerSandbox` 表示运行是否受实际操作系统沙箱限制。
- `network` 和 `proxy` 分别是运行的允许列表（站点的源、`network.allow` 和运行时的 `modelHosts`）和运行专用的出站代理。宿主通过 `HTTPS_PROXY` 和 `HTTP_PROXY` 放入子进程环境，并通过 `NO_PROXY` 保持回环可达。
- `shell` 为授权的 `shell`（无授权时为 `none`）。

运行时自己的沙箱称为**内层沙箱**。`enforcement.innerSandbox: 'nests'` 时启用 `RunExec.innerSandbox`，`standalone-only` 时仅在无外层沙箱时启用，`none` 时关闭。Claude Code 和 Codex 均为 `standalone-only`，因此在 Seatbelt、bubblewrap 和 Landlock 下关闭自身沙箱，由操作系统沙箱提供边界。在 `weak` 下保持开启。`hello.runtimes` 按运行时报告 `outerSandbox`（沙箱类型或 `none`）和 `innerSandbox`。

授权守卫裁决每个 `GrantAction`，包括 `runtimeAction` 和站点工具调用。`runtimeAction` 含每个运行时审批请求的类型及其 `target`（`command`、`path`、`host`、`url`、`tool`）。目标不会写入审计日志。运行时无需审批即可采取的操作由操作系统沙箱和代理限制。参见[授权检查](/docs/concepts/grants/#what-the-guard-checks)和[沙箱](/docs/zh-cn/reference/sandbox/)。

## 实测状态

[1.0 候选版本兼容性表](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate)记录了原生 Codex 适配器使用真实二进制的冒烟测试。从浏览器到 Agent 的 Codex 路径以及 Gemini CLI 的模型响应仍需验证。真实运行时测试仅在 `UNCAGE_LIVE=1` 时运行，CI 执行脚本化契约测试。

Claude Code 和通过 ACP 使用的 Claude Code 已在 macOS Seatbelt 下进行真实运行时测试，测试中所有越界操作均被拦截。bubblewrap 和 Landlock 尚未实测任何真实运行时，Codex 和 Gemini 尚未在操作系统沙箱下实测。参见[兼容性记录中的 1.0 信任测试](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#10-trust-phase-4)。
