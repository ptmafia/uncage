import {
  useStoreSelector,
  useUncageStore,
  type ApprovalItem,
  type AssistantMessageItem,
  type MachineView,
  type RunPermission,
  type RuntimeView,
  type SessionView,
  type ToolItem,
  type UncageClientError,
  type UserMessageItem,
} from '@uncage/react';
import { createContext, useContext, useEffect, useMemo, useState, type ComponentType, type JSX, type ReactNode } from 'react';
import { STRINGS, type Locale, type Strings } from './i18n.js';

export interface ChatComponents {
  UserMessage: ComponentType<{ message: UserMessageItem }>;
  AssistantMessage: ComponentType<{ message: AssistantMessageItem }>;
  ToolSteps: ComponentType<{ tools: ToolItem[]; running: boolean }>;
  ApprovalCard: ComponentType<{ approval: ApprovalItem }>;
  Composer: ComponentType;
  EmptyState: ComponentType;
}

interface UiConfig {
  locale: Locale;
  t: Strings;
  showTools: boolean;
  components: Partial<ChatComponents>;
}

const UiContext = createContext<UiConfig>({ locale: 'en', t: STRINGS.en, showTools: true, components: {} });

export const useUi = () => useContext(UiContext);

export interface UncageUIProviderProps {
  locale?: Locale;
  showTools?: boolean;
  components?: Partial<ChatComponents>;
  children: ReactNode;
}

/** Locale and component overrides for the default UI. `<AgentChat>` sets this up itself. */
export function UncageUIProvider({ locale = 'en', showTools = true, components = {}, children }: UncageUIProviderProps): JSX.Element {
  const value = useMemo(() => ({ locale, t: STRINGS[locale], showTools, components }), [locale, showTools, components]);
  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

/** A file picked before the session exists: uploaded once the first send creates the session. */
export interface DraftFile {
  localId: string;
  file: File;
  /** Object URL of an image (revoked when the file goes). */
  previewUri?: string;
}

/**
 * The prompt, files and settings for a session that does not exist yet (`<AgentChat>` with no
 * session open). `commit` creates the session on the chosen computer and runtime, uploads the
 * files, waits for the computer to confirm the session, applies model / effort / permission, then
 * sends. The text and files move to the new session's composer at once, so nothing is lost; while
 * the computer has not confirmed, the conversation shows a `SessionStart`.
 */
export interface NewSessionDraft {
  text: string;
  setText(text: string): void;
  files: DraftFile[];
  addFiles(files: File[]): void;
  removeFile(localId: string): void;
  model?: string;
  effort?: string;
  permission?: RunPermission;
  setModel(model: string | null): void;
  setEffort(effort: string | null): void;
  setPermission(p: RunPermission): void;
  committing: boolean;
  /** Sends `text` (default: the draft's text). */
  commit(text?: string): Promise<boolean>;
}

/**
 * The first send of a session created by `<AgentChat>`, until it went out:
 * - `waiting`: the computer has not confirmed the session yet;
 * - `timeout`: it did not confirm in time (the session may still start: `retry` waits again);
 * - `failed`: the computer refused the session (`retry` starts a new one with the same prompt,
 *   files and settings);
 * - `settings`: the chosen model / effort could not be applied (`error`), so nothing was sent.
 */
export interface SessionStart {
  sessionId: string;
  state: 'waiting' | 'timeout' | 'failed' | 'settings';
  error?: UncageClientError;
  /** Sends the same prompt, files, model, effort and permission again. */
  retry(): void;
}

/** What the conversation acts on. Inside `<AgentChat>` it is the chat's controller; standalone, the store's selected session. */
export interface ChatController {
  /** The open session; undefined: a new session will be started. */
  sessionId?: string;
  /** The computer and runtime new sessions start on. */
  machineId?: string;
  setMachineId(id: string): void;
  runtimeId?: string;
  setRuntimeId(id: string): void;
  starterPrompts: string[];
  startNewSession(): void;
  openSession(id: string): void;
  /** Present in `<AgentChat>`: the composer of a session not created yet. */
  newDraft?: NewSessionDraft;
  /** The open session's first send, while it has not gone out (`<AgentChat>` only). */
  sessionStart?: SessionStart;
  /** Sessions followed in the background while their run goes on (the "N running" chip). */
  background: string[];
  /** The site's installer commands for "Connect your computer" (`<AgentChat install>`). */
  install?: { install: string; windows?: string; connectUrl?: string };
}

export const ChatControllerContext = createContext<ChatController | null>(null);

const NONE: string[] = [];

export function useChatController(): ChatController {
  const ctx = useContext(ChatControllerContext);
  const store = useUncageStore();
  const current = useStoreSelector((s) => s.currentSessionId);
  const session = useStoreSelector((s) => (current ? s.sessions.find((x) => x.id === current) : undefined));
  return useMemo(
    () =>
      ctx ?? {
        ...(current ? { sessionId: current } : {}),
        ...(session ? { machineId: session.machineId, runtimeId: session.runtime } : {}),
        setMachineId: () => {},
        setRuntimeId: () => {},
        starterPrompts: NONE,
        startNewSession: () => store.actions.selectSession(undefined),
        openSession: (id: string) => store.actions.selectSession(id),
        background: NONE,
      },
    [ctx, current, session, store],
  );
}

/** The session view (listed, merged with what its events said). */
export function useSessionInfo(id: string | undefined): SessionView | undefined {
  const listed = useStoreSelector((s) => (id ? s.sessions.find((x) => x.id === id) : undefined));
  const live = useStoreSelector((s) => (id ? s.live[id]?.session : undefined));
  return useMemo(() => (listed ? (live ? ({ ...listed, ...live } as SessionView) : listed) : undefined), [listed, live]);
}

export interface RuntimeInfo {
  machine?: MachineView;
  /** The runtime as its computer reports it. */
  runtime?: RuntimeView;
  /** The computer reports its runtimes (false: an older agent: "Runtime status unknown"). */
  reported: boolean;
  /** Display name (the runtime id when the computer does not name it). */
  name: string;
}

/** A computer's runtime: where the next prompt goes (`machineId`, `runtimeId`). */
export function useRuntimeInfo(machineId: string | undefined, runtimeId: string | undefined): RuntimeInfo {
  const machines = useStoreSelector((s) => s.machines);
  return useMemo(() => {
    const machine = machineId ? machines.find((m) => m.id === machineId) : undefined;
    const runtime = runtimeId ? machine?.runtimes?.find((r) => r.id === runtimeId) : undefined;
    return {
      ...(machine ? { machine } : {}),
      ...(runtime ? { runtime } : {}),
      reported: machine?.runtimes !== undefined,
      name: runtime?.displayName ?? runtimeId ?? 'Agent',
    };
  }, [machines, machineId, runtimeId]);
}

/** Where the composer sends: the open session's computer and runtime, or the new session's choice. */
export function useTarget(): { sessionId?: string; machineId?: string; runtimeId?: string; session?: SessionView } {
  const c = useChatController();
  const session = useSessionInfo(c.sessionId);
  if (c.sessionId) {
    return {
      sessionId: c.sessionId,
      ...(session ? { session, machineId: session.machineId, runtimeId: session.runtime } : {}),
    };
  }
  return { ...(c.machineId ? { machineId: c.machineId } : {}), ...(c.runtimeId ? { runtimeId: c.runtimeId } : {}) };
}

/** Current time, re-rendering every second while `active`. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');
