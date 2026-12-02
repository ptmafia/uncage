---
title: ランタイム（1.0）
description: "Uncage エージェントとコーディングエージェント（Claude Code、Codex、任意の ACP エージェント）の間の 1.0 の仕様です。イベントの対応、機能と強制フラグ、権限レベル、サイト別の状態、シェルの制限、実機での検証状況を扱います。"
---

> このページは Uncage **1.0**（`1.0.0-next`）を対象としています。0.x のランタイムアダプターには別の仕様が適用されます。型は `@uncage/protocol` の `runtime.ts` と[生成された API リファレンス](/docs/api/protocol/)を参照してください。

**ランタイム**は、ユーザーのコンピューターにインストールされたコーディングエージェントです。Uncage エージェントが共通のインターフェースで操作するため、Hub、ウェブサイト、許可を扱う処理がランタイム固有の API を呼び出す必要はありません。3 つのパッケージがこの仕様を実装しています。

| パッケージ | ランタイム ID | バックエンド |
| --- | --- | --- |
| `@uncage/runtime-claude` | `claude` | Claude Agent SDK 経由の Claude Code |
| `@uncage/runtime-codex` | `codex` | stdio JSON-RPC 経由の `codex app-server` |
| `@uncage/runtime-acp` | `acp-<name>` | stdio 経由で任意の Agent Client Protocol（v1）エージェントを使用。プリセットは `claude`、`gemini`、`opencode` |

エージェントはこれらに直接依存せず、必要に応じて `importRuntime(id, specifier, { options })` で読み込みます。呼び出し側がモジュール指定子（`import.meta.resolve('@uncage/runtime-claude')` やファイル URL）を解決します。読み込み、動作確認、機能情報の取得に失敗したランタイムは、理由付きで利用不可になります。他のランタイムは引き続き動作します。詳しい動作は各パッケージの README にあります。

## インターフェース

```ts nocheck
interface Runtime {
  readonly meta: RuntimeMeta;
  probe(): Promise<RuntimeProbe>;
  capabilities(): Promise<RuntimeCapabilities>;
  run(input: RunInput, ctx: RunContext): AsyncIterable<RuntimeEvent>;
}
```

- **`meta`** は `id`、`displayName` と実行環境が必要とする情報です。`stateEnv` はネイティブ状態の保存先を変更する環境変数（例：`CLAUDE_CONFIG_DIR`、`CODEX_HOME`）、`credentialEnv` は隔離状態ディレクトリで使えるログイン情報を渡す環境変数、`requiredEnv` は引き継ぐプロバイダーの変数、`modelHosts` はプロキシが許可するモデル API のホストです。
- **`probe()`** は `{ available, version?, login: 'ok' | 'missing' | 'unknown', reason?, hint? }` を返します。ランタイムが存在しない、またはサインインしていない場合は、例外を投げずにその状態と対応方法を返します。
- **`run(input, ctx)`** は実行 1 回分を処理します。`input` にはプロンプト、添付ファイル、サイトツール（`siteTools.tools` と、MCP を使う場合は `siteTools.mcp`）、サイトのスキル、権限レベル、`settings`（`model`、`effort`）、再開用の `nativeRef`、後述の `exec` が入ります。`ctx` はキャンセル用の `signal`、`requestApproval(req)`、`callSiteTool(name, input)` を提供します。両方の呼び出しはエージェントのホストで許可を確認し、監査ログに記録されます（I4）。`signal` が発火した後の呼び出しは拒否され、アダプターは許可が下りなかったものとして処理します。

エージェントは実行ごとに `RunExec` を準備します。

| フィールド | 意味 |
| --- | --- |
| `workspace` | バックエンドのカレントディレクトリ |
| `scratchDir` | アダプターのファイル（スキル、プラグイン、MCP 設定）を置く実行ごとの一時ディレクトリ。ワークスペースの外にあります。 |
| `stateDir` | `meta.stateEnv` で指定するネイティブ状態ディレクトリ。ユーザー自身の状態を使う場合は `null`。 |
| `env` | 子プロセスの環境。バックエンドにはここの変数とアダプターが宣言した変数のみ渡し、エージェントの `process.env` は引き継ぎません。 |
| `shell` | `none` または `workspace` |
| `network`、`proxy` | サイトのネットワーク許可リストと、実行の外向き通信のプロキシ |
| `innerSandbox` | ランタイム自身のサンドボックスが有効か |
| `wrap` | 設定した場合、毎回 OS サンドボックス内でバックエンドを起動する |

