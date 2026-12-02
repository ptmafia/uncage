/**
 * Node-only helpers (`@uncage/protocol/node`) for runtime adapters: shell-free command resolution
 * (Windows npm shims included), skill materialization under a caller-chosen root, and starting /
 * ending a run's backend process tree. The package root stays free of `node:` imports.
 *
 * @module node
 */
export { materializeSkills } from './skills.js';
export { KILL_GRACE_MS, LINGER_KILL_MS, STOP_WAIT_MS, killTree, killTreeAfter, reapGroup, spawnRun, waitExit } from './process.js';
export {
  cmdLine,
  findCommand,
  isCmdLine,
  parseNpmCmdShim,
  isSystemTool,
  resolveCommand,
  safeExecFile,
  systemCmd,
  systemTool,
  type SystemToolName,
  UnsafeCommandError,
  withArgs,
  type ResolvedCommand,
  type ResolveOptions,
} from './exe.js';
