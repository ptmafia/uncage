import type { ApprovalDecision, ApprovalRecord, HubTx } from './store/types.js';
import type { Hint } from './ingest.js';

export type DecideResult =
  | { outcome: 'won'; approval: ApprovalRecord; hints: Hint[] }
  | { outcome: 'lost'; approval: ApprovalRecord }
  | { outcome: 'missing' };

/**
 * Records `userId`'s decision on an approval they own. Exactly one caller wins; the winner's tx
 * also appends the `approval.resolved` event and the `decide` command for the approval's machine.
 * Lock order: machine row, then session row (as in every other write path). A missing approval,
 * another user's, or one on a revoked or vanished machine is `missing`. Publish `hints` after commit.
 */
export async function decide(
  t: HubTx,
  approvalId: string,
  decision: ApprovalDecision,
  userId: string,
  now: Date,
): Promise<DecideResult> {
  const found = await t.getApproval(approvalId);
  if (!found) return { outcome: 'missing' };
  const session = await t.getSession(found.sessionId);
  if (!session || session.userId !== userId) return { outcome: 'missing' };
  const machine = await t.lockMachine(session.machineId);
  if (!machine || machine.revokedAt) return { outcome: 'missing' };

  const at = now.toISOString();
  const result = await t.decideApproval(approvalId, decision, userId, at);
  if (result === 'missing') return { outcome: 'missing' };
  const approval = (await t.getApproval(approvalId))!;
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