各アダプターは**実行 1 回につき 1 つのバックエンドプロセス**を起動し、実行とともに終了します。キャンセル時には割り込みを送り、3 秒後も動作中なら強制終了し、バックエンドの終了を待って実行を終了します。終了イベントの 10 秒後も動作中のバックエンドは強制終了します。macOS と Linux ではバックエンドを専用のプロセスグループで起動します。バックエンドの終了後には、バックグラウンドのシェルコマンドや開発サーバーといった残存プロセスに SIGTERM を送り、その 3 秒後に SIGKILL を送ります。Windows の強制終了には `taskkill /T /F` を使用します。プロセスツリー全体を終了できるのはバックエンドが動作中の場合に限られ、自分で終了したバックエンドが残したプロセスには届きません。エージェントのホストはランタイムの終了を最大 5 秒待って実行の一時ディレクトリを削除します。`Agent.stop()` はその後に完了します。

## イベント

アダプターは次の固定されたイベントだけを生成します。対応するフィールドがないネイティブデータはイベントの `extensions` に入ります（JSON、最大 16 KiB）。超過データは破棄し、`system.warning` を 1 件出します。ホストはランタイムのイベントを Hub のイベントに変換します。

| ランタイムイベント | Hub のイベント |
| --- | --- |
| `message.started { messageId }` | `role: 'assistant'` を付けた `message.started` |
| `message.delta { messageId, text }` | メッセージごとの `chunkIndex` を付けた `message.delta` |
| `message.completed { messageId, text }` | `message.completed` |
| `tool.started { toolId, name, kind, title?, input? }` | `tool.started` |
| `tool.updated { toolId, output? }` | `tool.updated` |
| `tool.completed { toolId, output?, durationMs? }` | `tool.completed` |
| `tool.failed { toolId, error, declined? }` | `tool.failed` |
| `warning { code, message }` | `system.warning` |
| `session.ref { ref }` | セッションのネイティブ参照としてエージェントの `state.json` に保存し、報告しない |
| `run.ended { outcome: 'completed' }` | `durationMs` を付けた `run.completed` |
| `run.ended { outcome: 'failed', error }` | `run.failed` |

`run.ended` は最後に 1 回だけ発生します。`kind` は `read`、`edit`、`shell`、`network`、`site`、`mcp`、`other` のいずれかです。未知の値は `other` として扱います。未知または無効なイベントは破棄します。ランタイムが `run.ended` を出さずに終了した場合や例外を投げた場合は `runtime_error` になります。キャンセルした実行はランタイムの応答にかかわらず `run.cancelled` です。

アダプターが使用するエラーコードは次のとおりです。

- `runtime_unavailable` はランタイムが見つからない場合です。
- `auth_required` は未サインインの場合です。応答を待ち続けず、30 秒以内に返します。
- `native_session_lost` は、再開対象のセッションが見つからないとバックエンドが応答した場合です。エージェントはネイティブ参照を削除し、次の実行を新規に開始します。タイムアウトやその他の理由で再開できない場合は `runtime_error` になり、参照を保持します。
- `runtime_disconnected` は、実行の途中でバックエンドが終了した場合です。
- `invalid_request` は、添付ファイル、サイトツール、スキルを受け付けられない場合です。
- `policy_denied` は、ACP エージェントが選択したレベルより緩いモードで動作しようとした場合です。
- `runtime_error` はランタイムエラーです。

## 機能

| フィールド | 値 |
| --- | --- |
| `siteTools` | `in-process`（Claude）、`mcp-http`（Codex、ACP。エージェントが実行ごとに起動する MCP サーバー）、`none` |
| `approvals`、`resume`、`cancel` | 真偽値 |
| `skills` | `native`（Claude。一時ディレクトリのプラグイン）、`prompt`（Codex、ACP。前置きのプロンプトと一時ディレクトリのファイル）、`none` |
| `attachments` | `{ images, files, maxBytes }` |
| `models`、`modelsAuthoritative`、`efforts` | `settings.model` と `settings.effort` が受け付ける値 |
| `permissions` | レベルごとの `{ native, exact }`（後述） |
| `enforcement` | `{ shellNone, innerSandbox, settingsInjectionSafe, proxyEnv }`（後述） |
| `unsupported` | 1.0 の必須機能（`siteTools`、`approvals`、`resume`、`cancel`）のうち無効なものすべてについて理由を記載。理由がなければスキーマ検証に失敗します。 |

