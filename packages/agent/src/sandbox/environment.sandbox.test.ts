import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readdir, rm, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CapabilityManifest, RuntimeMeta } from '@uncage/protocol';
import { findCommand } from '@uncage/protocol/node';
import { describe, expect, it } from 'vitest';
import type { AuditInput } from '../audit.js';
import { runtimeStateDir, siteDir, workspaceDir } from '../paths.js';
import { TEST_CAPABILITIES } from '../runtime/test-support.js';
import { claudeKeychainBroker } from './credentials.js';
import { sandboxedRunEnvironment } from './environment.js';

// The real Claude Code under the generated Seatbelt profile, through the egress proxy, with
// isolated per-site state and the keychain broker's token (ledger C1 amendment). It runs in the
// user's real home (the plan is the one a real site gets) under a throwaway site key, removed after.
// Gated: UNCAGE_SANDBOX_TESTS=1 and UNCAGE_LIVE=1 (one cheap model turn), macOS only.
const enabled = process.env.UNCAGE_SANDBOX_TESTS === '1' && process.env.UNCAGE_LIVE === '1' && process.platform === 'darwin';

/** Claude Code's facts as `@uncage/runtime-claude` declares them on macOS (no credential file there). */
const CLAUDE: RuntimeMeta = {
  id: 'claude',
  displayName: 'Claude Code',
  stateEnv: 'CLAUDE_CONFIG_DIR',
  credentialEnv: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'],
  requiredEnv: ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
  modelHosts: ['api.anthropic.com', 'claude.ai', 'console.anthropic.com', 'statsig.anthropic.com'],
  installPaths: ['~/.local/share/claude', '~/.local/bin', '~/.claude/local', '~/.npm-global'],
  credentialPaths: [],
  sharedStatePaths: ['~/.claude', '~/.claude.json'],
};

const MANIFEST: CapabilityManifest = { version: 1, files: 'workspace', network: { allow: [] }, shell: 'workspace', tools: [], skills: [], maxPermission: 'write' };

describe.skipIf(!enabled)('seatbelt.sandbox: real Claude Code', () => {
  it('Claude Code answers under the generated profile with isolated state and the brokered token', async (ctx) => {
    const exe = await findCommand('claude');
    if (exe === null) return ctx.skip('claude is not on PATH');
    const login = await claudeKeychainBroker().login();
    if ('unavailable' in login) return ctx.skip(`broker: ${login.unavailable.reason}`);

    const home = realpathSync(homedir());
    const key = `uncage-t9-smoke-${process.pid}`;
    const audit: AuditInput[] = [];
    // The user's own env except any Claude login: the run must use the brokered token.
    const source = Object.fromEntries(Object.entries(process.env).filter(([k]) => !CLAUDE.credentialEnv.includes(k)));
    const env = sandboxedRunEnvironment({ home, env: source, grants: { manifest: async () => MANIFEST }, sandbox: 'seatbelt' });
    try {
      await env.refresh(key, [CLAUDE]);
      expect(env.unavailable(key, CLAUDE)).toBeNull();
      const run = await env.prepare({
        site: key,
        siteKey: key,
        origin: 'https://smoke.invalid',
        runtime: CLAUDE,
        caps: TEST_CAPABILITIES,
        sessionId: 's1',
        runId: 'r1',
        permission: 'write',
        audit: (e) => audit.push(e),
      });
      try {
        expect(run).toMatchObject({ outerSandbox: true, isolation: 'isolated', stateDir: runtimeStateDir(home, key, 'claude') });
        expect(run.env.CLAUDE_CODE_OAUTH_TOKEN).toBeTypeOf('string');
        const spec = run.wrap!({ file: realpathSync(exe), args: ['-p', 'Reply with exactly the word OK and nothing else.', '--model', 'haiku'] });
        const out = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
          // The adapter's own addition: native state in the per-site state dir (`meta.stateEnv`).
          const c = spawn(spec.file, spec.args, { cwd: run.workspace, env: { ...run.env, CLAUDE_CONFIG_DIR: run.stateDir! }, stdio: ['ignore', 'pipe', 'ignore'] });
          let stdout = '';
          c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
          const timer = setTimeout(() => c.kill('SIGKILL'), 120_000);
          c.on('error', reject);
          c.on('exit', (code) => {
            clearTimeout(timer);
            resolve({ code, stdout });
          });
        });
        expect(out.code).toBe(0);
        expect(out.stdout.trim()).toMatch(/^OK\.?$/);
        // The model call went through the proxy, and Claude Code kept its state in the per-site dir.
        expect(audit).toContainEqual(expect.objectContaining({ action: 'network.api.anthropic.com', decision: 'allow' }));
        expect((await readdir(run.stateDir!)).length).toBeGreaterThan(0);
      } finally {
        await run.cleanup();
      }
    } finally {
      await rm(workspaceDir(home, key), { recursive: true, force: true });
      await rm(siteDir(home, key), { recursive: true, force: true });
      await rm(join(home, '.uncage', 'runtime-state', key), { recursive: true, force: true });
      await rmdir(join(home, 'Uncage')).catch(() => {});
      await rmdir(join(home, '.uncage', 'runtime-state')).catch(() => {});
    }
  }, 180_000);
});
