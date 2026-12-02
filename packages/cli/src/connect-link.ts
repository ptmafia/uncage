import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DIALOG_TIMEOUT_S } from '@uncage/agent';

/** Longest link accepted (the raw link and the site inside it). */
export const MAX_LINK_LENGTH = 2048;

/** Hosts a plain `http://` site may have (local mode, spec §6.5). */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
// Whitespace and control characters (\p{Cc}: C0, DEL, C1).
const CONTROL_OR_SPACE = /[\s\p{Cc}]/u;

/**
 * A site origin as a link may carry it: `https://host[:port]`, or `http://` only for a loopback
 * host; no user name or password, path, query or fragment; no spaces or control characters.
 */
export function checkSiteOrigin(raw: string): { origin: string } | { error: string } {
  if (raw.length > MAX_LINK_LENGTH) return { error: `The site address is longer than ${MAX_LINK_LENGTH} characters.` };
  if (raw === '' || CONTROL_OR_SPACE.test(raw)) return { error: 'The site address is empty or contains spaces or control characters.' };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { error: `"${raw.slice(0, 200)}" is not a web address.` };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: `Only https:// websites can be connected (got ${u.protocol}).` };
  if (u.protocol === 'http:' && !LOOPBACK.has(u.hostname)) return { error: `Refusing plain http for ${u.hostname}: only https:// sites (or http:// on this computer) can be connected.` };
  if (u.username || u.password) return { error: 'The site address must not contain a user name or password.' };
  if (!u.hostname || u.hostname.endsWith('.')) return { error: 'The site address has no valid host name.' };
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash || raw.includes('?') || raw.includes('#')) {
    return { error: 'The site address must be an origin (https://host), without a path, query or fragment.' };
  }
  return { origin: u.origin };
}

/**
 * `uncage://connect?site=<origin>` (exactly one `site` parameter, nothing else; `schemes` are the
 * accepted schemes: `uncage`, plus `uncage-<id>` for a custom UNCAGE_HOME) → the site origin.
 * Refused: other schemes and hosts, user or port in the link, a fragment, extra parameters, a site
 * that is not an https origin (http only on loopback), anything longer than 2048 characters.
 */
export function parseConnectLink(raw: string, schemes: readonly string[] = ['uncage']): { origin: string } | { error: string } {
  const s = raw.trim();
  if (s.length > MAX_LINK_LENGTH) return { error: `The link is longer than ${MAX_LINK_LENGTH} characters.` };
  let link: URL;
  try {
    link = new URL(s);
  } catch {
    return { error: 'Not a valid uncage:// link.' };
  }
  if (!schemes.includes(link.protocol.slice(0, -1).toLowerCase())) return { error: `Not an uncage:// link (got ${link.protocol}).` };
  if (link.username || link.password || link.port) return { error: 'Not a valid uncage:// link (unexpected user or port).' };
  if (link.hostname.toLowerCase() !== 'connect' || (link.pathname !== '' && link.pathname !== '/')) {
    return { error: 'Unknown uncage:// link: only uncage://connect?site=… is supported.' };
  }
  if (link.hash || s.includes('#')) return { error: 'The uncage:// link must not contain a fragment (#…).' };
  const keys = [...link.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'site') return { error: 'The uncage:// link must have exactly one parameter: site.' };
  return checkSiteOrigin(link.searchParams.get('site') ?? '');
}

/**
 * A lock whose PID is alive is still held until it is this old (the longest dialog plus slack):
 * after that the PID was most likely reused by another process.
 */
export const LOCK_MAX_AGE_MS = (DIALOG_TIMEOUT_S + 60) * 1000;
/** A takeover lock (held for milliseconds) older than this was left by a crash. */
const TAKEOVER_STALE_MS = 10_000;

/** Whether `pid` runs (EPERM: it runs, as another user). */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Creates `path` exclusively with `<pid> <time> <random token>`; null when another live run holds
 * it (one link question at a time: a page firing links cannot stack dialogs). A lock is stale when
 * its PID is not alive, or it is older than `LOCK_MAX_AGE_MS`; a stale lock is taken over under an
 * exclusive `<path>.takeover` lock (checked again, moved aside by an atomic rename). `release()`
 * deletes the file only while it still carries our token.
 */