### 強制フラグ

| フラグ | 意味 | `claude` | `codex` | ACP |
| --- | --- | --- | --- | --- |
| `shellNone` | シェルが `none` のサイトで、ランタイムがすべてのシェルコマンドを拒否できる | `true` | `false` | `false` |
| `innerSandbox` | 自身のサンドボックスは `nests`（OS サンドボックスの内側で動作可能）、`standalone-only`（単独の場合のみ）、`none` のいずれか | `standalone-only` | `standalone-only` | `none` |
| `settingsInjectionSafe` | ワークスペースにある設定（`.claude/settings.json` のフック、`CLAUDE.md`、`.codex/config.toml` など）を読み込まない | `true` | `false` | `false` |
| `proxyEnv` | バックエンドの通信は `exec.env` のプロキシ変数に従う | `true` | `true` | `false` |

テストで確認できるまでは保守的に `false` と宣言します。`claude` プリセットで claude-agent-acp の実機テストを行ったところ、仕込んだフックは発動しませんでした。Codex と ACP は引き続き `settingsInjectionSafe: false` です。

## 権限レベル

サイトはユーザーが許可した範囲で、実行ごとに 1 つのレベルを選びます。

- **`read`** は閲覧のみ許可します。アダプターは編集やコマンドの実行を拒否するか、承認を求めます。
- **`write`** ではワークスペースを編集できます。承認が必要な操作はランタイムによって異なります。下の表を参照してください。
- **`grant`** は `write` と同じ範囲で、許可のチェックに通った承認リクエストはホストが直接 `allow` と応答します（監査ログでは `approval.auto`）。サイトへの確認は不要です。

各アダプターはレベルをネイティブモードに対応付け、`capabilities().permissions[tier] = { native, exact }` として報告します。`exact: false` は、より厳しいネイティブモードに対応付けたか、バックエンド自身のルールで承認なしに操作できることを示します。権限の境界は [OS サンドボックス](/docs/ja/reference/sandbox/)が担います。`bypassPermissions`、`danger-full-access`、`dangerFullAccess` は送信しません。

### Claude Code（`claude`）

| レベル | `native` | ツール | 承認を求める操作 | `exact` |
| --- | --- | --- | --- | --- |
| `read` | `default` | `Read`、`Glob`、`Grep`、`WebFetch`、`WebSearch`、`TodoWrite`、`Skill` | ウェブツール | はい |
| `write` | `acceptEdits` | さらに `Write`、`Edit`、`NotebookEdit`。シェルが `none` でなければ `Bash`（Windows では `PowerShell`）も追加。 | シェルとウェブツール | はい |
| `grant` | `acceptEdits` | `write` と同じ | `write` と同じ。ホストが応答。 | はい |

ツール全体に適用する `permissions.ask` ルールで承認を強制します。ワークスペースやユーザーの設定を読み込まず（`settingSources: []`）、ユーザーの claude.ai コネクターと Claude Code 同梱のスキルを無効にします。

### Codex（`codex`）

| レベル | `native`（`sandbox/approvalPolicy`） | 内側のサンドボックスが有効 | 内側のサンドボックスが無効 | `exact` |
| --- | --- | --- | --- | --- |
| `read` | `read-only/on-request` | `readOnly`、ネットワークなし | `externalSandbox` | いいえ |
| `write` | `workspace-write/on-request` | ワークスペースに `workspaceWrite`。サイトがホストを許可した場合のみネットワークを有効化。 | `externalSandbox` | いいえ |
| `grant` | `workspace-write/never` | `write` と同じ | `write` と同じ | いいえ |

Codex のどのレベルも `exact: false` です。`CODEX_HOME` を共有する場合（デフォルト、後述）、Codex はユーザーの設定を適用するため、ユーザーの MCP サーバーや実行ポリシーのルールで Uncage に確認せずに操作できます（`capabilities().extensions.permissionsNote` にも表示されます）。`on-request` では Codex のサンドボックス外に出るときのみ承認を求めます。`read` では、読み取り専用サンドボックス外でコマンドを実行する要求、ファイルを変更する要求、書き込み権限の要求を確認なしに拒否します。ネットワーク操作のみ承認を求めます。`grant`（`never`）では承認を求めないため、**Codex のサンドボックス内の操作は許可のチェックで個別に審査されません**。操作は Codex 自身のサンドボックス（OS サンドボックスがない場合のみ）、OS サンドボックス、プロキシで制限します。すべての承認はクライアントに送られ（`approvalsReviewer: 'user'`）、Codex のウェブ検索は無効です。

