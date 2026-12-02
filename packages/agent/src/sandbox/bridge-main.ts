// Entry point of the bubblewrap network bridge (built to `dist/sandbox/bridge-main.js`, a
// self-contained file the sandbox binds read-only): see `bridge.ts`.
import { bridgeCli } from './bridge.js';

void bridgeCli(process.argv.slice(2));
