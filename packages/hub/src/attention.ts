/**
 * What the hub tells `onAttention` when a user's attention is needed (spec §push). It never carries
 * more than ids and a deep link unless the site opted in with `attentionContent: true`.
 */
export type Attention = {
  kind: 'approval' | 'run.failed' | 'run.completed';
  userId: string;
  sessionId: string;
  runId?: string;
  approvalId?: string;
  /** Site path of the session, `/sessions/<id>`. */
  deepLink: string;
  /** Present only with `attentionContent: true`: session / approval text for the notification. */
  content?: { title?: string; text?: string };
};

export const deepLinkOf = (sessionId: string): string => `/sessions/${sessionId}`;
