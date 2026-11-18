import { isTerminalRunState, type ApprovalDecision, type ApprovalRecord, type HubTx, type SessionRecord } from './store/types.js';
import type { Hint } from './ingest.js';

export type DecideResult =
  | { outcome: 'won'; approval: ApprovalRecord; hints: Hint[] }
  | { outcome: 'lost'; approval: ApprovalRecord }
  | { outcome: 'run_not_active'; approval: ApprovalRecord; runState: string }
  | { outcome: 'ambiguous' }
  | { outcome: 'missing' };

/**
 * Records `userId`'s decision on an approval they own. Exactly one caller wins; the winner's tx
 * also appends the `approval.resolved` event and the `decide` command for the approval's machine.
 * Lock order: machine row, then session row (as in every other write path). A missing approval,
 * another user's, or one on a revoked or vanished machine is `missing`; one whose run has ended
 * (or vanished) is `run_not_active` and changes nothing. Publish `hints` after commit.
 */
export async function decide(
  t: HubTx,
  approvalId: string,
  decision: ApprovalDecision,
  userId: string,
  now: Date,
  machineId?: string,
): Promise<DecideResult> {
  // Approval ids are unique per machine: find the user's own approval with this id.
  const own: Array<{ found: ApprovalRecord; session: SessionRecord }> = [];
  for (const a of await t.findApprovalsById(approvalId)) {
    if (machineId !== undefined && a.machineId !== machineId) continue;
    const s = await t.getSession(a.sessionId);
    if (s && s.userId === userId) own.push({ found: a, session: s });
  }
  if (own.length === 0) return { outcome: 'missing' };
  if (own.length > 1) return { outcome: 'ambiguous' };
  const { found, session } = own[0]!;
  const machine = await t.lockMachine(session.machineId);
  if (!machine || machine.revokedAt) return { outcome: 'missing' };
  // Read under the machine lock (ingest moves runs while holding it). A decision for a run that has
  // ended could never be acted on: it is refused and not recorded.
  // The decision is re-read here: a racing decider may have won since the unlocked read above.
  // `?? found`: approvals are never deleted, so the re-read always finds the row; the fallback only
  // keeps the type non-null (and would decide on the unlocked read if a store ever did delete one).
  const current = (await t.getApproval(found.machineId, approvalId)) ?? found;
  const run = await t.getRun(current.runId);
  if (current.decision === undefined && (!run || isTerminalRunState(run.state))) {
    return { outcome: 'run_not_active', approval: current, runState: run?.state ?? 'missing' };
  }

  const at = now.toISOString();
  const result = await t.decideApproval(found.machineId, approvalId, decision, userId, at);
  if (result === 'missing') return { outcome: 'missing' };
  const approval = (await t.getApproval(found.machineId, approvalId))!;
  if (result === 'lost') return { outcome: 'lost', approval };

  const cmd = await t.appendCommand(machine.id, {
    id: `decide:${approvalId}`,
    op: 'decide',
    args: { approvalId, decision },
    at,
  });
  const ev = await t.appendEvent({
    sessionId: session.id,
    ...(found.runId ? { runId: found.runId } : {}),
    type: 'approval.resolved',
    v: machine.protocol,
    at,
    payload: {
      approval: { id: approvalId, runId: found.runId, state: decision },
      approvalId,
      decision,
      decidedBy: userId,
    },
  });
  return {
    outcome: 'won',
    approval,
    hints: [
      { log: { kind: 'machine', id: machine.id }, seq: cmd.seq },
      { log: { kind: 'session', id: session.id }, seq: ev.seq },
    ],
  };
}
