import { activityCommand } from './commands/activity.js';
import { agentCommand } from './commands/agent.js';
import { connectCommand } from './commands/connect.js';
import { dashboardCommand } from './commands/dashboard.js';
import { doctorCommand } from './commands/doctor.js';
import { runtimesCommand } from './commands/runtimes.js';
import { serveCommand } from './commands/serve.js';
import { serviceCommand, serviceStatus } from './commands/service.js';
import { sitesCommand } from './commands/sites.js';
import type { Command } from './commands/types.js';
import { versionCommand, versionOutput } from './commands/version.js';
import { EXIT, processIo, reportError, type Io } from './output.js';

/** Every command, in help order. */
export const COMMANDS: Command[] = [
  connectCommand(),
  agentCommand({ serviceInstalled: async () => (await serviceStatus().catch(() => null))?.installed === true }),
  sitesCommand(),
  activityCommand(),
  runtimesCommand(),
  doctorCommand(),
  dashboardCommand(),
  serveCommand(),
  serviceCommand(),
  versionCommand,
];

export function helpText(commands: Command[] = COMMANDS): string {
  const width = Math.max(...commands.map((c) => c.name.length));
  return [
    'uncage - connect this computer to websites that run AI coding agents on it',
    '',
    'Usage: uncage <command> [options]',
    '',
    'Commands:',
    ...commands.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`),
    '',
    'Run "uncage <command> --help" for a command\'s options.',
  ].join('\n');
}

/** Runs `uncage <argv>`; the exit code. */
export async function main(argv: string[], io: Io = processIo): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === 'help' || name === '--help' || name === '-h') {
    const topic = name === 'help' ? rest[0] : undefined;
    const cmd = topic !== undefined ? COMMANDS.find((c) => c.name === topic) : undefined;
    io.out(cmd ? cmd.help : helpText());
    return EXIT.ok;
  }
  if (name === '--version' || name === '-v') {
    io.out(versionOutput());
    return EXIT.ok;
  }
  const cmd = COMMANDS.find((c) => c.name === name);
  if (!cmd) {
    io.err(`Unknown command "${name}".\n\n${helpText()}`);
    return EXIT.usage;
  }
  try {
    return await cmd.run(rest, io);
  } catch (e) {
    return reportError(io, e);
  }
}
