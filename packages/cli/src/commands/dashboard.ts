import { parseArgs } from 'node:util';
import { startDashboard, type Dashboard } from '../dashboard/server.js';
import { EXIT, errorMessage, usageError, type Io } from '../output.js';
import { ctxOf, sandboxOf, systemOpenBrowser, type CommandDeps } from './shared.js';
import type { Command } from './types.js';

export const DASHBOARD_HELP = `uncage dashboard - a local page for this computer's sites

Usage:
  uncage dashboard [--port <n>] [--no-open]

Serves a page on 127.0.0.1 and opens it in your browser. It shows each connected site (status,
what it may do here, new permissions waiting), the runtimes, the sandbox and the recent activity.
From it you can accept a site's new permissions or disconnect a site; both ask you to type the
site's domain, as in the terminal. The link carries a secret: only that link opens the page.
The page stops when you press Ctrl-C.

Options:
  --port <n>   Listen on this port (default: dashboard.port in ~/.uncage/config.json, else 0:
               a free port).
  --no-open    Print the link instead of opening a browser.
  -h, --help   Show this help.`;

export type DashboardDeps = CommandDeps & {
  /** Resolves when the dashboard should stop (default: SIGINT or SIGTERM). */
  untilStopped?: () => Promise<void>;
  /** Called once the page is served (tests). */
  onStart?: (d: Dashboard) => void;
};

const untilSignal = (): Promise<void> =>
  new Promise((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });

export function dashboardCommand(d: DashboardDeps = {}): Command {
  return {
    name: 'dashboard',
    summary: 'Open a local page with the connected sites, runtimes and activity.',
    help: DASHBOARD_HELP,
    async run(argv: string[], io: Io) {
      let parsed;
      try {
        parsed = parseArgs({
          args: argv,
          options: { port: { type: 'string' }, 'no-open': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
          allowPositionals: false,
          strict: true,
        });
      } catch (e) {
        throw usageError(`${errorMessage(e)}\n\n${DASHBOARD_HELP}`);
      }
      const v = parsed.values;
      if (v.help) {
        io.out(DASHBOARD_HELP);
        return EXIT.ok;
      }
      const flagPort = v.port === undefined ? undefined : Number(v.port);
      if (v.port !== undefined && (!/^\d+$/.test(v.port) || flagPort! > 65535)) throw usageError('--port must be a whole number from 0 to 65535.');
      const ctx = await ctxOf(d);
      const port = flagPort ?? ctx.config.dashboard.port ?? 0;
      // The sandbox does not change while the page is open: detect it once.
      const deps: CommandDeps = { ...d, sandbox: await sandboxOf(d) };
      const dash = await startDashboard({ ctx, deps, port });
      const stopped = (d.untilStopped ?? untilSignal)();
      d.onStart?.(dash);
      io.out(`The dashboard is at ${dash.url}`);
      io.out('Only this link opens it. Press Ctrl-C to stop it.');
      if (v['no-open'] !== true) {
        await (d.openBrowser ?? systemOpenBrowser(d.platform))(dash.url).catch((e: unknown) => io.err(`Could not open a browser (${errorMessage(e)}); open the link above.`));
      }
      await stopped;
      await dash.close();
      io.out('The dashboard has stopped.');
      return EXIT.ok;
    },
  };
}
