/**
 * The subset of the Codex app-server protocol the fake speaks, generated from codex-cli 0.170.0:
 *
 *   npx -y @openai/codex@0.170.0 app-server generate-ts --out <dir>
 *
 * Each type names its source file under `<dir>`. Declarations are copied as generated; fields the
 * fake never reads or writes are typed through `Unused` (an opaque JSON value) instead of pulling
 * in their whole type graph. Kept independent of `@uncage/runtime-codex` on purpose: the fake must
 * catch drift in the adapter, not share it.
 */

/** serde_json/JsonValue.ts */
export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]?: JsonValue } | null;
/** A field the fake does not interpret. */
type Unused = JsonValue;

/** InitializeResponse.ts */
export type InitializeResponse = { userAgent: string; codexHome: string; platformFamily: string; platformOs: string };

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

/** v2/ThreadStartParams.ts (all fields) */
export type ThreadStartParams = {
  model?: string | null;
  modelProvider?: string | null;
  serviceTier?: string | null;
  cwd?: string | null;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  sandbox?: SandboxMode | null;
  config?: { [key in string]?: JsonValue } | null;
  serviceName?: string | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  personality?: Unused;
  ephemeral?: boolean | null;
  sessionStartSource?: 'startup' | 'clear' | null;
  threadSource?: string | null;
};

/** v2/ThreadResumeParams.ts (all fields) */
export type ThreadResumeParams = {
  threadId: string;
  model?: string | null;
  modelProvider?: string | null;
  serviceTier?: string | null;
  cwd?: string | null;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  sandbox?: SandboxMode | null;
  config?: { [key in string]?: JsonValue } | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  personality?: Unused;
  excludeTurns?: boolean;
};

/** v2/UserInput.ts */
export type UserInput =
  | { type: 'text'; text: string; text_elements: Array<Unused> }
  | ({ type: 'image'; detail?: Unused } & ({ url: string } | { fileId: string }))
  | { type: 'localImage'; detail?: Unused; path: string }
  | ({ type: 'audio' } & ({ url: string } | { fileId: string }))
  | { type: 'localAudio'; path: string }
  | { type: 'skill'; name: string; path: string }
  | { type: 'mention'; name: string; path: string };

/** v2/TurnStartParams.ts (the fields the fake reads; the rest pass through unread) */
export type TurnStartParams = {
  threadId: string;
  input: Array<UserInput>;
  cwd?: string | null;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  sandboxPolicy?: SandboxPolicy | null;
  model?: string | null;
  effort?: string | null;
  [unread: string]: unknown;
};
/** v2/TurnInterruptParams.ts */
export type TurnInterruptParams = { threadId: string; turnId: string };

/** v2/TurnStatus.ts */
export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress';
/** v2/CodexErrorInfo.ts (the variant the fake sends; others are objects or other strings) */
export type CodexErrorInfo = 'unauthorized' | 'badRequest' | 'sandboxError' | Unused;
/** v2/TurnError.ts */
export type TurnError = { message: string; codexErrorInfo: CodexErrorInfo | null; additionalDetails: string | null; misalignment: Unused | null };
/** v2/Turn.ts */
export type Turn = {
  id: string;
  rootTurnId: string | null;
  items: Array<ThreadItem>;
  itemsView: 'notLoaded' | 'summary' | 'full';
  status: TurnStatus;
  error: TurnError | null;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
};

/** v2/Thread.ts */
export type Thread = {
  id: string;
  sessionId: string;
  forkedFromId: string | null;
  parentThreadId: string | null;
  preview: string;
  ephemeral: boolean;
  section: Unused | null;
  sectionEnteredAt: number | null;
  projectId: string | null;
  historyMode: 'legacy' | 'paginated';
  modelProvider: string;
  model: string | null;
  reasoningEffort: string | null;
  createdAt: number;
  updatedAt: number;
  recencyAt: number | null;
  status: { type: 'notLoaded' } | { type: 'idle' } | { type: 'systemError' } | { type: 'active'; activeFlags: Array<Unused> };
  path: string | null;
  cwd: string;
  cliVersion: string;
  originator: string | null;
  source: Unused;
  threadSource: string | null;
  agentNickname: string | null;
  agentRole: string | null;
  gitInfo: Unused | null;
  name: string | null;
  turns: Array<Turn>;
};

/** v2/ThreadStartResponse.ts */
export type ThreadStartResponse = {
  thread: Thread;
  model: string;
  modelProvider: string;
  serviceTier: string | null;
  disabledPluginIds: Array<string>;
  cwd: string;
  instructionSources: Array<string>;
  approvalPolicy: AskForApproval;
  approvalsReviewer: ApprovalsReviewer;
  sandbox: SandboxPolicy;
  reasoningEffort: string | null;
};
/** v2/ThreadResumeResponse.ts */
export type ThreadResumeResponse = ThreadStartResponse & {
  collaborationMode: Unused | null;
  turnsBackwardsCursor: string | null;
  itemsBackwardsCursor: string | null;
};

