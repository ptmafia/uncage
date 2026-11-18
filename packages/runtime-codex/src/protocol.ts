/**
 * The Codex app-server wire protocol: the subset Uncage uses, generated from codex-cli 0.170.0
 * (`npx -y @openai/codex@0.170.0 app-server generate-ts --out <dir>`, see ./schema/README.md).
 *
 * Transport: JSONL over the child's stdio. JSON-RPC 2.0 shapes without the `"jsonrpc": "2.0"`
 * field. Requests `{id, method, params}`, responses `{id, result}` / `{id, error}`, notifications
 * `{method, params}`.
 *
 * Each type names its source file under `<dir>`. Declarations are copied as generated (doc
 * comments dropped); fields Uncage never reads or writes are typed `Unused` (an opaque JSON value)
 * instead of pulling in their whole type graph.
 */

/** serde_json/JsonValue.ts */
export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]?: JsonValue } | null;
/** A field Uncage does not interpret. */
type Unused = JsonValue;

// ---- Method names -------------------------------------------------------------------------------

/** ClientRequest.ts / ClientNotification.ts: the client → server methods Uncage sends. */
export const CLIENT = {
  initialize: 'initialize',
  initialized: 'initialized',
  threadStart: 'thread/start',
  threadResume: 'thread/resume',
  turnStart: 'turn/start',
  turnInterrupt: 'turn/interrupt',
  modelList: 'model/list',
} as const;

/** ServerNotification.ts: the notifications Uncage maps. */
export const NOTIFY = {
  itemStarted: 'item/started',
  itemCompleted: 'item/completed',
  agentMessageDelta: 'item/agentMessage/delta',
  commandOutputDelta: 'item/commandExecution/outputDelta',
  tokenUsageUpdated: 'thread/tokenUsage/updated',
  turnCompleted: 'turn/completed',
  error: 'error',
} as const;

/** ServerRequest.ts: every server → client request of 0.170.0. */
export const SERVER_REQUEST = {
  commandApproval: 'item/commandExecution/requestApproval',
  fileChangeApproval: 'item/fileChange/requestApproval',
  permissionsApproval: 'item/permissions/requestApproval',
  requestUserInput: 'item/tool/requestUserInput',
  mcpElicitation: 'mcpServer/elicitation/request',
  dynamicToolCall: 'item/tool/call',
  chatgptAuthTokensRefresh: 'account/chatgptAuthTokens/refresh',
  attestationGenerate: 'attestation/generate',
  legacyApplyPatchApproval: 'applyPatchApproval',
  legacyExecCommandApproval: 'execCommandApproval',
} as const;

// ---- Handshake ----------------------------------------------------------------------------------

/** ClientInfo.ts */
export type ClientInfo = { name: string; title: string | null; version: string };
/** InitializeParams.ts (`capabilities`: InitializeCapabilities, not used) */
export type InitializeParams = { clientInfo: ClientInfo; capabilities: Unused | null };

// ---- Permissions --------------------------------------------------------------------------------

/** v2/AskForApproval.ts */
export type AskForApproval =
  | 'untrusted'
  | 'on-request'
  | { granular: { sandbox_approval: boolean; rules: boolean; skill_approval: boolean; request_permissions: boolean; mcp_elicitations: boolean } }
  | 'never';
/** v2/SandboxMode.ts */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
/** v2/NetworkAccess.ts */
export type NetworkAccess = 'restricted' | 'enabled';
/** v2/SandboxPolicy.ts */
export type SandboxPolicy =
  | { type: 'dangerFullAccess' }
  | { type: 'readOnly'; networkAccess: boolean }
  | { type: 'externalSandbox'; networkAccess: NetworkAccess }
  | { type: 'workspaceWrite'; writableRoots: Array<string>; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean };

/** v2/ApprovalsReviewer.ts */
export type ApprovalsReviewer = 'user' | 'auto_review' | 'guardian_subagent';

// ---- Threads and turns --------------------------------------------------------------------------

/** v2/ThreadStartParams.ts (the fields Uncage sets; all are optional) */
export type ThreadStartParams = {
  cwd?: string | null;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  sandbox?: SandboxMode | null;
  config?: { [key in string]?: JsonValue } | null;
};
/** v2/ThreadResumeParams.ts (the fields Uncage sets) */
export type ThreadResumeParams = {
  threadId: string;
  cwd?: string | null;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  sandbox?: SandboxMode | null;
  config?: { [key in string]?: JsonValue } | null;
};
/** v2/ThreadStartResponse.ts / v2/ThreadResumeResponse.ts (`thread`: v2/Thread.ts, only its id is read) */
export type ThreadStartResponse = { thread: { id: string } };

