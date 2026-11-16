import type { z } from 'zod';

/** Site tool offered to agents. Task 11 refines `ctx` and adds `defineTool`. */
export type SiteTool = {
  name: string;
  description: string;
  input: z.ZodType;
  requiresConfirmation?: boolean;
  handler: (input: unknown, ctx: unknown) => Promise<unknown>;
};
