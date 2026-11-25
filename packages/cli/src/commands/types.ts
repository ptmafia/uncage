import type { Io } from '../output.js';

/** One `uncage <name>` command. */
export type Command = {
  name: string;
  /** One line for `uncage help`. */
  summary: string;
  /** `uncage <name> --help`. */
  help: string;
  /** Runs with the arguments after the command name; the exit code. Throws `CliError` for reported failures. */
  run(argv: string[], io: Io): Promise<number>;
};
