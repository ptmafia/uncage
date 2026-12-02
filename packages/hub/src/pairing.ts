import {
  PAIR_CODE_TTL_MS,
  PROTOCOL,
  PairApproveRequestSchema,
  PairExchangeRequestSchema,
  TICKET_TTL_MS,
  TICKET_WARNING,
  TicketExchangeRequestSchema,
  isLoopbackCallback,
  type PairApproveResponse,
  type PairExchangeResponse,
  type PairInfoResponse,
  type SiteDiscovery,
  type TicketIssueResponse,
} from '@uncage/protocol';
import { z } from 'zod';
import type { ServedManifest } from './agent-core.js';
import { hashToken } from './auth.js';
import { HubHttpError, errorResponse, jsonResponse as json, readJson } from './http/errors.js';
import type { RouteContext, RouteHandler, Router } from './http/router.js';
import type { HubStore, HubTx, MachineRecord } from './store/types.js';
import { displayText } from './text.js';

/** The signed-in user as the site's `getUser` returns it; `label` (e.g. an email) is shown on the pair page. */
export type HubUser = { id: string; label?: string };

/** What `HubOptions.onMachineConnected` receives after a machine paired (spec §6.5, headless step 3). */
export type MachineConnectedEvent = {
  userId: string;
  machine: { id: string; name: string; os: string; ip: string | null };
  via: 'loopback' | 'ticket';
  at: string;
  /** Where the user disconnects the machine if it was not them. */
  disconnectUrl: string;
};

export type PairingDeps = {
  store: HubStore;
  /** Origin of the site's `publicUrl`. */
  publicOrigin: string;
  /** The hub's URL as agents use it: `<publicOrigin><basePath>`. */
  hubUrl: string;
  served: () => Promise<ServedManifest>;
  /** Source IP of a request, or null when unknown (never guessed from forwarding headers). */
  clientIp: (req: Request) => string | null;
  disconnectUrl: (machineId: string) => string;
  /** Hands a connection notice to the site's hook (in the background; failures are logged, not raised). */
  notify: (e: MachineConnectedEvent) => void;
  now: () => Date;
};

/** Wraps a browser route: same-site JSON POST (CSRF) and a signed-in user, else 4xx. */
export type BrowserAuth = (fn: (ctx: RouteContext, userId: string, user: HubUser) => Promise<Response>) => RouteHandler;

/** Unauthenticated pairing exchanges allowed per client IP per window (only when the IP is known, ledger X25). */
export const EXCHANGE_LIMIT = 10;
export const EXCHANGE_WINDOW_MS = 60_000;
/** Most windows the limiter keeps before it drops the finished ones. */
const LIMITER_MAX_KEYS = 10_000;

const PAIR_BODY_BYTES = 4 * 1024;
const MAX_STATE_CHARS = 512;
/** A PKCE S256 challenge: base64url (no padding) of a SHA-256 digest. */
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** A PKCE code verifier (RFC 7636 §4.1): 43-128 unreserved characters. */
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const TICKET_PREFIX = 'uct_';
const TOKEN_PREFIX = 'umt_';


function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 32 random bytes, base64url: pairing codes, tickets and machine tokens. */
export function randomSecret(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** The PKCE S256 challenge of `verifier`: base64url(SHA-256(verifier)). */
export async function pkceChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HubHttpError(400, { code: 'invalid_request', message: z.prettifyError(r.error) });
  return r.data;
}

/** Checks a loopback pairing request: callback first (`pair_rejected`), then challenge and state. */
function checkPairRequest(challenge: string, callback: string, state: string): void {
  if (!isLoopbackCallback(callback)) {
    throw new HubHttpError(400, { code: 'pair_rejected', message: 'The callback must be http://127.0.0.1:<port>/cb' });
  }
  if (!CHALLENGE_RE.test(challenge)) {
    throw new HubHttpError(400, { code: 'invalid_request', message: '`challenge` must be a PKCE S256 challenge (43 base64url characters)' });
  }
  if (state.length === 0 || state.length > MAX_STATE_CHARS) {
    throw new HubHttpError(400, { code: 'invalid_request', message: `\`state\` must be 1-${MAX_STATE_CHARS} characters` });
  }
}

