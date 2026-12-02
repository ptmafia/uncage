import { main } from './main.js';
import { widenConnectAttemptTimeout } from './net.js';

// Slow links: see widenConnectAttemptTimeout (Node's 250 ms happy-eyeballs attempt timeout).
widenConnectAttemptTimeout();

process.exitCode = await main(process.argv.slice(2));
