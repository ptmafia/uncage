import { z } from 'zod';

/**
 * An id the hub hands the agent (session, run, approval, tool call, file): letters, digits, `_` and `-`,
 * 1–128 characters. The agent may use ids in names and paths, so nothing else is accepted.
 */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const IdSchema = z.string().regex(ID_PATTERN);