/** v2/CommandExecutionStatus.ts */
export type CommandExecutionStatus = 'inProgress' | 'completed' | 'failed' | 'declined';
/** v2/PatchApplyStatus.ts */
export type PatchApplyStatus = 'inProgress' | 'completed' | 'failed' | 'declined';
/** v2/McpToolCallStatus.ts */
export type McpToolCallStatus = 'inProgress' | 'completed' | 'failed';
/** v2/FileUpdateChange.ts (+ v2/PatchChangeKind.ts) */
export type FileUpdateChange = { path: string; kind: { type: 'add' } | { type: 'delete' } | { type: 'update'; move_path: string | null }; diff: string };
/** v2/McpToolCallResult.ts */
export type McpToolCallResult = { content: Array<JsonValue>; structuredContent: JsonValue | null; _meta: JsonValue | null };

/** v2/ThreadItem.ts (the variants the fake emits) */
export type ThreadItem = { startedAtMs?: number | null; completedAtMs?: number | null } & (
  | {
      type: 'agentMessage';
      moderation: Unused | null;
      id: string;
      text: string;
      phase: Unused | null;
      memoryCitation: Unused | null;
      delivery: Unused | null;
      questions: Array<Unused> | null;
    }
  | { type: 'reasoning'; id: string; summary: Array<string>; content: Array<string> }
  | {
      type: 'commandExecution';
      id: string;
      pluginId: string | null;
      scriptPath: string | null;
      command: string;
      cwd: string;
      processId: string | null;
      source: 'agent' | 'userShell' | 'unifiedExecStartup' | 'unifiedExecInteraction';
      status: CommandExecutionStatus;
      commandActions: Array<Unused>;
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
      appContext: Unused | null;
      mcpAppUi: Unused | null;
      pluginId: string | null;
      readOnlyHint: boolean | null;
      result: McpToolCallResult | null;
      error: { message: string } | null;
      durationMs: number | null;
    }
);

/** v2/ItemStartedNotification.ts */
export type ItemStartedNotification = { item: ThreadItem; threadId: string; turnId: string; startedAtMs: number };
/** v2/ItemCompletedNotification.ts */
export type ItemCompletedNotification = { item: ThreadItem; threadId: string; turnId: string; contentTokenCount?: number | null; completedAtMs: number };
/** v2/AgentMessageDeltaNotification.ts */
export type AgentMessageDeltaNotification = { threadId: string; turnId: string; itemId: string; delta: string };
/** v2/CommandExecutionOutputDeltaNotification.ts */
export type CommandExecutionOutputDeltaNotification = { threadId: string; turnId: string; itemId: string; delta: string };
/** v2/TurnStartedNotification.ts, v2/TurnCompletedNotification.ts */
export type TurnNotification = { threadId: string; turn: Turn };
/** v2/ThreadStartedNotification.ts */
export type ThreadStartedNotification = { thread: Thread };

/** v2/CommandExecutionRequestApprovalParams.ts */
export type CommandExecutionRequestApprovalParams = {
  kind: 'command' | 'humanCommand' | 'writeStdin';
  threadId: string;
  turnId: string;
  itemId: string;
  startedAtMs: number;
  approvalId?: string | null;
  environmentId: string | null;
  reason?: string | null;
  networkApprovalContext?: Unused | null;
  command?: string | null;
  cwd?: string | null;
  commandActions?: Array<Unused> | null;
  proposedExecpolicyAmendment?: Unused | null;
  proposedNetworkPolicyAmendments?: Array<Unused> | null;
};
/** v2/CommandExecutionApprovalDecision.ts (object variants opaque) */
export type CommandExecutionApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel' | { [variant: string]: Unused };
/** v2/CommandExecutionRequestApprovalResponse.ts */
export type CommandExecutionRequestApprovalResponse = { decision: CommandExecutionApprovalDecision };
/** v2/FileChangeRequestApprovalParams.ts */
export type FileChangeRequestApprovalParams = { threadId: string; turnId: string; itemId: string; startedAtMs: number; reason?: string | null; grantRoot?: string | null };
/** v2/FileChangeRequestApprovalResponse.ts (+ v2/FileChangeApprovalDecision.ts) */
export type FileChangeRequestApprovalResponse = { decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel' };

/** v2/Account.ts (variants without nested types) */
export type Account =
  | { type: 'apiKey' }
  | { type: 'chatgpt'; email: string | null; planType: string; workspaceName: string | null }
  | { type: 'amazonBedrock'; usesCodexManagedCredentials: boolean }
  | { type: 'gcp' };
/** v2/GetAccountResponse.ts */
export type GetAccountResponse = { account: Account | null; userId: string | null; requiresOpenaiAuth: boolean };

/** v2/Model.ts (the fields a model picker reads; the rest are filled with neutral values) */
export type Model = {
  id: string;
  model: string;
  upgrade: string | null;
  upgradeInfo: Unused | null;
  availabilityNux: Unused | null;
  displayName: string;
  description: string;
  modelSpecialty: string | null;
  hidden: boolean;
  supportedReasoningEfforts: Array<Unused>;
  defaultReasoningEffort: string;
  inputModalities: Array<Unused>;
  supportsPersonality: boolean;
  multiAgentVersion: Unused | null;
  additionalSpeedTiers: Array<string>;
  serviceTiers: Array<Unused>;
  defaultServiceTier: string | null;
  availableAccessPrograms: Unused | null;
  isDefault: boolean;
};
/** v2/ModelListResponse.ts */
export type ModelListResponse = { data: Array<Model>; nextCursor: string | null };
