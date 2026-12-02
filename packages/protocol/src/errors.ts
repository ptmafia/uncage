import { z } from 'zod';

export const ERROR_CODES = [
  'unauthorized',
  'not_found',
  'invalid_request',
  'incompatible_protocol',
  'approval_already_decided',
  'run_not_active',
  'session_busy',
  'tool_not_offered',
  'grant_denied',
  'grant_pending',
  'runtime_unavailable',
  'rate_limited',
  'internal',
  'runtime_error',
  'runtime_disconnected',
  'auth_required',
  'native_session_lost',
  'policy_denied',
  'tool_declined',
  'already_bound',
  'ticket_expired',
  'ticket_used',
  'pair_code_invalid',
  'pair_rejected',
  /** 401 for the token of a revoked machine (ledger X10): the agent drops the site's grant and token. */
  'machine_revoked',
  /** 413: a file is over the hub's `maxFileBytes` (phase 5). */
  'file_too_large',
  'timeout',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** `code` stays a plain string so newer peers may send codes this version does not know. */
export const ErrorBodySchema = z.looseObject({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});
export type ErrorBody = { code: string; message: string; details?: unknown };

export const ToolDescriptorSchema = z.looseObject({
  name: z.string(),
  description: z.string(),
  inputSchema: z.unknown(),
  requiresConfirmation: z.boolean().optional(),
});
export type ToolDescriptor = {
  name: string;
  description: string;
  inputSchema: unknown;
  requiresConfirmation?: boolean;
};