export async function takeLock(path: string, o: { isAlive?: (pid: number) => boolean } = {}): Promise<{ release(): Promise<void> } | null> {
  const isAlive = o.isAlive ?? pidAlive;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomBytes(16).toString('base64url');
  const content = `${process.pid} ${new Date().toISOString()} ${token}\n`;
  const read = (p: string) => readFile(p, 'utf8').catch(() => null);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fh = await open(path, 'wx', 0o600);
      try {
        await fh.writeFile(content);
      } finally {
        await fh.close();
      }
      return {
        release: async () => {
          if ((await read(path)) === content) await rm(path, { force: true });
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const stale = async (): Promise<boolean | null> => {
      const held = await read(path);
      const age = await stat(path).then(
        (st) => Date.now() - st.mtimeMs,
        () => null,
      );
      if (held === null || age === null) return null; // released meanwhile
      // Created but not written yet (between the exclusive create and the write): held.
      if (held.trim() === '') return age > TAKEOVER_STALE_MS;
      return !(isAlive(Number(held.trim().split(/\s+/)[0])) && age < LOCK_MAX_AGE_MS);
    };
    const first = await stale();
    if (first === null) continue;
    if (!first) return null;
    const takeover = `${path}.takeover`;
    let mutex;
    try {
      mutex = await open(takeover, 'wx', 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const age = await stat(takeover).then(
        (st) => Date.now() - st.mtimeMs,
        () => 0,
      );
      if (age > TAKEOVER_STALE_MS) await rm(takeover, { force: true });
      return null;
    }
    try {
      if ((await stale()) === true) {
        const aside = `${path}.stale-${token}`;
        await rename(path, aside).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== 'ENOENT') throw e;
        });
        await rm(aside, { force: true });
      }
    } finally {
      await mutex.close();
      await rm(takeover, { force: true });
    }
  }
  return null;
}

/** After a Cancel, links for the same registrable domain are refused (no dialog) for this long. */
export const CANCEL_COOLDOWN_MS = 30_000;

type Cooldowns = Record<string, number>;

async function readCooldowns(path: string): Promise<Cooldowns> {
  try {
    const v: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!v || typeof v !== 'object') return {};
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === 'number'));
  } catch {
    return {};
  }
}

/** Whether `domain` was cancelled less than `CANCEL_COOLDOWN_MS` ago. */
export async function inCooldown(path: string, domain: string, now: number): Promise<boolean> {
  const at = (await readCooldowns(path))[domain];
  return at !== undefined && now - at >= 0 && now - at < CANCEL_COOLDOWN_MS;
}

/** Records a Cancel of `domain` (expired entries dropped). Best effort. */
export async function recordCancel(path: string, domain: string, now: number): Promise<void> {
  const kept = Object.fromEntries(Object.entries(await readCooldowns(path)).filter(([, t]) => now - t < CANCEL_COOLDOWN_MS));
  await writeFile(path, `${JSON.stringify({ ...kept, [domain]: now })}\n`, { mode: 0o600 }).catch(() => undefined);
}

/** connect.log (the macOS applet's output) is moved to connect.log.1 once past this size. */
export const CONNECT_LOG_MAX_BYTES = 1024 * 1024;

export async function rotateLog(path: string, max: number = CONNECT_LOG_MAX_BYTES): Promise<void> {
  const size = await stat(path).then(
    (s) => s.size,
    () => 0,
  );
  if (size > max) await rename(path, `${path}.1`).catch(() => undefined);
}

/**
 * Windows, `--from-link`: node.exe is a console program, so the link handler opens a console window
 * that would stay for the whole flow. Respawn the same command detached with no window and let the
 * caller exit at once (the notice reports the outcome). True when relaunched.
 */
export function relaunchHidden(o: {
  platform: NodeJS.Platform;
  /** `process.argv`: node, the CLI, then the arguments. */
  argv: string[];
  env: NodeJS.ProcessEnv;
  spawn: (file: string, args: string[], opts: { detached: true; windowsHide: true; stdio: 'ignore'; env: NodeJS.ProcessEnv }) => { unref(): void };
}): boolean {
  if (o.platform !== 'win32' || o.env.UNCAGE_CONNECT_RELAUNCHED === '1') return false;
  const [node, ...args] = o.argv;
  o.spawn(node!, args, { detached: true, windowsHide: true, stdio: 'ignore', env: { ...o.env, UNCAGE_CONNECT_RELAUNCHED: '1' } }).unref();
  return true;
}
