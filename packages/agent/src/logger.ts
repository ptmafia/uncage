/** Minimal structured logger the agent writes to. Never receives prompt text or tool inputs. */
export type AgentLogger = {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
};

const noop = (): void => {};

/** A logger that discards everything. */
export const silentLogger: AgentLogger = { debug: noop, info: noop, warn: noop, error: noop };
