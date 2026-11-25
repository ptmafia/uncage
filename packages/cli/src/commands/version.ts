import { parseArgs } from 'node:util';
import { usageError, type Io } from '../output.js';
import { versionLine } from '../version.js';
import type { Command } from './types.js';

export const VERSION_HELP = `uncage version - print the CLI version

Usage:
  uncage version        (also: uncage --version, uncage -v)

Prints "@uncage/cli <version> (protocol <min>–<max>)", then the Node running the CLI.`;

/** The lines `uncage version` prints. */
export function versionOutput(node: { version: string; execPath: string } = { version: process.version, execPath: process.execPath }): string {
  return `${versionLine()}\nnode ${node.version} (${node.execPath})`;
}

export const versionCommand: Command = {
  name: 'version',
  summary: 'Print the CLI version and the protocol versions it speaks.',
  help: VERSION_HELP,
  async run(argv: string[], io: Io) {
    const { values, positionals } = parseArgs({ args: argv, options: { help: { type: 'boolean', short: 'h' } }, allowPositionals: true, strict: false });
    if (values.help) {
      io.out(VERSION_HELP);
      return 0;
    }
    if (positionals.length > 0) throw usageError(`uncage version takes no arguments.\n\n${VERSION_HELP}`);
    io.out(versionOutput());
    return 0;
  },
};
