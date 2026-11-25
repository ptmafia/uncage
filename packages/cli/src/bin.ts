import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { main } from './main.js';

// Node gives each address of a host 250 ms to connect (happy eyeballs) and fails the whole connect
// with ETIMEDOUT when every attempt is slower: on a slow link (seen on macOS with a 0.3-1.3 s TCP
// connect to a CDN, IPv6 unreachable) every fetch fails. Give each attempt 2.5 s.
setDefaultAutoSelectFamilyAttemptTimeout(Math.max(getDefaultAutoSelectFamilyAttemptTimeout(), 2500));

process.exitCode = await main(process.argv.slice(2));
