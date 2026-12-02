import { describe, expect, it } from 'vitest';
import { MINIMAL_ENV_MARKER, minimalAgentEnv, reexecWithMinimalEnv, type Execve } from './agent-env.js';

const SHELL_ENV = {
  PATH: '/usr/bin',
  HOME: '/Users/u',
  LANG: 'en_US.UTF-8',
  GITHUB_TOKEN: 'gh',
  AWS_SECRET_ACCESS_KEY: 'aws',
  SSH_AUTH_SOCK: '/tmp/agent.sock',
  OPENAI_API_KEY: 'sk',
  ANTHROPIC_BASE_URL: 'https://proxy.test',
  UNSET: undefined,
};
const runtimes = [{ credentialEnv: ['OPENAI_API_KEY'], requiredEnv: ['ANTHROPIC_BASE_URL'] }];

describe('minimalAgentEnv', () => {
  it('keeps the base allowlist and runtime-declared names only', () => {
    expect(minimalAgentEnv(SHELL_ENV)).toEqual({ PATH: '/usr/bin', HOME: '/Users/u', LANG: 'en_US.UTF-8' });
    expect(minimalAgentEnv(SHELL_ENV, { runtimes, extra: ['SSH_AUTH_SOCK'] })).toEqual({
      PATH: '/usr/bin',
      HOME: '/Users/u',
      LANG: 'en_US.UTF-8',
      OPENAI_API_KEY: 'sk',
      ANTHROPIC_BASE_URL: 'https://proxy.test',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
    });
  });
});

describe('reexecWithMinimalEnv', () => {
  it('replaces the process with the minimal env, the marker and the same argv', () => {
    const calls: Array<[string, string[], Record<string, string>]> = [];
    const execve = ((file: string, args: string[], env: Record<string, string>) => {
      calls.push([file, args, env]);
      throw new Error('replaced');
    }) as Execve;
    expect(() => reexecWithMinimalEnv({ env: SHELL_ENV, runtimes, execPath: '/node', execArgv: ['--no-warnings'], argv: ['/node', '/bin/uncage', 'agent'], execve })).toThrow('replaced');
    expect(calls).toEqual([
      [
        '/node',
        ['/node', '--no-warnings', '/bin/uncage', 'agent'],
        { PATH: '/usr/bin', HOME: '/Users/u', LANG: 'en_US.UTF-8', OPENAI_API_KEY: 'sk', ANTHROPIC_BASE_URL: 'https://proxy.test', [MINIMAL_ENV_MARKER]: '1' },
      ],
    ]);
  });

  it('does nothing when already minimal, and says so without execve', () => {
    const execve = (() => {
      throw new Error('must not run');
    }) as Execve;
    expect(reexecWithMinimalEnv({ env: { ...SHELL_ENV, [MINIMAL_ENV_MARKER]: '1' }, execve })).toEqual({ reexeced: false, reason: 'already-minimal' });
    expect(reexecWithMinimalEnv({ env: SHELL_ENV, execve: null })).toEqual({ reexeced: false, reason: 'unsupported' });
  });
});