/** A fixed-window counter per key. */
function windowLimiter(limit: number, windowMs: number) {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    /** Counts one attempt; returns the seconds to wait when over the limit, else 0. */
    hit(key: string, now: number): number {
      if (windows.size >= LIMITER_MAX_KEYS) {
        for (const [k, w] of windows) if (now - w.start >= windowMs) windows.delete(k);
      }
      let w = windows.get(key);
      if (!w || now - w.start >= windowMs) {
        w = { start: now, count: 0 };
        windows.set(key, w);
      }
      w.count += 1;
      return w.count > limit ? Math.max(1, Math.ceil((w.start + windowMs - now) / 1000)) : 0;
    },
  };
}

const pairCodeInvalid = () =>
  new HubHttpError(400, { code: 'pair_code_invalid', message: 'The pairing code is invalid, used or expired' });

/**
 * Registers the pairing routes. Browser (signed in, same-site POST): `GET /api/pair`,
 * `POST /api/pair/approve`, `POST /api/pair/tickets`. Agent (unauthenticated, rate limited per known
 * client IP): `POST /agent/pair/exchange` (loopback code + PKCE verifier) and `POST /agent/pair/ticket`.
 * Codes and tickets are 256-bit, single use, short-lived and stored only as SHA-256 hashes.
 */
