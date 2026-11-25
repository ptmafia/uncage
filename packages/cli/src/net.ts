import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

/** Each address's connect attempt under happy eyeballs (Node's default is 250 ms). */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 2500;

/**
 * Gives each address of a host 2.5 s to connect, for the whole CLI process (commands and the
 * `uncage agent` daemon with its hub link).
 *
 * Why: Node's happy eyeballs (`autoSelectFamily`) gives each address 250 ms and fails the whole
 * connect with ETIMEDOUT when every attempt is slower. On a slow link (seen on macOS: TCP connect
 * 0.3-1.3 s to the ACP registry CDN, IPv6 unreachable) Node's fetch then failed about 2 times in 3
 * while curl worked; `uncage connect`, the registry download, doctor's reachability check and the
 * daemon's hub link all hit the same failure. The cost: where IPv6 is advertised but silently
 * dropped, the IPv4 fallback starts after 2.5 s instead of 250 ms. A larger value set by the user
 * (`--network-family-autoselection-attempt-timeout`) is kept.
 */
export function widenConnectAttemptTimeout(): void {
  setDefaultAutoSelectFamilyAttemptTimeout(Math.max(getDefaultAutoSelectFamilyAttemptTimeout(), CONNECT_ATTEMPT_TIMEOUT_MS));
}
