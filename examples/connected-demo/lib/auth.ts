/**
 * DEMO-ONLY sign-in: a username in an HMAC-signed cookie. There is no password and no account
 * store, so anyone can be anyone. Replace this with your website's real authentication; the hub
 * only needs `getUser(req)` to return the signed-in user.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './config.ts';
import { demoMode, MIN_SECRET_BYTES, requireFaasEnv, type DemoMode } from './mode.ts';

export { MIN_SECRET_BYTES };

export const SESSION_COOKIE = 'demo_user';
const USERNAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** A random, unguessable guest name for the public demo (`guest-` + 12 base32 characters, 60 bits). */
export function guestUsername(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  return `guest-${Array.from(randomBytes(12), (b) => alphabet[b & 31]).join('')}`;
}

/** Usernames are lower-case `[a-z0-9_-]`, 1–32 chars. Returns the normalized name or null. */
export function normalizeUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().toLowerCase();
  return USERNAME.test(name) ? name : null;
}

const cached = new Map<string, Buffer>();
let warned = false;

/**
 * The cookie key. FaaS mode: `DEMO_SECRET` (at least 32 bytes), required — the disk is never
 * touched (function instances share no files). Traditional mode: `DEMO_SECRET` if it has 32 bytes,
 * else a random secret kept in `<data dir>/secret` so every node and restart agrees.
 */
export function secret(env: Record<string, string | undefined> = process.env, mode: DemoMode = demoMode()): Buffer {
  if (mode === 'faas') {
    requireFaasEnv(env);
    return Buffer.from(env.DEMO_SECRET!);
  }
  if (env.DEMO_SECRET) {
    const key = Buffer.from(env.DEMO_SECRET);
    if (key.length >= MIN_SECRET_BYTES) return key;
    if (!warned) console.warn(`DEMO_SECRET is shorter than ${MIN_SECRET_BYTES} bytes: ignored, using the generated secret in the data dir.`);
    warned = true;
  }
  const file = join(dataDir(env), 'secret');
  const hit = cached.get(file);
  if (hit) return hit;
  let key: Buffer;
  try {
    key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64url');
  } catch {
    mkdirSync(dataDir(env), { recursive: true });
    try {
      writeFileSync(file, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 });
    } catch {
      // Another node created it first.
    }
    key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64url');
  }
  cached.set(file, key);
  return key;
}

const mac = (value: string, key: Buffer): string => createHmac('sha256', key).update(value).digest('base64url');

/** Cookie value for `username`: `<username>.<hmac>`. */
export function signUser(username: string, key: Buffer = secret()): string {
  return `${username}.${mac(username, key)}`;
}

/** The username in a cookie value, or null when it is missing or tampered with. */
export function verifyUser(value: string | undefined | null, key?: Buffer): string | null {
  if (!value) return null;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const name = normalizeUsername(value.slice(0, dot));
  if (!name || name !== value.slice(0, dot)) return null;
  const want = Buffer.from(mac(name, key ?? secret()));
  const got = Buffer.from(value.slice(dot + 1));
  return got.length === want.length && timingSafeEqual(got, want) ? name : null;
}

/** A `Cookie` header's value for `name`. */
export function readCookie(header: string | null | undefined, name: string = SESSION_COOKIE): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Returns the cookie identity in the shape expected by the hub. */
export function cookieUser(req: Request): { id: string; label: string } | null {
  const name = verifyUser(readCookie(req.headers.get('cookie')));
  return name ? { id: name, label: name } : null;
}
