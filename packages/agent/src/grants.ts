import type { RunPermission, ToolKind } from '@uncage/protocol';

/** An action the agent is about to take on behalf of the hub or a runtime; every one passes the guard (I4). */
export type GrantAction =
  | { kind: 'command'; op: string; sessionId?: string; runId?: string; runtime?: string; permission?: RunPermission }
  | { kind: 'siteTool'; name: string; sessionId: string; runId: string }
  | { kind: 'approval'; approvalId: string; decision: 'allow' | 'deny'; sessionId: string; runId: string }
  /**
   * A runtime asks to act (an approval request): `category` is what the action touches; `target`
   * (when the runtime named it) what exactly, for a grant-backed guard to check against the grant's
   * shell, files and network rules. Audit entries never carry `target`.
   */
  | {
      kind: 'runtimeAction';
      category: ToolKind;
      sessionId: string;
      runId: string;
      runtime: string;
      target?: { command?: string; path?: string; host?: string; url?: string };
    };

/** What the guard knows about the site besides its name: its origin (`https://shop.example`), when known. */
export type GrantContext = { origin?: string };

/** The guard's answer. `grantRef` names the grant that decided it (`null` when none applies). */
export type GrantDecision =
  | { allow: true; grantRef: string | null }
  | { allow: false; grantRef: string | null; code: 'grant_denied' | 'grant_pending'; message: string };

/** Decides whether an action is allowed for a site. Phase 4 supplies the real, grant-backed implementation. */
export interface GrantGuard {
  check(site: string, action: GrantAction, ctx?: GrantContext): GrantDecision | Promise<GrantDecision>;
  /** Apply a grant update pushed by the hub (shape owned by the implementation). */
  update?(site: string, args: unknown): Promise<void>;
}

/**
 * A guard that allows everything with `grantRef: null`.
 *
 * This is the phase-2 placeholder that phase 4 replaces with real grants. It must NOT ship as the
 * CLI default: an agent running with it executes every command and site tool call it receives.
 */
export function unrestrictedGrantGuard(): GrantGuard {
  return { check: () => ({ allow: true, grantRef: null }) };
}
