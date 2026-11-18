import { MAX_REPORTS_BODY_BYTES } from '@uncage/protocol';
import { bearerToken } from './auth.js';
import type { AgentCore } from './agent-core.js';
import { HubHttpError, errorResponse, jsonResponse as json, readJson } from './http/errors.js';
import type { RouteContext, Router } from './http/router.js';
import type { MachineRecord } from './store/types.js';

export { MAX_HELLO_FIELD_CHARS, type AgentApiDeps } from './agent-core.js';

/** Largest accepted hello body (HTTP). */
export const MAX_HELLO_BODY_BYTES = 64 * 1024;
/** Largest accepted `POST /agent/grant` body. */
const GRANT_BODY_BYTES = 4 * 1024;

/** `GET /agent/commands?after=` must be a non-negative safe integer written in plain digits. */
function parseAfter(url: URL): number {
  const raw = url.searchParams.get('after');
  const n = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n)) {
    throw new HubHttpError(400, { code: 'invalid_request', message: '`after` must be a non-negative integer' });
  }
  return n;
}

/**
 * Registers `POST /agent/hello`, `GET /agent/commands`, `POST /agent/reports`, `GET /agent/manifest`,
 * `POST /agent/grant` and `POST /agent/revoke` (machine token auth): thin HTTP wrappers over the agent
 * core that add body-size limits and query parsing. A revoked machine's token is refused 401
 * `machine_revoked`; a missing or unknown one 401 `unauthorized`.
 */
/** Wraps an agent route: the machine of `Authorization: Bearer`, else 401 (`machine_revoked` / `unauthorized`). */
export function agentAuth(core: Pick<AgentCore, 'authenticate'>) {
  return (fn: (ctx: RouteContext, machine: MachineRecord) => Promise<Response>) =>
    async (ctx: RouteContext): Promise<Response> => {
      const auth = await core.authenticate(bearerToken(ctx.req));
      if (!('machine' in auth)) return errorResponse(401, auth.refused);
      return fn(ctx, auth.machine);
    };
}

export function registerAgentRoutes(router: Router, core: AgentCore): void {
  const authed = agentAuth(core);

  router.add(
    'POST',
    '/agent/hello',
    authed(async ({ req }, machine) => json(200, await core.hello(machine, await readJson(req, MAX_HELLO_BODY_BYTES)))),
  );

  router.add(
    'GET',
    '/agent/commands',
    authed(async ({ req, url }, machine) => json(200, await core.commands(machine, parseAfter(url), req.signal))),
  );

  router.add(
    'POST',
    '/agent/reports',
    authed(async ({ req }, machine) => json(200, await core.reports(machine, await readJson(req, MAX_REPORTS_BODY_BYTES)))),
  );

  router.add(
    'GET',
    '/agent/manifest',
    authed(async () => json(200, await core.manifest())),
  );

  router.add(
    'POST',
    '/agent/grant',
    authed(async ({ req }, machine) => {
      await core.grant(machine, await readJson(req, GRANT_BODY_BYTES));
      return new Response(null, { status: 204 });
    }),
  );

  router.add(
    'POST',
    '/agent/revoke',
    authed(async (_ctx, machine) => {
      await core.revoke(machine);
      return new Response(null, { status: 204 });
    }),
  );
}