### ACP エージェント（`acp-*`）

| レベル | セッションモード（対応時） | Uncage が直接応答する操作 | `exact` |
| --- | --- | --- | --- |
| `read` | `plan`、なければ `default` | 編集、削除、移動、コマンド、プランモードからの移行を拒否 | `plan` と権限ルールを固定したプリセットの場合のみ |
| `write` | `acceptEdits`、なければ `default` | ワークスペース内の通常のパスで編集、削除、移動を許可 | `acceptEdits` と権限ルールを固定したプリセットの場合のみ |
| `grant` | `write` と同じ | `write` と同じ。その他はホストが許可。 | `write` と同じ |

その他の操作は承認を求めます。セッションの `_meta` でエージェントの権限ルールを固定するのは `claude` プリセットだけで、この場合だけ `exact` になれます。エージェントが指定レベルより緩いモードに留まるか移行した場合、実行は `policy_denied` になります。`read` では claude-agent-acp がプランモードから移行しようとすると拒否し、計画を応答として完了します（`warning` の `acp_plan_exit_declined`）。プランモードは Claude Code 自身の状態ディレクトリ `~/.claude/plans/` へ計画を書き込むことがあります。

## サイトごとの状態と隔離

実行のネイティブ状態には、**隔離**（`meta.stateEnv` でサイト専用ディレクトリ `<home>/.uncage/runtime-state/<siteKey>/<runtimeId>` を指定）と**共有**（ユーザー自身の状態を使い、セッションと設定を複数のサイトから参照可能）の 2 種類があります。各ランタイムのモードは `hello.runtimes` の `isolation`、各実行の実際のモードは `run.started` の監査エントリーで確認できます。

