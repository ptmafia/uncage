import type {
  AttachmentRef,
  ConnectionState,
  ErrorBody,
  FileRef,
  FileView,
  MachineView,
  RunPermission,
  RunStateValue,
  SessionView,
  SiteInfoResponse,
  SpilledField,
  UncageClientError,
} from '@uncage/client';

/** A run as the session's events describe it. */
export interface RunItem {
  id: string;
  state: RunStateValue;
  /** From `run.queued` (absent when the log was read from a later cursor). */
  prompt?: string;
  permission?: string;
  attachments?: AttachmentRef[];
  /** `run.failed` error. */
  error?: ErrorBody;
  /** `run.incomplete` reason (`outbox_overflow`, `machine_revoked`, …; open string). */
  incompleteReason?: string;
  queuedAt?: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
}

interface ItemBase {
  /** The run the item belongs to (absent for an event stored without one). */
  runId?: string;
  /** `seq` of the event that created the item: items are listed in this order. */
  seq: number;
  at: string;
  /** Fields of the item whose full value was spilled to a file (the field keeps a preview). */
  spilled?: SpilledField[];
  /** The first spilled field's file: download it with `client.fileUrl(file.fileId)`. */
  file?: FileRef;
}

/** The prompt of a run (from `run.queued`, or a runtime's `message.started` with role `user`). */
export interface UserMessageItem extends ItemBase {
  kind: 'user';
  id: string;
  text: string;
  /** Internal: a completed message no longer accepts streamed deltas. */
  completed?: true;
  permission?: string;
  attachments?: AttachmentRef[];
}

export interface AssistantMessageItem extends ItemBase {
  kind: 'assistant';
  /** `messageId`. */
  id: string;
  /** Deltas in `chunkIndex` order; replaced by `message.completed.text`. */
  text: string;
  streaming: boolean;
}

export interface ToolItem extends ItemBase {
  kind: 'tool';
  /** `toolId`. */
  id: string;
  name: string;
  title?: string;
  input?: unknown;
  status: 'running' | 'completed' | 'failed' | 'declined';
  output?: string;
  error?: string;
  durationMs?: number;
}

export interface ApprovalItem extends ItemBase {
  kind: 'approval';
  id: string;
  title: string;
  detail?: unknown;
  /**
   * `pending` until decided; then the decision (`allow` / `deny`, or a newer hub's value), or
   * `expired` when its run ended undecided.
   */
  state: 'pending' | 'allow' | 'deny' | 'expired' | (string & {});
  decidedBy?: string;
}

export type SessionItem = UserMessageItem | AssistantMessageItem | ToolItem | ApprovalItem;

/** One followed session: what its event log has said so far. */
export interface SessionState {
  id: string;
  /** Session fields from `session.created` / `session.updated` (merged over the listed view). */
  session?: Partial<SessionView> & { id: string };
  /** `seq` of the last applied event. */
  cursor: number;
  connection: ConnectionState;
  /** The subscription's last error (cleared when it is live again). */
  error?: UncageClientError;
  runs: Record<string, RunItem>;
  /** Run ids in the order they were queued. */
  runOrder: string[];
  /** User messages, assistant messages, tool steps and approvals in `seq` order. */
  items: SessionItem[];
  /** Internal: `${kind}:${id}` → index in `items`. */
  index: Record<string, number>;
  /** Internal: contiguous text and any chunks past a gap, by message ID. */
  chunks: Record<string, MessageChunks>;
  /** The most recent `system.warning`. */
  lastWarning?: { code: string; message: string; runId?: string };
}

interface MessageChunks {
  next: number;
  text: string;
  pending?: Record<number, string>;
}

/** A file picked in the composer, uploaded to the session at once. */
export interface ComposerAttachment {
  localId: string;
  name: string;
  /** From the file adapter's `preview` (an object URL on the web, the file's `uri` in React Native). */
  previewUri?: string;
  status: 'uploading' | 'ready' | 'error';
  /** The uploaded file (`status: 'ready'`). */
  file?: FileView;
  error?: UncageClientError;
}

export interface ComposerState {
  draft: string;
  attachments: ComposerAttachment[];
  /** The tier the next run asks for; unset means the hub's default (`write`, capped by the site). */
  permission?: RunPermission;
  sending: boolean;
  error?: UncageClientError;
}

export interface StoreState {
  machines: MachineView[];
  machinesLoaded: boolean;
  machinesLoading: boolean;
  sessions: SessionView[];
  sessionsLoaded: boolean;
  sessionsLoading: boolean;
  /** `GET /site`: origin and manifest (`maxPermission` caps the composer's tiers). */
  site?: SiteInfoResponse;
  /** The session the app shows (persisted through the storage adapter). */
  currentSessionId?: string;
  /** From the visibility adapter; while false every stream is paused. */
  visible: boolean;
  /** Followed sessions by id. */
  live: Record<string, SessionState>;
  composers: Record<string, ComposerState>;
  /** Approval decisions in flight, by approval id. */
  deciding: Record<string, 'allow' | 'deny'>;
  /** The last failed action (dismiss with `actions.dismissError()`). */
  lastError?: UncageClientError;
}

export const ACTIVE_RUN_STATES: ReadonlySet<string> = new Set(['queued', 'running']);

export const EMPTY_COMPOSER: ComposerState = Object.freeze({ draft: '', attachments: [], sending: false }) as ComposerState;