/** v2/TextElement.ts */
export type TextElement = { byteRange: Unused; placeholder: string | null };
/** v2/UserInput.ts (the two variants Uncage sends; `detail`: ImageDetail.ts) */
export type UserInput =
  | { type: 'text'; text: string; text_elements: Array<TextElement> }
  | { type: 'localImage'; detail?: 'auto' | 'low' | 'high' | 'original'; path: string };

/** ReasoningEffort.ts */
export type ReasoningEffort = string;

/** v2/TurnStartParams.ts (the fields Uncage sets) */
export type TurnStartParams = {
  threadId: string;
  input: Array<UserInput>;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  sandboxPolicy?: SandboxPolicy | null;
  model?: string | null;
  effort?: ReasoningEffort | null;
};
/** v2/TurnInterruptParams.ts */
export type TurnInterruptParams = { threadId: string; turnId: string };

/** v2/TurnStatus.ts */
export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress';
/** v2/CodexErrorInfo.ts (the variants Uncage tells apart; the rest stay opaque) */
export type CodexErrorInfo =
  | 'unauthorized'
  | { httpConnectionFailed: { httpStatusCode: number | null } }
  | { responseStreamConnectionFailed: { httpStatusCode: number | null } }
  | { responseStreamDisconnected: { httpStatusCode: number | null } }
  | { responseTooManyFailedAttempts: { httpStatusCode: number | null } }
  | string
  | { [key: string]: unknown };
/** v2/TurnError.ts */
export type TurnError = { message: string; codexErrorInfo: CodexErrorInfo | null; additionalDetails: string | null; misalignment: Unused | null };
/** v2/Turn.ts (the fields Uncage reads) */
export type Turn = { id: string; status: TurnStatus; error: TurnError | null };
/** v2/TurnStartResponse.ts */
export type TurnStartResponse = { turn: Turn };

// ---- Items --------------------------------------------------------------------------------------

/** v2/CommandExecutionStatus.ts */
export type CommandExecutionStatus = 'inProgress' | 'completed' | 'failed' | 'declined';
/** v2/PatchApplyStatus.ts */
export type PatchApplyStatus = 'inProgress' | 'completed' | 'failed' | 'declined';
/** v2/McpToolCallStatus.ts */
export type McpToolCallStatus = 'inProgress' | 'completed' | 'failed';
/** v2/FileUpdateChange.ts (`kind`: v2/PatchChangeKind.ts) */
export type FileUpdateChange = { path: string; kind: { type: 'add' } | { type: 'delete' } | { type: 'update'; move_path: string | null }; diff: string };
/** v2/McpToolCallResult.ts */
export type McpToolCallResult = { content: Array<JsonValue>; structuredContent: JsonValue | null; _meta: JsonValue | null };
/** v2/McpToolCallError.ts */
export type McpToolCallError = { message: string };

/**
 * v2/ThreadItem.ts: the item types Uncage maps (fields it reads). Every other item type (reasoning,
 * plan, userMessage, webSearch, dynamicToolCall, …) arrives as `OtherItem` and is not mapped.
 */
export type ThreadItem =
  | { type: 'agentMessage'; id: string; text: string }
  | {
      type: 'commandExecution';
      id: string;
      command: string;
      cwd: string;
      status: CommandExecutionStatus;
      aggregatedOutput: string | null;
      exitCode: number | null;
      durationMs: number | null;
    }
  | { type: 'fileChange'; id: string; changes: Array<FileUpdateChange>; status: PatchApplyStatus }
  | {
      type: 'mcpToolCall';
      id: string;
      server: string;
      tool: string;
      status: McpToolCallStatus;
      arguments: JsonValue;
      result: McpToolCallResult | null;
      error: McpToolCallError | null;
      durationMs: number | null;
    };
/** Any item of a type `ThreadItem` does not list. */
export type OtherItem = { type: string; id: string };

/** v2/ItemStartedNotification.ts */
export type ItemStartedNotification = { item: ThreadItem | OtherItem; threadId: string; turnId: string; startedAtMs: number };
/** v2/ItemCompletedNotification.ts */
export type ItemCompletedNotification = { item: ThreadItem | OtherItem; threadId: string; turnId: string; contentTokenCount?: number | null; completedAtMs: number };
/** v2/AgentMessageDeltaNotification.ts */
export type AgentMessageDeltaNotification = { threadId: string; turnId: string; itemId: string; delta: string };
/** v2/CommandExecutionOutputDeltaNotification.ts */
export type CommandExecutionOutputDeltaNotification = { threadId: string; turnId: string; itemId: string; delta: string };
/** v2/ErrorNotification.ts: a turn error; `willRetry` true while Codex retries the request itself. */
export type ErrorNotification = { error: TurnError; willRetry: boolean; threadId: string; turnId: string };
/** v2/TurnCompletedNotification.ts */
export type TurnCompletedNotification = { threadId: string; turn: Turn };
/** v2/TokenUsageBreakdown.ts */
export type TokenUsageBreakdown = {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
};
/** v2/ThreadTokenUsage.ts */
export type ThreadTokenUsage = { total: TokenUsageBreakdown; last: TokenUsageBreakdown; modelContextWindow: number | null };
/** v2/ThreadTokenUsageUpdatedNotification.ts */
export type ThreadTokenUsageUpdatedNotification = { threadId: string; turnId: string; tokenUsage: ThreadTokenUsage };