export function registerPairingRoutes(router: Router, deps: PairingDeps, authed: BrowserAuth): void {
  const { store } = deps;
  const nowIso = () => deps.now().toISOString();
  const limiter = windowLimiter(EXCHANGE_LIMIT, EXCHANGE_WINDOW_MS);

  const pairInfo = async (user: HubUser): Promise<PairInfoResponse> => {
    const served = await deps.served();
    const label = typeof user.label === 'string' ? displayText(user.label) : '';
    return {
      origin: deps.publicOrigin,
      manifest: served.manifest,
      manifestHash: served.hash,
      account: { id: user.id, ...(label ? { label } : {}) },
    };
  };

  router.add(
    'GET',
    '/api/pair',
    authed(async ({ url }, _userId, user) => {
      const q = (key: string) => {
        const values = url.searchParams.getAll(key);
        if (values.length > 1) throw new HubHttpError(400, { code: 'invalid_request', message: `\`${key}\` must appear only once` });
        return values[0] ?? '';
      };
      checkPairRequest(q('challenge'), q('callback'), q('state'));
      return json(200, await pairInfo(user));
    }),
  );

  router.add(
    'POST',
    '/api/pair/approve',
    authed(async ({ req }, userId) => {
      const body = parse(PairApproveRequestSchema, await readJson(req, PAIR_BODY_BYTES));
      checkPairRequest(body.challenge, body.callback, body.state);
      const code = randomSecret();
      const codeHash = await hashToken(code);
      const expiresAt = new Date(deps.now().getTime() + PAIR_CODE_TTL_MS).toISOString();
      await store.tx((t) => t.insertPairCode({ codeHash, userId, challenge: body.challenge, callback: body.callback, expiresAt }));
      const redirect = `${body.callback}?${new URLSearchParams({ code, state: body.state }).toString()}`;
      return json(200, { redirect } satisfies PairApproveResponse);
    }),
  );

  router.add(
    'POST',
    '/api/pair/tickets',
    authed(async (_ctx, userId) => {
      const ticket = `${TICKET_PREFIX}${randomSecret()}`;
      const ticketHash = await hashToken(ticket);
      const issuedAt = deps.now();
      const expiresAt = new Date(issuedAt.getTime() + TICKET_TTL_MS).toISOString();
      await store.tx((t) => t.insertTicket({ ticketHash, userId, expiresAt }));
      return json(200, {
        ticket,
        issuedAt: issuedAt.toISOString(),
        expiresAt,
        command: `uncage connect ${deps.publicOrigin} --ticket ${ticket}`,
        warning: TICKET_WARNING,
      } satisfies TicketIssueResponse);
    }),
  );

  /** Wraps an unauthenticated exchange: 429 once the known client IP is over its window. */
  const limited =
    (fn: (ctx: RouteContext, ip: string | null) => Promise<Response>): RouteHandler =>
    async (ctx) => {
      const ip = deps.clientIp(ctx.req);
      if (ip !== null) {
        const wait = limiter.hit(ip, deps.now().getTime());
        if (wait > 0) {
          const res = errorResponse(429, { code: 'rate_limited', message: 'Too many pairing attempts; retry later' });
          res.headers.set('retry-after', String(wait));
          return res;
        }
      }
      return fn(ctx, ip);
    };

  /** Inserts the new machine (inside the tx that took the code or ticket) and returns its token. */
  const createMachine = async (
    t: HubTx,
    m: { userId: string; name: string; os: string; via: 'loopback' | 'ticket'; ip: string | null; at: string },
    secrets: { id: string; token: string; tokenHash: string },
  ): Promise<MachineRecord> => {
    const record: MachineRecord = {
      id: secrets.id,
      userId: m.userId,
      tokenHash: secrets.tokenHash,
      // Sanitized before storage and before the connection notice (A15).
      name: displayText(m.name),
      os: displayText(m.os),
      // Known after the agent's first hello.
      agentVersion: '',
      protocol: PROTOCOL.min,
      createdAt: m.at,
      // Set by the agent's first call (hello, commands, reports), not by pairing: not online before.
      lastSeenAt: null,
      connectedVia: m.via,
      grantState: 'none',
      ...(m.ip !== null ? { connectIp: m.ip } : {}),
    };
    await t.insertMachine(record);
    return record;
  };

  const newSecrets = async () => {
    const token = `${TOKEN_PREFIX}${randomSecret()}`;
    return { id: `mach_${randomSecret().slice(0, 22)}`, token, tokenHash: await hashToken(token) };
  };

  const paired = async (machine: MachineRecord, token: string, via: 'loopback' | 'ticket', ip: string | null): Promise<Response> => {
    deps.notify({
      userId: machine.userId,
      machine: { id: machine.id, name: machine.name, os: machine.os, ip },
      via,
      at: machine.createdAt,
      disconnectUrl: deps.disconnectUrl(machine.id),
    });
    const served = await deps.served();
    return json(200, {
      machineId: machine.id,
      token,
      origin: deps.publicOrigin,
      hubUrl: deps.hubUrl,
      manifest: served.manifest,
      manifestHash: served.hash,
    } satisfies PairExchangeResponse);
  };

  router.add(
    'POST',
    '/agent/pair/exchange',
    limited(async ({ req }, ip) => {
      const body = parse(PairExchangeRequestSchema, await readJson(req, PAIR_BODY_BYTES));
      // A malformed verifier is refused before the code is taken, so it does not spend it (A17).
      if (!VERIFIER_RE.test(body.verifier)) {
        throw new HubHttpError(400, { code: 'invalid_request', message: '`verifier` must be a PKCE code verifier (43-128 unreserved characters)' });
      }
      const codeHash = await hashToken(body.code);
      const challenge = await pkceChallenge(body.verifier);
      const secrets = await newSecrets();
      const at = nowIso();
      // One tx: the take commits even when the verifier is wrong, so a failed attempt spends the code.
      const machine = await store.tx(async (t) => {
        const code = await t.takePairCode(codeHash, at);
        if (!code || code.challenge !== challenge) return null;
        return createMachine(t, { userId: code.userId, name: body.name, os: body.os, via: 'loopback', ip, at }, secrets);
      });
      if (!machine) throw pairCodeInvalid();
      return paired(machine, secrets.token, 'loopback', ip);
    }),
  );

  router.add(
    'POST',
    '/agent/pair/ticket',
    limited(async ({ req }, ip) => {
      const body = parse(TicketExchangeRequestSchema, await readJson(req, PAIR_BODY_BYTES));
      if (!body.ticket.startsWith(TICKET_PREFIX)) throw new HubHttpError(400, { code: 'pair_code_invalid', message: 'Unknown connection ticket' });
      const ticketHash = await hashToken(body.ticket);
      const secrets = await newSecrets();
      const at = nowIso();
      const out = await store.tx(async (t) => {
        const taken = await t.takeTicket(ticketHash, at);
        if (!taken || 'error' in taken) return taken;
        return { machine: await createMachine(t, { userId: taken.userId, name: body.name, os: body.os, via: 'ticket', ip, at }, secrets) };
      });
      if (!out) throw new HubHttpError(400, { code: 'pair_code_invalid', message: 'Unknown connection ticket' });
      if ('error' in out) {
        throw new HubHttpError(400, {
          code: out.error,
          message: out.error === 'ticket_used' ? 'This connection ticket was already used' : 'This connection ticket has expired',
        });
      }
      return paired(out.machine, secrets.token, 'ticket', ip);
    }),
  );
}

/** The `GET /.well-known/uncage` answer. */
export function discoveryResponse(d: SiteDiscovery): Response {
  return json(200, d);
}
