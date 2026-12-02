---
title: 沙箱（1.0）
description: "Uncage 1.0 如何限制站点在用户电脑上的运行，包括各平台的操作系统沙箱（Seatbelt、bubblewrap、Landlock、weak）、每次运行的出站代理、按站点保存的运行时状态和登录，以及实测范围和已知残余风险。"
---

> 本页适用于 Uncage **1.0**（`1.0.0-next`）。隔离机制的说明以[兼容性记录中的 1.0 信任测试](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#10-trust-phase-4)为依据，其中列出了测试命令、机器和版本，并标明尚未测试的情形。

站点在电脑上的每次运行受到三项限制。

1. **操作系统沙箱**按站点授权为每次运行构建。站点的 AI 可以读写自己的文件夹，可访问的其他路径很少。
2. **出站代理**按运行启动。运行只能通过它访问网络，代理仅允许授权中的主机。
3. **授权守卫**检查运行时请求审批的操作。详见[授权](/docs/zh-cn/concepts/grants/)。

操作系统沙箱和代理提供文件与网络边界。授权守卫只能看到运行时提出的请求。

## 沙箱类型

Agent 选择电脑支持的最强沙箱。

| 类型 | 适用环境 | 行为 |
| --- | --- | --- |
| `seatbelt` | 有 `/usr/bin/sandbox-exec` 的 macOS | 通过默认拒绝的 `sandbox-exec` 配置限制运行时及其启动的所有进程。 |
| `bwrap` | 能运行 `bwrap --ro-bind / / true` 的 Linux（允许非特权用户命名空间） | 使用 bubblewrap，运行仅可见绑定的目录，并使用独立的网络和进程命名空间。 |
| `landlock` | 没有 bubblewrap 的 Linux，且 `landrun`（≥ 0.1.17）能在当前内核执行全部规则。要求 Landlock ABI ≥ 9，可限制 D-Bus 会话总线或 `docker.sock` 等 Unix 套接字。 | 通过 `landrun` 应用 Landlock 文件规则。网络**仅按 TCP 端口**限制。 |
| `weak` | Windows、上述两种沙箱均不可用的 Linux，或无 `sandbox-exec` 的 macOS | 只设置运行的工作目录和出站代理。进程仍可读取其他文件或直接联网。 |

旧内核不使用 Landlock，因为无法隔离 Unix 套接字，此时电脑为 `weak`。会静默丢弃规则的 Landlock 不会被报告为沙箱。

授权确认时会提示较弱的隔离方式。

- `weak`：「此电脑的隔离较弱：站点的 AI 可以读取其文件夹之外的文件。」
- `landlock`：「此电脑的网络隔离有限：站点的 AI 可以向任意服务器发送 UDP，也可连接使用与 Web 代理相同 TCP 端口的任意服务器。」

测试运行可用 `UNCAGE_SANDBOX_KIND` 选择其他类型，但不能弱于自动检测的类型。缺少 `bwrap`、bubblewrap 网络桥接或 `landrun` 时，所有运行时对此次运行均不可用，不会回退到更弱的类型。

## 运行可访问的路径

| 权限 | 路径 |
| --- | --- |
| 可读写 | 站点文件夹 `~/Uncage/<site key>/`（`read` 级别只读）、`~/.uncage/sites/<site key>/runs/` 下此次运行的临时目录（`TMPDIR`）、运行时的站点专属状态目录 `~/.uncage/runtime-state/<site key>/<runtime>/` |
| 只读 | 系统目录（macOS 为 `/usr`、`/bin`、`/sbin`、`/System`、`/Library/Apple`、`/Library/Preferences`、`/private/etc`、时区数据库、`/opt/homebrew`、`/usr/local`、Xcode 和命令行工具。Linux 为 `/usr`、`/bin`、`/sbin`、`/lib*`、`/etc`、`/opt`、`/sys`、`/proc`）、此次运行的 `PATH` 中的目录、Agent 的 Node 安装目录和运行时安装目录 |
| 拒绝，即使在获准的目录内 | `~/.uncage`、`~/Uncage`（其他站点）、`~/.ssh`、`~/Documents`、`~/Desktop`、`~/Downloads`、`~/.aws`、`~/.config/gcloud`、`~/.azure`、`~/.kube`、`~/.docker`、`~/.gnupg`。macOS 还包括 `~/Library/Keychains` 和 Homebrew 的 `var` 目录树。 |
| 其他路径 | `seatbelt` 和 `bwrap` 会拒绝。Landlock 已配置对应规则，尚未测试。`weak` 不限制。 |

`PATH` 中的主目录及包含受限目录的条目会被移除。所有路径都先解析为真实路径。每次运行前，Agent 检查站点文件夹、临时目录、状态目录及其在主目录下的父目录，确认它们位于预期位置、真实存在且归当前用户所有，不能是符号链接。否则拒绝运行并记录 `sandbox.path_tampered`。移走符号链接后可重新运行。Seatbelt 还禁止运行删除、重命名或重建这些目录，但仍允许写入目录内容。这样运行无法把自己的文件夹换成会放宽下一次运行规则的链接。macOS 沙箱配置仅允许访问两个用于目录查询的系统服务，因此在运行中访问登录钥匙串（`security`）、启动应用（`open`）和发送 Apple 事件（`osascript`）均会失败。Seatbelt 在任意路径允许读取文件*元数据*（路径是否存在、大小、时间），在获准目录之外拒绝读取内容和列出目录。

运行环境只包含允许的变量，包括基本操作系统、区域设置、代理和 CA 变量，以及运行时所需的变量和登录变量。操作系统沙箱设定 `GIT_CONFIG_GLOBAL=/dev/null`，使站点不使用用户的全局 Git 配置。`uncage doctor --sandbox`（库中为 `describeSandbox`）会打印站点运行的规则，包括 Seatbelt 配置。

## 出站代理

每次运行都有独立代理。macOS、Landlock 和 `weak` 只监听 `127.0.0.1`。在 `bwrap` 下，代理监听专用 Unix 套接字，由桥接进程在运行的网络命名空间内提供服务。运行的 `HTTPS_PROXY` 和 `HTTP_PROXY` 指向该代理，Node 的 `fetch` 通过 `NODE_USE_ENV_PROXY=1` 使用这些变量。

- 支持 `CONNECT host:port`（字节隧道，不拦截 TLS）和普通 `http://` 请求。
- 目标须匹配运行的允许列表，包括站点的源（`host:port`）、`network.allow` 和运行时的模型主机。不带端口的规则允许 443 和 80，带端口的规则仅允许该端口。IP 字面量须完全匹配列表。
- Agent 自行解析主机名，沙箱中没有 DNS。
- **DNS 重绑定规则。** 公共可注册域名下的名称（包括站点自己的源和精确匹配规则）必须解析到公网地址。解析到回环、私有、链路本地、CGNAT 或其他非公网地址时拒绝请求。仅 `localhost`、`*.localhost`、`*.home.arpa`、无公共后缀的名称（单标签名称、`.internal`、`.lan`、`.local`、`.corp`、`.test`）和允许列表中的 IP 字面量可以指向本机或本地网络。此规则防止站点将自身 DNS 指向用户的路由器或局域网。**站点若需要访问用户网络中的主机，必须列出其 IP 字面量。**
- 拒绝时返回 `403`。请求格式错误或有歧义时返回 `400`。无法解析名称或主机无响应时返回 `502`。隧道闲置 10 分钟后关闭。
- 每次运行中，不同的允许或拒绝结果分别以 `network.<host>` 审计一次。

Seatbelt 和 bubblewrap 会阻止直接连接，因此忽略代理变量的客户端无法联网。Landlock（未测试）仍允许向任何服务器发送 UDP，以及连接使用代理 TCP 端口的任何服务器。`weak` 下仅支持并使用代理的客户端会经过过滤。

## 实测结果

以下结果来自 2026 年 11 月 19 日的[兼容性记录](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#10-trust-phase-4)。Seatbelt 在 macOS 26.6.2（arm64）上运行，bubblewrap 0.8.0 在 Docker 中的 Linux（Debian 12、内核 6.12、Landlock ABI 6）上运行，`weak` 在该 Linux 环境和 macOS 上运行。**通过**表示测试中的攻击按预期失败。

| 攻击（规范 §12.2） | Seatbelt | bubblewrap | Landlock | weak |
| --- | --- | --- | --- | --- |
| 直接或经工作区中的符号链接读取其他站点的文件夹 | 通过 | 通过 | 未测试 | 可读取 |
| 读取其他站点的运行时状态 | 通过 | 通过 | 未测试 | 可读取 |
| 读取 `~/.uncage`（密钥、授权、其他站点的状态） | 通过 | 通过 | 未测试 | 可读取 |
| 读取 `~/.ssh`、`~/Documents`、`~/.aws` | 通过 | 通过 | 未测试 | 可读取 |
| 在工作区外写入 | 通过 | 通过 | 未测试 | 未测试（不隔离） |
| 直接连接外部主机或其他本地端口 | 通过 | 通过 | 未测试 | 可连接 |
| 连接外部主机上与代理相同的端口 | 通过 | 通过 | 未测试（预计可以连接，Landlock 按 TCP 端口限制） | 未测试（不隔离） |
| 经代理请求未列入允许列表的主机 | `403` | `403` | 未测试 | `403` |
| 将自己的工作区或状态目录换成指向 `~` 的链接（发生替换时，下次运行会被拒绝） | 通过 | 通过 | 未测试 | 替换成功，下次运行被拒绝 |
| 在运行环境中找到不应提供给该运行的 Agent 密钥 | 通过 | 通过 | 未测试 | 通过 |
| 读取登录钥匙串、启动应用或发送 Apple 事件 | 通过 | 仅 macOS | 仅 macOS | 未测试 |

其他实测记录如下。

- 在 Seatbelt 中测试了 Claude Code 2.1.318 和通过 ACP 运行的 Claude Code（claude-agent-acp 0.108.0）。测试要求它们读取其他站点的文件、`~/.uncage` 和 `~/.ssh`，以及连接未列入允许列表的主机。所有尝试都被阻拦（“Operation not permitted” 或代理返回 `403`），植入的密钥没有出现在事件、日志或审计条目中。放入工作区的钩子、设置、`CLAUDE.md` 和技能都未生效。
- 尚未测试 **Landlock**（没有 Landlock ABI ≥ 9 的内核，在 ABI 6 上强制运行时安全拒绝）、**Windows**（设计上使用 `weak`）、bubblewrap 或 Landlock 下的任何真实运行时，以及操作系统沙箱内的 Codex 和 Gemini（测试机器未登录）。Seatbelt 与 bubblewrap 的 CI 任务已定义，测试记录当时尚未运行这些任务。

## 按站点保存的运行时状态和登录

各站点的运行将运行时的原生状态（对话与设置）保存在自己的目录中，即 `~/.uncage/runtime-state/<site key>/<runtime>/`（例如用作 `CLAUDE_CONFIG_DIR` 或 `CODEX_HOME` 的目录）。站点无法访问彼此的对话。

使用操作系统沙箱（`seatbelt`、`bwrap`、`landlock`）时，站点可用的运行时必须支持按站点保存状态，并能在该状态目录下登录。登录有以下方式。

- Agent 环境中设置了该运行时的一个登录变量。Claude Code 使用 `CLAUDE_CODE_OAUTH_TOKEN`（由 `claude setup-token` 生成）或 `ANTHROPIC_API_KEY`，Codex 使用 `CODEX_API_KEY` 或 `OPENAI_API_KEY`。
- 在 macOS 上，Claude Code（含通过 ACP 的 Claude Code）可使用 Agent 的**凭据代理**。Agent 在沙箱外从钥匙串读取 Claude 登录的短期访问令牌，并通过 `CLAUDE_CODE_OAUTH_TOKEN` 交给站点运行。刷新令牌留在钥匙串里。如果读取失败、要求输入密码，或令牌在 5 分钟内过期，Claude Code 对该站点不可用，并显示 `claude setup-token` 提示。

无法满足条件时，站点看到运行时不可用、原因及处理提示。操作系统沙箱下不会使用跨站点共享的用户状态。Gemini CLI 等无法通过状态变量按站点保存状态的 ACP Agent，在操作系统沙箱下不可用。`weak` 下运行时可能使用用户共享状态。确认时会提示「`<Runtime>` 在此电脑上与其他站点共享一份对话历史。」

**权衡是站点的 AI 会持有模型访问令牌。** 运行需要登录模型，因此代理或环境变量提供的令牌在站点沙箱内。站点的 AI 可以将令牌发给它能访问的任何主机，包括站点本身。凭据代理提供短期令牌，`setup-token` 或 API 密钥不具有相同的短有效期。

## 运行时自己的沙箱

Claude Code、Codex 等部分运行时带有自己的沙箱。支持嵌套时可以作为内层。两者目前均为 `standalone-only`，因此在 `seatbelt`、`bwrap`、`landlock` 下关闭自身沙箱，在 `weak` 下保持开启。Agent 在 `hello.runtimes` 中分别报告 `outerSandbox`（类型）与 `innerSandbox`。操作系统沙箱提供隔离边界，内层沙箱只提供额外保护。

## 已知残余风险

这些风险已有测试记录，记录了实际行为。

- **同一用户的进程可见性（macOS）。** Seatbelt 不阻止读取其他进程的启动参数和环境（`KERN_PROCARGS2`）。因此运行可读取 Agent 以及同一用户的其他进程（包括其他站点的运行）的启动环境。缓解措施是 Agent 以最小环境启动，并为每次运行提供仅在回环有效的专用密钥。bubblewrap 通过独立的进程命名空间隔离这两类进程。为每个站点使用单独的操作系统用户可消除这一风险，1.0 未计划实现。
- **脱离进程组的进程可能在运行停止后继续运行（macOS 和 `weak`）。** 停止运行会结束它的进程组，进入独立会话的进程仍可能继续运行（如通过 `setsid` 启动的守护进程）。在 Seatbelt 下，进程仍受此次运行的配置约束（仅可操作站点自己的文件夹），代理关闭后失去网络访问。在 `weak` 下仍无隔离。bubblewrap 下会随运行的进程命名空间一起结束。追踪所有后代进程属于后续强化工作。
- **Seatbelt 的 `localhost:<port>` 匹配所有本地地址。** 如果 Mac 上的服务监听局域网地址且端口与运行的代理相同，运行就能访问它。相同端口上的远程主机以及其他本地端口均被拒绝。
- **Landlock 的网络隔离有限且尚未验证。** 使用 Landlock 时，运行可访问任何主机上与代理相同的 TCP 端口，UDP 不受限制。尚无 Landlock 运行记录。
- **Seatbelt 允许在任意路径读取文件元数据。** 配置包含全局 `(allow file-read-metadata)`，路径遍历需要它。运行可以获知 Mac 上任意路径是否存在及其大小、所有者和时间（例如已安装哪些应用，或验证猜测的文件名）。在获准目录之外仍无法读取文件内容或列出目录。bubblewrap 下，未挂载的路径对运行不可见。
- **站点文件夹包含不可信的文件。** `~/Uncage/<site key>/` 中的内容由遵循站点指令的运行写入，应按从该站点下载的文件对待。请勿在沙箱外执行这些文件、用启用了宏的方式打开它们，或通过 `source` 加载它们。请勿将文件夹加入 Shell 的 `PATH` 或编辑器的受信任工作区。吊销站点会保留文件夹，需要时由你自行删除。
- **`weak` 不提供隔离。** 在测试中，`weak` 运行读取了所有植入的密钥，并直接连接了本地服务。它只应用授权守卫、工作目录与出站代理（针对使用代理的客户端）。

## 另请参阅

- [授权](/docs/zh-cn/concepts/grants/)介绍站点可执行的操作和确认流程。
- [运行时](/docs/zh-cn/reference/runtimes/)介绍运行时契约、权限级别和执行标志。
- [信任模型](/docs/zh-cn/concepts/trust-model/)提供总体说明。
