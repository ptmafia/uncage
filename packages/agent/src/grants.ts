import type { GrantStatus, RunPermission, ToolKind } from '@uncage/protocol';

/**
 * What a runtime action touches: `command` (shell), `path` (read/edit), `host`/`url` (network), `tool`
 * (the site tool name of a `site` confirmation, ledger X31). Audit entries never carry it.
 */
export type RuntimeActionTarget = { command?: string; path?: string; host?: string; url?: string; tool?: string };

/** A runtime's request to act, as the guard checks it (also carried by the approval it led to). */
export type RuntimeActionRequest = { category: ToolKind; runtime: string; target?: RuntimeActionTarget };

/** An action the agent is about to take on behalf of the hub or a runtime; every one passes the guard (I4). */
export type GrantAction =
  | {
      kind: 'command';
      op: string;
      sessionId?: string;
      runId?: string;
      runtime?: string;
      permission?: RunPermission;
      /** `startRun`: the names of the skills the run asks for (ledger X7). */
      skills?: string[];
    }
  | { kind: 'siteTool'; name: string; sessionId: string; runId: string }
  /**
   * The site decides an approval. `request` is the runtime action it answers; an `allow` is checked
   * against the grant again with it (a deny is always fine).
   */
  | {
      kind: 'approval';
      approvalId: string;
      decision: 'allow' | 'deny';
      sessionId: string;
      runId: string;
      request?: RuntimeActionRequest;
    }
  /**
   * A runtime asks to act (an approval request): `category` is what the action touches; `target`
   * (when the runtime named it) what exactly, for a grant-backed guard to check against the grant's
   * shell, files and network rules. Audit entries never carry `target`.
   */
  | ({ kind: 'runtimeAction'; sessionId: string; runId: string } & RuntimeActionRequest);

/** What the guard knows about the site besides its name: its origin (`https://shop.example`), when known. */
export type GrantContext = { origin?: string };

/** The guard's answer. `grantRef` names the grant that decided it (`null` when none applies). */
export type GrantDecision =
  | { allow: true; grantRef: string | null }
  | { allow: false; grantRef: string | null; code: 'grant_denied' | 'grant_pending'; message: string };

/** Decides whether an action is allowed for a site (I4); the real one is `createGrantGuard` (trust/guard.ts). */
export interface GrantGuard {
  check(site: string, action: GrantAction, ctx?: GrantContext): GrantDecision | Promise<GrantDecision>;
  /**
   * Re-read the site's stored grant and pending manifest (after a `grantUpdate` stored a new pending
   * manifest, or an acceptance; ledger X8).
   */
  refresh?(site: string): Promise<void>;
  /** What the agent holds for the site, reported in `hello.grant` and `POST /agent/grant` (display only). */
  status?(site: string): Promise<GrantStatus>;
}

/**
 * A guard that allows everything with `grantRef: null`. For tests only: it is never a default, and an
 * agent running with it executes every command and site tool call it receives.
 */
export function unrestrictedGrantGuard(): GrantGuard {
  return { check: () => ({ allow: true, grantRef: null }) };
}