// ---- Server → client requests -------------------------------------------------------------------

/** v2/NetworkApprovalContext.ts (`protocol`: v2/NetworkApprovalProtocol.ts) */
export type NetworkApprovalContext = { host: string; protocol: Unused };
/** v2/CommandExecutionRequestApprovalParams.ts (the fields Uncage reads) */
export type CommandExecutionRequestApprovalParams = {
  /** v2/CommandExecutionApprovalKind.ts */
  kind?: 'command' | 'humanCommand' | 'writeStdin';
  approvalId?: string | null;
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
  networkApprovalContext?: NetworkApprovalContext | null;
  command?: string | null;
  cwd?: string | null;
};
/** v2/CommandExecutionApprovalDecision.ts (the variants Uncage sends) */
export type CommandExecutionApprovalDecision = 'accept' | 'decline' | 'cancel';
/** v2/CommandExecutionRequestApprovalResponse.ts */
export type CommandExecutionRequestApprovalResponse = { decision: CommandExecutionApprovalDecision };

/** v2/FileChangeRequestApprovalParams.ts */
export type FileChangeRequestApprovalParams = { threadId: string; turnId: string; itemId: string; startedAtMs: number; reason?: string | null; grantRoot?: string | null };
/** v2/FileChangeApprovalDecision.ts (the variants Uncage sends) */
export type FileChangeApprovalDecision = 'accept' | 'decline' | 'cancel';
/** v2/FileChangeRequestApprovalResponse.ts */
export type FileChangeRequestApprovalResponse = { decision: FileChangeApprovalDecision };

/** v2/AdditionalFileSystemPermissions.ts (`entries`: FileSystemSandboxEntry, opaque) */
export type AdditionalFileSystemPermissions = { read: Array<string> | null; write: Array<string> | null; globScanMaxDepth?: number; entries?: Array<Unused> };
/** v2/AdditionalNetworkPermissions.ts */
export type AdditionalNetworkPermissions = { enabled: boolean | null };
/** v2/RequestPermissionProfile.ts */
export type RequestPermissionProfile = { network: AdditionalNetworkPermissions | null; fileSystem: AdditionalFileSystemPermissions | null };
/** v2/GrantedPermissionProfile.ts */
export type GrantedPermissionProfile = { network?: AdditionalNetworkPermissions; fileSystem?: AdditionalFileSystemPermissions };
/** v2/PermissionsRequestApprovalParams.ts */
export type PermissionsRequestApprovalParams = {
  threadId: string;
  turnId: string;
  itemId: string;
  environmentId: string | null;
  startedAtMs: number;
  cwd: string;
  reason: string | null;
  permissions: RequestPermissionProfile;
};
/** v2/PermissionsRequestApprovalResponse.ts (`scope`: v2/PermissionGrantScope.ts) */
export type PermissionsRequestApprovalResponse = { permissions: GrantedPermissionProfile; scope: 'turn' | 'session'; strictAutoReview?: boolean };

/** v2/McpServerElicitationRequestParams.ts (the fields Uncage reads; the mode variants stay opaque) */
export type McpServerElicitationRequestParams = { threadId: string; turnId: string | null; serverName: string; mode: string; _meta: JsonValue | null; message: string };
/** v2/McpServerElicitationRequestResponse.ts (`action`: v2/McpServerElicitationAction.ts) */
export type McpServerElicitationRequestResponse = { action: 'accept' | 'decline' | 'cancel'; content: JsonValue | null; _meta: JsonValue | null };

/** ReviewDecision.ts (the variant Uncage sends to the legacy approvals) */
export type ReviewDecision = { denied: { rejection: string } };
/** ExecCommandApprovalResponse.ts / ApplyPatchApprovalResponse.ts */
export type LegacyApprovalResponse = { decision: ReviewDecision };

// ---- Models -------------------------------------------------------------------------------------

/** v2/ModelListParams.ts */
export type ModelListParams = { modelProvider?: string | null; cursor?: string | null; limit?: number | null; includeHidden?: boolean | null };
/** v2/Model.ts (the fields Uncage reads) */
export type Model = { id: string; model: string; displayName: string; description: string; hidden: boolean; isDefault: boolean };
/** v2/ModelListResponse.ts */
export type ModelListResponse = { data: Array<Model>; nextCursor: string | null };
