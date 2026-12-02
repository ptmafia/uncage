import { parseArgs } from 'node:util';
import { loadConfig } from '../config.js';
import { openContext, resolveHome } from '../context.js';
import { reexecDaemon, runDaemon } from '../daemon/agent-daemon.js';
import { usageError, type Io } from '../output.js';
import type { Command } from './types.js';

export const AGENT_HELP = `uncage agent - run the Uncage agent of this computer

Usage:
  uncage agent [--foreground]

Connects to every website in ~/.uncage/sites.json and runs what they ask, inside the sandbox and
within the permissions you accepted. It stops on Ctrl+C (runs in progress end as incomplete).

Options:
  --foreground   Run in this terminal even when the background service is installed.
  -h, --help     Show this help.

Other uncage commands talk to the running agent through ~/.uncage/agent.sock.
Env: UNCAGE_HOME (absolute; moves ~/.uncage and ~/Uncage), UNCAGE_LOG_LEVEL (debug, info, warn, error).`;

/** Whether the background service is installed (`uncage service status`). */
export type ServiceCheck = () => Promise<boolean>;

export const SERVICE_MANAGED = 'The background agent is managed by the service: uncage service status';

export function agentCommand(o: { serviceInstalled?: ServiceCheck } = {}): Command {
  return {
    name: 'agent',
    summary: 'Run the agent of this computer (connects to your websites).',
    help: AGENT_HELP,
    async run(argv: string[], io: Io) {
      const { values, positionals } = parseArgs({
        args: argv,
        options: { foreground: { type: 'boolean' }, service: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
        allowPositionals: true,
        strict: false,
      });
      if (values.help) {
        io.out(AGENT_HELP);
        return 0;
      }
      const unknown = Object.keys(values).filter((k) => k !== 'foreground' && k !== 'service' && k !== 'help');
      if (positionals.length > 0 || unknown.length > 0) {
        throw usageError(`Unknown argument ${positionals[0] ?? `--${unknown[0]}`}.\n\n${AGENT_HELP}`);
      }
      if (!values.foreground && (await (o.serviceInstalled ?? (async () => false))())) {
        io.out(SERVICE_MANAGED);
        return 0;
      }
      // D-17: before any state is opened, become a process with the minimal environment.
      const home = resolveHome();
      // --service (not in the help): set by the Windows scheduled task, whose launcher logs and restarts the agent.
      await reexecDaemon({ home, config: await loadConfig(home), service: values.service === true });
      const ctx = await openContext({ home });
      return runDaemon({ ctx, foreground: true });
    },
  };
}