実行に適用されるモードは[サンドボックス](/docs/reference/sandbox/#per-site-runtime-state-and-logins)で決まります。

- **OS サンドボックスを使う場合**（`seatbelt`、`bwrap`、`landlock`）、すべての実行は隔離されます。サイトでランタイムを使うには、状態の保存先を変更でき、そこで利用できるログインが必要です。エージェントの環境に空でない `credentialEnv` 変数が 1 つあるか、認証情報ブローカーでログインできる必要があります。macOS では、サンドボックスの外でキーチェーンから Claude Code の短命なアクセストークンを読み取り、`CLAUDE_CODE_OAUTH_TOKEN` として渡します。リフレッシュトークンはキーチェーンに残ります。条件を満たさないランタイムはそのサイトでは利用不可になり、理由と対処方法（`claude setup-token` や設定する変数）を表示します。ユーザーの共有状態は使用しません。
- **`weak` の場合**（OS サンドボックスなし）、ランタイムが状態の保存先を変更でき、`credentialEnv` 変数が設定されていれば隔離されます。それ以外は共有になり、許可の確認時に、ランタイムがユーザーの他のサイトと会話履歴を共有すると表示します。

| ランタイム | `stateEnv` | `credentialEnv` | OS サンドボックスを使う場合 |
| --- | --- | --- | --- |
| `claude`、`acp-claude` | `CLAUDE_CONFIG_DIR` | `CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_API_KEY` | どちらかの変数で利用可能。macOS ではキーチェーンのブローカーでも利用可能。 |
| `codex` | `CODEX_HOME` | `CODEX_API_KEY`、`OPENAI_API_KEY` | API キーの変数が必要。 |
| `acp-gemini` | なし | `GEMINI_API_KEY`、`GOOGLE_API_KEY` | サイトごとの状態を保持できないため利用不可。 |
| その他の ACP エージェント | なし | なし | 利用不可。 |

共有状態を使えるのは `weak` の場合のみです。共有の `CODEX_HOME` はユーザー自身の Codex 設定と MCP サーバーを読み込みます。`uncage_site` というユーザーのサーバーがあれば、サイトのサーバーと衝突します。ランタイムはユーザー自身の認証ファイルと状態ディレクトリ（`credentialPaths`、`sharedStatePaths`）を使用します。隔離実行は環境変数でログインし、ユーザーのログインファイルを読み取りません。

子プロセスの環境は、許可リストにある OS、ロケール、プロキシ、CA の変数、ランタイムの `requiredEnv` と `credentialEnv`、およびアダプターが宣言した追加変数に限られます。

## シェルが `none` の場合

シェルが `none` のサイトで使えるのは、その制限を強制できるランタイム（`enforcement.shellNone`）だけです。他のランタイムは利用不可と表示し、セッションの作成や実行を `runtime_unavailable` で拒否します。現在これに対応するのは Claude Code で、実行からシェルツールを除外して、確認なしに拒否します。

## サイトツール

Claude Code はサイトツールをプロセス内で提供します。Codex と ACP エージェント向けには、Uncage エージェントが実行ごとにループバックの MCP サーバーを 1 つ起動します（Streamable HTTP、`http://127.0.0.1:<port>/mcp`、実行ごとの Bearer トークン）。アダプターはバックエンドに `uncage_site` として登録します。HTTP MCP に対応しない ACP エージェントには stdio ブリッジを使います。プロセス内と MCP 経由のどちらの呼び出しもホストの `callSiteTool` を通り、許可のチェック、`requiresConfirmation` の承認、監査を行います。実行が終了またはキャンセルされると、保留中の呼び出しは `run_ended` を返し、サーバーは終了します。

## 外側と内側のサンドボックス

エージェントのデフォルトの `RunEnvironment` は `sandboxedRunEnvironment` です。許可のチェックには `createGrantGuard` を使います。実行ごとに `prepare` がサイトに承認済みの許可から OS サンドボックスを組み立て、次のフィールドを持つ `PreparedExec` を返します。

- `wrap` は起動のたびに適用する**外側のサンドボックス**のラッパーです。macOS では実行ごとの Seatbelt プロファイルを渡す `sandbox-exec`、Linux では bubblewrap または `landrun` を使います。`weak` では `null` です。
- `outerSandbox` は実際に OS サンドボックスで実行を制限しているかを示します。
- `network` と `proxy` は実行の許可リスト（サイトのオリジン、`network.allow`、ランタイムの `modelHosts`）と実行専用の外向き通信のプロキシです。ホストは `HTTPS_PROXY` と `HTTP_PROXY` を子プロセスの環境に設定し、`NO_PROXY` でループバックに接続できるようにします。
- `shell` は許可の `shell` です（許可がなければ `none`）。

ランタイム自身のサンドボックスを**内側のサンドボックス**と呼びます。`RunExec.innerSandbox` は `enforcement.innerSandbox: 'nests'` なら有効、`standalone-only` なら外側のサンドボックスがないときのみ有効、`none` なら無効です。Claude Code と Codex は `standalone-only` なので、Seatbelt、bubblewrap、Landlock の下では自身のサンドボックスを無効にし、OS サンドボックスが境界になります。`weak` では自身のサンドボックスを有効にします。`hello.runtimes` はランタイムごとに `outerSandbox`（種類または `none`）と `innerSandbox` を報告します。

許可のチェックでは `GrantAction` ごとに判断し、`runtimeAction` とサイトツールの呼び出しも対象です。`runtimeAction` はランタイムからの個々の承認リクエストの種類と `target`（`command`、`path`、`host`、`url`、`tool`）を含み、ターゲットは監査ログには記録しません。ランタイムが承認を求めずに行う操作は、OS サンドボックスとプロキシが制限します。[許可のチェック](/docs/concepts/grants/#what-the-guard-checks)と[サンドボックス](/docs/ja/reference/sandbox/)を参照してください。

## 実機での検証状況

[1.0 リリース候補の互換性表](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate)に、ネイティブ Codex アダプターの実機スモークテストを記載しています。ブラウザーからエージェントまでの Codex の経路と、Gemini CLI のモデル応答は引き続き検証が必要です。実機テストは `UNCAGE_LIVE=1` の場合のみ実行し、CI ではスクリプトでインターフェースを検証します。

Claude Code と ACP 経由の Claude Code は、macOS の Seatbelt 内で実機テストを実施し、テストした越境操作はすべてブロックされました。bubblewrap や Landlock 内での実ランタイム、OS サンドボックス内での Codex と Gemini は未検証です。[1.0 の信頼モデルの検証記録](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#10-trust-phase-4)を参照してください。
