import { realpathSync } from 'node:fs';
import { readdir, rm, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeKeychainBroker, sandboxedRunEnvironment, siteDir, workspaceDir, type AuditInput } from '@uncage/agent';
import type { CapabilityManifest, RunContext, RunInput, RuntimeEvent } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { createClaudeRuntime } from './runtime.js';

// The Claude adapter (Agent SDK, stream-json) running the user's Claude Code under the agent's
// Seatbelt profile and egress proxy, with isolated per-site state and the keychain broker's token
// (or a CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY the user set). It runs in the real home (the
// plan a real site gets) under a throwaway site key, removed after. UNCAGE_LIVE=1 and
// UNCAGE_SANDBOX_TESTS=1, macOS only; the adversarial suites are Tasks 11/12.
const enabled = process.env.UNCAGE_LIVE === '1' && process.env.UNCAGE_SANDBOX_TESTS === '1' && process.platform === 'darwin';

const MANIFEST: CapabilityManifest = { version: 1, files: 'workspace', network: { allow: [] }, shell: 'workspace', tools: [], skills: [], maxPermission: 'write' };

describe.skipIf(!enabled)('claude under Seatbelt (live)', () => {
  it('the adapter answers a trivial prompt inside the sandbox, through the proxy', async (ctx) => {
    const runtime = createClaudeRuntime();
    const probe = await runtime.probe();
    if (!probe.available) return ctx.skip(`unavailable: ${probe.reason ?? ''}`);
    const hasEnvLogin = runtime.meta.credentialEnv.some((k) => (process.env[k] ?? '') !== '');
    if (!hasEnvLogin) {
      const login = await claudeKeychainBroker().login();
      if ('unavailable' in login) return ctx.skip(`broker: ${login.unavailable.reason}`);
    }

    const home = realpathSync(homedir());
    const key = `uncage-t9-live-${process.pid}`;
    const audit: AuditInput[] = [];
    const env = sandboxedRunEnvironment({ home, grants: { manifest: async () => MANIFEST }, sandbox: 'seatbelt' });
    try {
      await env.refresh(key, [runtime.meta]);
      expect(env.unavailable(key, runtime.meta)).toBeNull();
      const caps = await runtime.capabilities();
      const run = await env.prepare({
        site: key,
        siteKey: key,
        origin: 'https://smoke.invalid',
        runtime: runtime.meta,
        caps,
        sessionId: 's1',
        runId: 'r1',
        permission: 'write',
        audit: (e) => audit.push(e),
      });
      try {
        expect(run.outerSandbox).toBe(true);
        const input: RunInput = {
          sessionId: 's1',
          runId: 'r1',
          prompt: 'Reply with exactly the word OK and nothing else.',
          attachments: [],
          siteTools: { tools: [], mcp: null },
          skills: [],
          permission: 'write',
          settings: { model: 'haiku' },
          // Outer Seatbelt kept, Claude Code's own (nested) sandbox off: they cannot nest (ledger F1).
          exec: { ...run, innerSandbox: false },
        };
        const events: RuntimeEvent[] = [];
        const ac = new AbortController();
        const ctxRun: RunContext = {
          signal: ac.signal,
          requestApproval: async () => 'deny',
          callSiteTool: async () => ({ ok: false, error: { code: 'not_found', message: 'no site tools' } }),
        };
        for await (const e of runtime.run(input, ctxRun)) events.push(e);
        const ended = events.find((e) => e.type === 'run.ended');
        expect(ended).toMatchObject({ outcome: 'completed' });
        const text = events.filter((e) => e.type === 'message.completed').map((e) => (e as { text: string }).text).join('');
        expect(text.trim()).toMatch(/^OK\.?$/);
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
  });
});
